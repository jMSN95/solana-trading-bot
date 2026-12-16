/**
 * Vente d'une position dans un pool « SOL en base » (08/12, audit du réel) : ENTRÉE EXACTE.
 *
 * Avant, la vente passait par `buyQuoteInput` du SDK, qui produit l'instruction `buy` du programme : SORTIE EXACTE
 * (`base_amount_out` = le SOL attendu au prix lu) avec au plus `max_quote_amount_in` = tokens × (1 + glissement).
 * Or le wallet ne détient QUE ses tokens : si le prix baisse pendant l'envoi (cas d'un stop ou d'un rug), le programme
 * réclame plus de tokens qu'il n'en a et la vente échoue — y compris le 3e essai « à tout prix », dont le glissement
 * ne porte que sur un maximum qu'on ne peut de toute façon pas payer. Exactement quand il faut sortir.
 *
 * Désormais : l'instruction `buy_exact_quote_in` du même programme (mêmes 23 comptes, vérifié sur l'IDL du SDK 2.2.0),
 * qui dépense TOUS les tokens vendus (`spendable_quote_in`) contre AU MOINS `min_base_amount_out` = SOL attendu ×
 * (1 − glissement). Même protection que la vente d'un pool « SOL en cotation » (sell : entrée exacte, sortie minimale).
 */
import { TransactionInstruction } from '@solana/web3.js';
import BN from 'bn.js';

interface Coder {
  decode(data: Buffer, encoding?: 'hex' | 'base58'): { name: string; data: Record<string, unknown> } | null;
  encode(name: string, data: Record<string, unknown>): Buffer;
}

/** Minimum de SOL exigé : SOL attendu × (1 − glissement %), arrondi vers le bas, jamais négatif. Pure (testée). */
export function minOut(expected: BN, slipPct: number): BN {
  const keep = Math.max(0, Math.min(1, 1 - slipPct / 100));
  const m = expected.mul(new BN(Math.round(keep * 1e9))).div(new BN(1e9));
  return m.gtn(0) ? m : new BN(1); // le programme refuse un minimum nul
}

const field = (d: Record<string, unknown>, snake: string): unknown => d[snake] ?? d[snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())];

/**
 * Remplace, dans les instructions produites par `buyQuoteInput(état, tokens, glissement)`, l'instruction `buy` (sortie
 * exacte) par `buy_exact_quote_in` (entrée exacte : tous les tokens, au moins SOL attendu × (1 − glissement)).
 * Lève une erreur si l'instruction `buy` est introuvable (jamais de vente construite à moitié).
 */
export function toExactQuoteIn(ixs: TransactionInstruction[], programId: { equals(o: unknown): boolean }, coder: Coder, quoteIn: BN, slipPct: number): TransactionInstruction[] {
  let done = 0;
  const out = ixs.map((ix) => {
    if (!programId.equals(ix.programId)) return ix;
    const dec = coder.decode(Buffer.from(ix.data));
    if (!dec || (dec.name !== 'buy' && dec.name !== 'Buy')) return ix;
    const expected = field(dec.data, 'base_amount_out');
    if (!BN.isBN(expected)) throw new Error('vente SOL en base : base_amount_out illisible');
    const trackVolume = field(dec.data, 'track_volume');
    const data = coder.encode('buyExactQuoteIn', { spendableQuoteIn: quoteIn, minBaseAmountOut: minOut(expected, slipPct), trackVolume });
    done++;
    return new TransactionInstruction({ programId: ix.programId, keys: ix.keys, data });
  });
  if (done !== 1) throw new Error(`vente SOL en base : ${done} instruction(s) buy trouvée(s) au lieu de 1`);
  return out;
}
