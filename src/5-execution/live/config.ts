/**
 * Configuration de l'exécution RÉELLE (refonte du 01/12, passage en réel demandé par l'utilisateur).
 *
 * Trois modes (LIVE_MODE) :
 *  - off   (défaut) : rien ne change, argent fictif uniquement ;
 *  - ombre : chaque décision du compte suivi est transformée en vraie transaction PumpSwap, SIMULÉE par le RPC
 *            (simulateTransaction), jamais envoyée. Aucune clé privée nécessaire (LIVE_WALLET_PUBKEY suffit) ;
 *  - reel  : les transactions sont signées et ENVOYÉES. Exige en plus LIVE_CONFIRM = REAL_CONFIRM_PHRASE, un fichier de
 *            clé (LIVE_KEYPAIR_FILE, hors du dépôt) et des plafonds valides. Jamais en rejeu.
 *
 * Toute valeur invalide arrête le bot au démarrage (mieux vaut ne pas trader que trader mal réglé).
 * La clé privée n'est JAMAIS lue ici ni écrite dans un journal : seul le chemin du fichier est gardé.
 */
import { env } from '../../shared/env';
import { grpcEndpoints } from '../../1-data/grpc-source';
import { publicEndpointsAllowed } from '../../shared/endpoints';

export type LiveMode = 'off' | 'ombre' | 'reel';
export const REAL_CONFIRM_PHRASE = "je risque de l'argent reel";

export interface LiveConfig {
  mode: LiveMode;
  /** Compte fictif dont les décisions sont recopiées (PORTEFEUILLE par défaut, ou l'id d'une stratégie). */
  account: string;
  rpcUrl: string;
  keypairFile?: string;
  walletPubkey?: string;
  /** Mise RÉELLE par trade, en SOL (indépendante de la mise fictive). */
  solPerTrade: number;
  maxOpen: number;
  /** Perte réalisée maximale par jour de Paris, en SOL : au-delà, plus aucun achat jusqu'au lendemain. */
  maxDailyLossSol: number;
  /** 11/12 : plus aucun achat du jour quand les pertes RÉALISÉES (ombre : calculées) atteignent ce montant ; 0 = désactivé. */
  dailyStopSol: number;
  /** SOL gardé sur le wallet pour les frais et les loyers de comptes (jamais misé). */
  reserveSol: number;
  /** Glissement maximal accepté (%), inscrit dans la transaction (min_out / max_in) : au-delà, elle échoue sur chaîne. */
  buySlippagePct: number;
  sellSlippagePct: number;
  /** Glissement des ventes d'urgence (stop de session, arrêt, reprise) : on accepte plus pour être sûr de sortir. */
  emergencySlippagePct: number;
  computeUnitLimit: number;
  priorityMicroLamports: number;
  jito: boolean;
  jitoUrl: string;
  /** Pourboire Jito : centile du « tip floor » public, borné par min / max (lamports). */
  jitoTipPercentile: 25 | 50 | 75 | 95 | 99;
  jitoTipMinLamports: number;
  /** Plafond du pourboire à l'achat (rater une entrée ne coûte rien) et à la vente (sortir vite compte). Lamports. */
  jitoTipMaxBuyLamports: number;
  jitoTipMaxSellLamports: number;
  /** Erreurs d'exécution consécutives avant arrêt des achats (les ventes continuent). */
  maxConsecutiveErrors: number;
  /** Pause (ms) après laquelle les achats coupés pour erreurs reprennent (08/12). */
  errorCooldownMs: number;
  /** Fichier d'arrêt d'urgence : présent = plus d'achat ; contenu « VENDRE » = tout vendre. */
  stopFile: string;
  /**
   * 09/12 soir : pools « base-sol » (wSOL en base) autorisés en réel ? Non par défaut. Mesure du 09/12 : 99,8 % des
   * entrées G4-E6 sont sur ces pools, créés à la main par des créateurs en série qui gardent 100 % du LP ; en réel
   * 17 rugs sur 43 trades (40 %) et −1,55 %/trade même hors rugs. Mettre LIVE_ALLOW_BASE_SOL=true pour revenir en arrière.
   */
  allowBaseSol?: boolean;
  dir: string;
}

const MODES: readonly LiveMode[] = ['off', 'ombre', 'reel'];

export function loadLiveConfig(o: { isReplay: boolean; logDir: string }): LiveConfig {
  const mode = env.oneOf('LIVE_MODE', MODES, 'off');
  const dir = env.str('LIVE_DIR', `${o.logDir}/live`);
  const c: LiveConfig = {
    mode,
    account: env.str('LIVE_ACCOUNT', 'PORTEFEUILLE'),
    rpcUrl: env.str('LIVE_RPC_URL', ''),
    keypairFile: env.str('LIVE_KEYPAIR_FILE', '') || undefined,
    walletPubkey: env.str('LIVE_WALLET_PUBKEY', '') || undefined,
    solPerTrade: env.num('LIVE_SOL_PER_TRADE', 0),
    maxOpen: env.num('LIVE_MAX_OPEN', 1),
    maxDailyLossSol: env.num('LIVE_MAX_DAILY_LOSS_SOL', 0),
    dailyStopSol: env.num('LIVE_DAILY_STOP_SOL', 0),
    reserveSol: env.num('LIVE_RESERVE_SOL', 0.05),
    buySlippagePct: env.num('LIVE_BUY_SLIPPAGE_PCT', 3),
    sellSlippagePct: env.num('LIVE_SELL_SLIPPAGE_PCT', 5),
    emergencySlippagePct: env.num('LIVE_EMERGENCY_SLIPPAGE_PCT', 30),
    computeUnitLimit: env.num('LIVE_CU_LIMIT', 250_000),
    priorityMicroLamports: env.num('LIVE_PRIORITY_MICROLAMPORTS', 200_000),
    jito: env.bool('LIVE_JITO', true),
    jitoUrl: env.str('LIVE_JITO_URL', 'https://mainnet.block-engine.jito.wtf'),
    jitoTipPercentile: Number(env.oneOf('LIVE_JITO_TIP_PERCENTILE', ['25', '50', '75', '95', '99'] as const, '50')) as LiveConfig['jitoTipPercentile'],
    jitoTipMinLamports: env.num('LIVE_JITO_TIP_MIN_LAMPORTS', 10_000),
    // 02/12 (Claude + Gemini) : 1 000 000 pour les deux = jusqu'à 4 % par aller-retour à 0,05 SOL, le double de la marge
    jitoTipMaxBuyLamports: env.num('LIVE_JITO_TIP_MAX_BUY_LAMPORTS', 50_000),
    jitoTipMaxSellLamports: env.num('LIVE_JITO_TIP_MAX_SELL_LAMPORTS', 300_000),
    maxConsecutiveErrors: env.num('LIVE_MAX_CONSECUTIVE_ERRORS', 3),
    // 08/12 : reprise après 30 min sans erreur (avant : coupure jusqu'à minuit, cf. guard.coolDown)
    errorCooldownMs: env.num('LIVE_ERROR_COOLDOWN_MIN', 30) * 60_000,
    stopFile: env.str('LIVE_STOP_FILE', `${dir}/STOP`),
    // 10/12 : la valeur n'était jamais lue (refus permanent des pools base-sol, ce qui reste le défaut)
    allowBaseSol: env.bool('LIVE_ALLOW_BASE_SOL', false),
    dir,
  };
  const errors = validateLiveConfig(c, { isReplay: o.isReplay, confirm: env.str('LIVE_CONFIRM', ''), feed: { grpc: grpcEndpoints().length > 0, publicAllowed: publicEndpointsAllowed() } });
  if (errors.length) throw new Error(`Exécution réelle mal réglée (LIVE_MODE=${mode}) :\n - ${errors.join('\n - ')}`);
  return c;
}

/** Contrôles de cohérence ; liste vide = configuration acceptée. Pure (testée). */
/**
 * `feed` : d'où vient le flux. Règle de l'utilisateur (02/12) : pas d'argent réel tant que le flux ne vient pas du gRPC
 * privé (Chainstack) SEUL — aucun WebSocket public, qui laisse des trous et des retards.
 */
export function validateLiveConfig(c: LiveConfig, o: { isReplay: boolean; confirm: string; feed: { grpc: boolean; publicAllowed: boolean } }): string[] {
  if (c.mode === 'off') return [];
  const e: string[] = [];
  if (o.isReplay) e.push('jamais en rejeu (PUMPSWAP_SOURCE=replay)');
  if (!/^https:\/\//.test(c.rpcUrl)) e.push('LIVE_RPC_URL manquant ou pas en https (RPC payant conseillé : Helius ou Chainstack)');
  if (!(c.solPerTrade > 0)) e.push('LIVE_SOL_PER_TRADE doit être > 0');
  if (!(c.solPerTrade <= 5)) e.push('LIVE_SOL_PER_TRADE > 5 SOL refusé (garde-fou du code)');
  if (!Number.isInteger(c.maxOpen) || c.maxOpen < 1 || c.maxOpen > 8) e.push('LIVE_MAX_OPEN doit être un entier de 1 à 8');
  if (!(c.maxDailyLossSol > 0)) e.push('LIVE_MAX_DAILY_LOSS_SOL doit être > 0 (perte maximale par jour)');
  if (c.maxDailyLossSol > c.solPerTrade * c.maxOpen * 2) e.push('LIVE_MAX_DAILY_LOSS_SOL > 2 × (mise × positions) refusé : plafond trop large');
  if (!(c.reserveSol >= 0.02)) e.push('LIVE_RESERVE_SOL doit être ≥ 0,02 SOL (frais et loyers de comptes)');
  for (const [k, v, max] of [
    ['LIVE_BUY_SLIPPAGE_PCT', c.buySlippagePct, 15],
    ['LIVE_SELL_SLIPPAGE_PCT', c.sellSlippagePct, 30],
    ['LIVE_EMERGENCY_SLIPPAGE_PCT', c.emergencySlippagePct, 90],
  ] as const)
    if (!(v > 0 && v <= max)) e.push(`${k} doit être entre 0 et ${max} %`);
  if (!(c.computeUnitLimit >= 50_000 && c.computeUnitLimit <= 1_400_000)) e.push('LIVE_CU_LIMIT hors de [50 000 ; 1 400 000]');
  if (!(c.priorityMicroLamports >= 0 && c.priorityMicroLamports <= 50_000_000)) e.push('LIVE_PRIORITY_MICROLAMPORTS hors de [0 ; 50 000 000]');
  if (c.jito && !(c.jitoTipMinLamports >= 1000 && [c.jitoTipMaxBuyLamports, c.jitoTipMaxSellLamports].every((m) => m >= c.jitoTipMinLamports && m <= 10_000_000)))
    e.push('pourboire Jito : min ≥ 1 000, plafonds achat et vente ≥ min et ≤ 10 000 000 lamports');
  if (!(Number.isInteger(c.maxConsecutiveErrors) && c.maxConsecutiveErrors >= 1)) e.push('LIVE_MAX_CONSECUTIVE_ERRORS doit être un entier ≥ 1');
  if (!(c.errorCooldownMs >= 5 * 60_000)) e.push('LIVE_ERROR_COOLDOWN_MIN doit être ≥ 5');
  if (c.mode === 'ombre' && !c.walletPubkey && !c.keypairFile) e.push('mode ombre : LIVE_WALLET_PUBKEY (adresse publique) ou LIVE_KEYPAIR_FILE requis');
  if (c.mode === 'reel') {
    if (!o.feed.grpc) e.push('réel refusé sans flux gRPC privé (GRPC_ENDPOINT, Chainstack) : règle du 02/12');
    if (o.feed.publicAllowed) e.push('réel refusé tant que PUBLIC_ENDPOINTS ≠ off (le flux doit venir du gRPC seul) : règle du 02/12');
    if (o.confirm !== REAL_CONFIRM_PHRASE) e.push(`LIVE_CONFIRM doit valoir exactement « ${REAL_CONFIRM_PHRASE} »`);
    if (!c.keypairFile) e.push('LIVE_KEYPAIR_FILE requis (fichier de clé du wallet DÉDIÉ, hors du dossier du projet)');
    else if (/solana-memecoin-bot/.test(c.keypairFile)) e.push('LIVE_KEYPAIR_FILE ne doit pas être dans le dossier du projet (risque de commit)');
  }
  return e;
}
