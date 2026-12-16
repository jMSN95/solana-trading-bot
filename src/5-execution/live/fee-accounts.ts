/**
 * Loyers cachés (08/12, audit du réel) : à chaque trade, le SDK PumpSwap tire AU HASARD un destinataire des frais du
 * protocole (8 possibles) et un destinataire du rachat (« buyback »), et le programme crée leur compte de token pour la
 * cotation du pool s'il n'existe pas encore — à NOS frais (≈ 0,0015 SOL chacun), sans jamais nous le rendre. Dans un pool
 * « SOL en base », la cotation est le token : 36 achats simulés sur 48 payaient ce loyer (0,00177 SOL en moyenne) ;
 * jamais dans un pool « SOL en cotation » (les comptes wSOL des destinataires existent déjà).
 *
 * Le programme accepte N'IMPORTE QUEL destinataire de la liste de la configuration globale : on restreint donc la liste
 * vue par le SDK à ceux dont le compte existe déjà. Si aucun n'en a, la liste reste entière (le loyer est alors
 * inévitable, et `hiddenRentLamports` permet de refuser l'achat). Aucun montant, aucune règle d'entrée ou de sortie ne change.
 */
import { type Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, NATIVE_MINT } from '@solana/spl-token';
import type { OnlinePumpAmmSdk } from '@pump-fun/pump-swap-sdk';

type SwapState = Awaited<ReturnType<OnlinePumpAmmSdk['swapSolanaState']>>;

/** Loyer d'un compte de token classique (165 octets) ; Token-2022 avec extensions : un peu moins ou plus, ordre de grandeur. */
export const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280;

/** Garde ceux dont le compte existe ; s'il n'y en a aucun, garde tout (le programme exige un destinataire). Pure (testée). */
export function keepExisting(cands: PublicKey[], exists: boolean[]): PublicKey[] {
  const kept = cands.filter((_, i) => exists[i]);
  return kept.length ? kept : cands;
}

/** Nombre de comptes de destinataires qui resteraient à créer à nos frais (0, 1 ou 2). Pure (testée). */
export function missingAfterChoice(protoExists: boolean[], buybackExists: boolean[]): number {
  return (protoExists.length && !protoExists.some(Boolean) ? 1 : 0) + (buybackExists.length && !buybackExists.some(Boolean) ? 1 : 0);
}

/** Achat refusé si le loyer perdu pour des comptes d'autres portefeuilles dépasse 1 % de la mise. Pure (testée). */
export function hiddenRentTooHigh(lamports: number, solPerTrade: number): boolean {
  return lamports > 0.01 * solPerTrade * 1e9;
}

export interface FeeChoice {
  state: SwapState;
  /** Faux si la lecture des comptes a échoué : l'état est celui du SDK, loyer inconnu (un achat est alors refusé). */
  checked: boolean;
  /** Loyer qui reste à payer pour des comptes d'autres portefeuilles (estimation, 0 dans le cas normal). */
  hiddenRentLamports: number;
}

/**
 * Renvoie l'état du pool avec des listes de destinataires réduites à ceux dont le compte existe. Un seul appel RPC, et
 * seulement quand la cotation n'est pas le SOL (pool « SOL en base ») ; sinon l'état est rendu tel quel.
 */
export async function preferExistingFeeAccounts(conn: Connection, st: SwapState): Promise<FeeChoice> {
  const quoteMint = st.pool.quoteMint;
  if (quoteMint.equals(NATIVE_MINT) || st.pool.isMayhemMode) return { state: st, checked: true, hiddenRentLamports: 0 };
  const gc = st.globalConfig;
  const proto = (gc.protocolFeeRecipients ?? []).filter((p) => !p.equals(PublicKey.default));
  const buyback = (gc.buybackFeeRecipients ?? []).filter((p) => !p.equals(PublicKey.default));
  if (!proto.length) return { state: st, checked: true, hiddenRentLamports: 0 };
  const atas = [...proto, ...buyback].map((owner) => getAssociatedTokenAddressSync(quoteMint, owner, true, st.quoteTokenProgram));
  const infos = atas.length ? await conn.getMultipleAccountsInfo(atas, 'confirmed') : [];
  const exists = infos.map((a) => a !== null && a.lamports > 0);
  const pe = exists.slice(0, proto.length);
  const be = exists.slice(proto.length);
  const missing = missingAfterChoice(pe, be);
  return {
    state: { ...st, globalConfig: { ...gc, protocolFeeRecipients: keepExisting(proto, pe), buybackFeeRecipients: keepExisting(buyback, be) } },
    checked: true,
    hiddenRentLamports: missing * TOKEN_ACCOUNT_RENT_LAMPORTS,
  };
}
