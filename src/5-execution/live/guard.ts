/**
 * Garde-fous de l'exécution réelle : logique PURE (aucun réseau, aucun fichier), testée.
 * Chaque achat réel passe par `canBuy` JUSTE AVANT la construction de la transaction. Les ventes ne sont jamais
 * bloquées (sortir d'une position est toujours permis), sauf qu'on ne vend que ce qu'on détient réellement.
 */
import type { LiveConfig } from './config';

export interface RealPosition {
  pool: string;
  /** Mint du TOKEN détenu (base du pool si coté en SOL, cotation si le pool est « base-sol »). Nom gardé pour les fichiers déjà sauvés. */
  baseMint: string;
  /** Côté du SOL dans le pool : 'quote' (défaut, pool token/SOL) ou 'base' (pool « base-sol » : SOL en base, token en cotation). */
  solSide?: 'quote' | 'base';
  /** Tokens réellement reçus (unités brutes). */
  tokens: bigint;
  /** SOL réellement sortis du wallet pour l'achat (frais, pourboire et loyer compris). */
  solIn: number;
  /** SOL réellement revenus (ventes partielles comprises). */
  solOut: number;
  openedAt: number;
  sig: string;
  tag?: string;
  /** 11/12 (§40) : gardée en fin de séance pour la suivante (le compte fictif suivi la garde aussi) : pas vendue au démarrage. */
  carried?: boolean;
}

/**
 * Sens d'un pool PumpSwap pour l'exécution réelle (02/12) : 99 % des trades fictifs du PORTEFEUILLE des 01-02/12
 * (1 028 sur 1 040) se font sur des pools « base-sol » (wSOL en base). Le réel les refusait tous.
 *  - SOL en cotation : achat = buyQuoteInput (SOL dépensé), vente = sellBaseInput (tokens vendus) ;
 *  - SOL en base     : achat = sellBaseInput (SOL dépensé),  vente = buyQuoteInput (tokens dépensés).
 * null : aucun côté en SOL (pool refusé).
 */
export function poolSide(baseMint: string, quoteMint: string, wsol: string): { solSide: 'quote' | 'base'; tokenMint: string } | null {
  if (quoteMint === wsol) return { solSide: 'quote', tokenMint: baseMint };
  if (baseMint === wsol) return { solSide: 'base', tokenMint: quoteMint };
  return null;
}

export interface GuardState {
  /** Jour de Paris (AAAA-MM-JJ) du compteur de perte. */
  day: string;
  /** PnL réalisé du jour (SOL, négatif = perte), positions closes seulement. */
  realizedSol: number;
  consecutiveErrors: number;
  /** Heure (ms) de la dernière erreur d'exécution : sert à la reprise automatique après une pause (08/12). */
  lastErrorAt?: number;
  /** Arrêt des achats jusqu'à intervention (erreurs répétées, solde incohérent…). */
  halted?: string;
}

export interface BuyContext {
  pool: string;
  now: number;
  walletSol: number;
  open: ReadonlyMap<string, RealPosition>;
  /** Achats envoyés et pas encore confirmés. */
  pending: number;
  stopFile: boolean;
  /** Ombre : résultat calculé du jour (SOL), à la place du réalisé réel pour l'arrêt du jour. */
  shadowDaySol?: number;
}

/** Loyer d'un compte de token (Token-2022) payé par celui qui le crée. */
const TOKEN_ACCOUNT_RENT_SOL = 0.00204;
/**
 * 08/12 (1er trade réel) : sur un pool récent, le premier qui en a besoin paie aussi la création des comptes de token
 * des destinataires de frais du programme (≈ 0,00151 SOL chacun, jamais rendus) : 1 à l'achat, 2 à la vente observés.
 */
const THIRD_PARTY_RENT_SOL = 0.00152;

function txFeesSol(c: LiveConfig, tipMaxLamports: number): number {
  return (5000 + (c.computeUnitLimit * c.priorityMicroLamports) / 1e6 + (c.jito ? tipMaxLamports : 0)) / 1e9;
}

/** Coût maximal d'un achat : mise + frais (priorité, signature, pourboire au plafond) + loyers payés. Pure (testée). */
export function buyCostMaxSol(c: LiveConfig): number {
  return c.solPerTrade + txFeesSol(c, c.jitoTipMaxBuyLamports) + TOKEN_ACCOUNT_RENT_SOL + THIRD_PARTY_RENT_SOL;
}

/** Coût maximal de la sortie d'une position (frais de vente au plafond + loyers de tiers), à réserver pour chacune. */
export function exitCostMaxSol(c: LiveConfig): number {
  return txFeesSol(c, c.jitoTipMaxSellLamports) + 2 * THIRD_PARTY_RENT_SOL;
}

/**
 * 10/12 : le fichier STOP bloque les achats RÉELS seulement. En ombre rien n'est signé ni envoyé (la clé est jetée au
 * démarrage) : le STOP posé le 09/12 empêchait toute mesure de l'ombre (aucune transaction simulée). Pure (testée).
 */
export function stopBlocksBuys(mode: LiveConfig['mode'], stopPresent: boolean): boolean {
  return stopPresent && mode === 'reel';
}

/** null = achat autorisé ; sinon la raison du refus. */
export function canBuy(c: LiveConfig, s: GuardState, x: BuyContext): string | null {
  if (c.mode === 'off') return 'exécution réelle désactivée';
  if (x.stopFile) return `arrêt d'urgence (${c.stopFile})`;
  if (s.halted) return `achats arrêtés : ${s.halted}`;
  if (s.consecutiveErrors >= c.maxConsecutiveErrors) return `${s.consecutiveErrors} erreurs d'exécution de suite`;
  // 11/12 : arrêt du jour sur les pertes réalisées (rejeu : pire jour −0,27 → −0,17 SOL à 0,15, moyenne inchangée)
  const day = c.mode === 'ombre' ? (x.shadowDaySol ?? 0) : s.realizedSol;
  if (c.dailyStopSol > 0 && -day >= c.dailyStopSol) return `arrêt du jour : pertes ${(-day).toFixed(4)} SOL ≥ ${c.dailyStopSol} SOL`;
  if (-s.realizedSol >= c.maxDailyLossSol) return `perte du jour ${(-s.realizedSol).toFixed(4)} SOL ≥ plafond ${c.maxDailyLossSol} SOL`;
  // Pire cas, même si tout part en rug : perte du jour + ce qui est engagé dans chaque position ouverte + achats envoyés
  // pas encore confirmés + le nouvel achat, chacun à son coût maximal (frais et loyers compris), plus la sortie de chacun.
  // 08/12 : avant, les achats en attente n'étaient pas comptés (4 achats simultanés pouvaient passer le contrôle) et le
  // nouvel achat comptait pour sa mise seule.
  const buy = buyCostMaxSol(c);
  const exit = exitCostMaxSol(c);
  const atRisk = [...x.open.values()].reduce((a, p) => a + Math.max(0, p.solIn - p.solOut) + exit, 0) + x.pending * (buy + exit);
  const worst = -s.realizedSol + atRisk + buy + exit;
  if (worst > c.maxDailyLossSol)
    return `perte possible ${worst.toFixed(4)} SOL (jour + positions + achats en cours + nouvel achat, frais compris) > plafond ${c.maxDailyLossSol} SOL`;
  if (x.open.has(x.pool)) return 'pool déjà en position réelle';
  if (x.open.size + x.pending >= c.maxOpen) return `${c.maxOpen} position(s) réelle(s) maximum`;
  const free = x.walletSol - x.pending * buy;
  if (c.mode === 'reel' && free < buy + c.reserveSol) return `solde libre ${free.toFixed(4)} SOL < achat ${buy.toFixed(4)} (frais compris) + réserve ${c.reserveSol}`;
  return null;
}

/** Nouveau jour de Paris : le compteur de perte repart de zéro, les erreurs aussi (l'arrêt manuel reste). */
export function rollDay(s: GuardState, day: string): GuardState {
  return s.day === day ? s : { day, realizedSol: 0, consecutiveErrors: 0, ...(s.halted?.startsWith('manuel') ? { halted: s.halted } : {}) };
}

/**
 * 08/12 : après N erreurs de suite, les achats étaient coupés JUSQU'À MINUIT. Le compteur, enregistré dans etat.json,
 * était relu à chaque séance et ne repartait de zéro qu'après un achat confirmé — impossible puisque les achats étaient
 * refusés. Ainsi, 3 échecs de 01h (clé effacée, corrigée à 02h21) ont bloqué tous les achats réels de 02h à minuit (606
 * refus). Désormais : après `cooldownMs` sans nouvelle erreur, le compteur repart de zéro (la perte max du jour, elle,
 * reste en place). Un état sans heure de dernière erreur (ancien etat.json) est remis à zéro tout de suite.
 */
export function coolDown(s: GuardState, now: number, max: number, cooldownMs: number): GuardState {
  if (s.consecutiveErrors < max) return s;
  if (s.lastErrorAt !== undefined && now - s.lastErrorAt < cooldownMs) return s;
  return { ...s, consecutiveErrors: 0 };
}

export function parisDay(t: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
}

/** Compte de token du wallet (lu sur chaîne). */
export interface TokenAccountInfo {
  address: string;
  mint: string;
  amount: bigint;
  /** Programme propriétaire (Token ou Token-2022) : la fermeture doit passer par lui. */
  program: string;
  lamports: number;
}

/**
 * Comptes de token à fermer pour récupérer leur loyer (~0,002 SOL chacun) : vides, hors wSOL (le SDK le gère dans la
 * transaction même) et hors tokens d'une position ouverte. Le programme Token refuse de toute façon de fermer un
 * compte non vide : au pire la fermeture échoue, jamais de token perdu.
 */
export function accountsToClose(accts: readonly TokenAccountInfo[], heldMints: ReadonlySet<string>, wsol: string, burnMints: ReadonlySet<string> = new Set()): TokenAccountInfo[] {
  return accts.filter((a) => (a.amount === 0n || burnMints.has(a.mint)) && a.mint !== wsol && !heldMints.has(a.mint));
}

/** Réserve de SOL sous laquelle un pool est considéré comme vidé (rug) : ses tokens ne valent plus rien. */
export const RUGGED_SOL_RESERVE_LAMPORTS = 1_000_000n;

/**
 * 08/12 : après la vente totale d'un pool vidé (rug), des tokens sans valeur restent et empêchent de fermer leur compte
 * (loyer ≈ 0,002 SOL bloqué). On ne les brûle QUE si la réserve de SOL du pool est sous 0,001 SOL. Pure (testée).
 */
export function worthlessLeftover(leftoverTokens: bigint, poolSolReserveLamports: bigint): boolean {
  return leftoverTokens > 0n && poolSolReserveLamports < RUGGED_SOL_RESERVE_LAMPORTS;
}

/** Quantité à vendre pour une fraction de la position réelle (tout si fraction ≥ 1). */
export function sellQty(p: RealPosition, fraction: number): bigint {
  if (fraction >= 1) return p.tokens;
  const q = (p.tokens * BigInt(Math.round(Math.max(0, fraction) * 10_000))) / 10_000n;
  return q > p.tokens ? p.tokens : q;
}

/**
 * 08/12 (audit P0) : contrôle REPRIS juste avant la signature d'un achat. Entre `canBuy` et l'envoi passent plusieurs
 * lectures réseau (état du pool, destinataires des frais, blockhash : 100 à 300 ms). Si le fichier STOP apparaît, si la
 * fin de séance a commencé ou si le Mac passe sur batterie pendant ce temps, l'achat est annulé avant d'être signé.
 * Ne concerne JAMAIS les ventes. null = envoi permis. Pure (testée).
 */
export function lastChanceBuy(x: { closing: boolean; stopFile: boolean; power: 'secteur' | 'batterie' | 'critique' }): string | null {
  if (x.closing) return 'fin de séance en cours';
  if (x.stopFile) return "arrêt d'urgence (fichier STOP)";
  if (x.power !== 'secteur') return `Mac sur ${x.power === 'critique' ? 'batterie critique' : 'batterie'}`;
  return null;
}

/** Achat signé et envoyé, pas encore confirmé : enregistré AVANT l'envoi pour être retrouvé après un arrêt brutal. */
export interface InflightBuy {
  pool: string;
  sig: string;
  mint: string;
  solSide: 'quote' | 'base';
  at: number;
}

/**
 * 08/12 (audit P0) : que faire au démarrage d'un achat resté « en vol » à l'arrêt précédent ? Pure (testée).
 *  - confirmé sans erreur → le reconstituer depuis la chaîne (il sera revendu comme toute position reprise) ;
 *  - échoué sur chaîne → seuls ses frais sont perdus (à compter dans la perte du jour) ;
 *  - introuvable : attendre tant qu'il peut encore atterrir (2 min), puis l'abandonner.
 */
export function inflightOutcome(status: { found: boolean; err: boolean } | null, ageMs: number): 'reconstituer' | 'frais-seuls' | 'attendre' | 'abandonner' {
  if (status?.found) return status.err ? 'frais-seuls' : 'reconstituer';
  return ageMs < 120_000 ? 'attendre' : 'abandonner';
}
