/**
 * PumpSwap (AMM post-migration de pump.fun) : décodage des BuyEvent / SellEvent et mathématiques du pool.
 * IDL 2026 : chainstacklabs/pumpfun-bonkfun-bot, idl/pump_swap_idl.json.
 * Les réserves portées par l'événement sont celles d'AVANT le swap (vérifié sur 476 000 swaps du 24/11 :
 * le swap suivant du même pool repart de réserves ∓ montants dans 66 % des cas, le reste = plusieurs swaps
 * dans la même transaction).
 */
export const PUMPSWAP_PROGRAM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const BUY = Buffer.from('67f4521f2cf57777', 'hex');
const SELL = Buffer.from('3e2f370aa503dc2a', 'hex');
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export const SLOT_MS = 400;

export function base58(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = n * 256n + BigInt(x);
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const x of b) {
    if (x !== 0) break;
    s = '1' + s;
  }
  return s;
}

export interface Swap {
  isBuy: boolean;
  pool: string;
  user: string;
  /** Tokens échangés (unités brutes). */
  base: number;
  /** SOL échangé (lamports). */
  quote: number;
  /** Réserves du pool AVANT ce swap. */
  poolBase: number;
  poolQuote: number;
  /**
   * Réserve virtuelle de SOL du pool (lamports, peut être négative), lue dans l'événement (10/12 23h) : le programme prix
   * avec (réserve de cotation + réserve virtuelle). Absente des anciens journaux et des événements trop courts.
   */
  vq?: number;
  /** Frais totaux du pool (lp + protocole + créateur), en points de base. */
  feeBps: number;
  chainTs: number;
  slot: number;
  receivedAt: number;
  sig?: string;
}

/** Décode une ligne « Program data: » ; null si ce n'est pas un swap PumpSwap exploitable. */
export function decodeSwap(dataB64: string, receivedAt: number, slot: number, sig?: string): Swap | null {
  const b = Buffer.from(dataB64, 'base64');
  if (b.length < 352) return null;
  const head = b.subarray(0, 8);
  const isBuy = head.equals(BUY);
  if (!isBuy && !head.equals(SELL)) return null;
  const u = (o: number) => Number(b.readBigUInt64LE(o));
  const feeBps = u(72) + u(88) + u(344);
  if (feeBps > 3000) return null;
  const vq = virtualQuote(b, isBuy);
  return {
    ...(vq !== undefined ? { vq } : {}),
    isBuy,
    chainTs: u(8) * 1000,
    base: u(16),
    quote: u(64),
    poolBase: u(48),
    poolQuote: u(56),
    feeBps,
    pool: base58(b.subarray(120, 152)),
    user: base58(b.subarray(152, 184)),
    slot,
    receivedAt,
    sig,
  };
}

/** i128 petit-boutiste → nombre (lamports ; précision suffisante sous 2^53). */
function readI128(b: Buffer, o: number): number {
  return Number((b.readBigInt64LE(o + 8) << 64n) + b.readBigUInt64LE(o));
}

/**
 * Réserve virtuelle de cotation (IDL PumpSwap 2.2) : SellEvent → i128 à l'octet 392 ; BuyEvent → après le nom
 * d'instruction (chaîne à l'octet 401 : longueur u32 + octets) et 4 u64 (cashback, buyback). undefined si absent.
 */
export function virtualQuote(b: Buffer, isBuy: boolean): number | undefined {
  let o: number;
  if (isBuy) {
    if (b.length < 405) return undefined;
    const len = b.readUInt32LE(401);
    if (len > 64) return undefined;
    o = 405 + len + 32;
  } else o = 392;
  return b.length >= o + 16 ? readI128(b, o) : undefined;
}

/** Encode un swap au format de l'événement (tests uniquement). */
export function encodeSwapForTest(s: Omit<Swap, 'pool' | 'user' | 'receivedAt' | 'slot' | 'sig'> & { lpBps?: number; protoBps?: number; creatorBps?: number }): string {
  const b = Buffer.alloc(352);
  (s.isBuy ? BUY : SELL).copy(b, 0);
  const w = (o: number, v: number) => b.writeBigUInt64LE(BigInt(Math.round(v)), o);
  w(8, s.chainTs / 1000);
  w(16, s.base);
  w(48, s.poolBase);
  w(56, s.poolQuote);
  w(64, s.quote);
  w(72, s.lpBps ?? s.feeBps);
  w(88, s.protoBps ?? 0);
  w(344, s.creatorBps ?? 0);
  b.fill(7, 120, 152);
  b.fill(9, 152, 184);
  return b.toString('base64');
}

/** Prix spot (SOL par unité brute de token, lamports/unités : seul le rapport compte). */
export const spot = (base: number, quote: number): number => quote / base;

/** Réserves après le swap. */
export function after(s: Swap): { base: number; quote: number } {
  return s.isBuy ? { base: s.poolBase - s.base, quote: s.poolQuote + s.quote } : { base: s.poolBase + s.base, quote: s.poolQuote - s.quote };
}

/** Tokens reçus pour `quoteIn` lamports (frais prélevés à l'entrée). */
export function ammBuy(base: number, quote: number, quoteIn: number, feeBps: number): number {
  const q = quoteIn * (1 - feeBps / 10_000);
  return q > 0 ? (base * q) / (quote + q) : 0;
}

/** Lamports reçus pour `baseIn` tokens (frais prélevés à la sortie). */
export function ammSell(base: number, quote: number, baseIn: number, feeBps: number): number {
  if (baseIn <= 0) return 0;
  return ((quote * baseIn) / (base + baseIn)) * (1 - feeBps / 10_000);
}

/** Pool tel qu'il serait avec nos tokens fictifs achetés dedans (même idée que withOurTokens côté courbe). */
export function withOurBase(base: number, quote: number, ourBase: number): { base: number; quote: number } {
  const b = base - ourBase;
  if (!(b > 0)) return { base, quote };
  return { base: b, quote: (base * quote) / b };
}
