/** Limites de risque. Le RiskManager a le dernier mot sur chaque ordre. */
import { env } from '../src/shared/env';

export interface RiskConfig {
  positionSol: number;
  maxOpenPositions: number;
  minReserveSol: number;
  maxSessionLossPct: number;
  maxEntriesPerMinute: number;
  stopLossPct: number;
  takeProfitPct: number;
  trailingArmPct: number;
  trailingStopPct: number;
  maxHoldSec: number;
  exitOnCreatorSell: boolean;
  entrySlippagePct: number;
  exitSlippagePct: number;
  creatorBlacklist: string[];
  /** Courbes « mayhem » : réserves virtuelles modifiées par le programme, prix imprévisible. */
  allowMayhem: boolean;
  /** Plus aucune entrée si le flux de données a plus de retard que ça (ms). */
  maxFeedLagMs: number;
  /**
   * Budget de perte vérifié AVANT chaque achat : perte déjà réalisée + pire cas des positions ouvertes
   * + pire cas de la nouvelle ≤ maxSessionLossPct du capital de départ.
   */
  lossBudget: boolean;
  /** Pire perte réaliste d'une position, en % de sa mise (rug : on rate le stop et on vend avec slippage). */
  worstLossPct: number;

  /** Jamais d'achat au-delà de cette progression de courbe (24/11 : à 85-97 %, −19 %/trade, pire que le hasard). */
  maxEntryProgressPct: number;

  // ── Filtres anti-bundle à l'entrée (1 / Infinity = désactivé) ──
  /** Refus si plus de cette part du SOL acheté l'a été dans le slot de création ou le suivant. */
  maxSameSlotBuyShare: number;
  /** Refus si les 3 plus gros des 10 premiers acheteurs détiennent plus de cette part. */
  maxEarlyTop3Share: number;
  /** Refus si au moins ce nombre de wallets ont acheté des montants quasi identiques. */
  maxMicroBuyCluster: number;

  // ── Sorties ──
  /** fixed : SL/TP/trailing en % fixes. adaptive : SL = k × nervosité, TP = m × SL. hybrid : TP1 partiel + breakeven + trailing adaptatif. */
  exitMode: ExitMode;
  /** Trades minimum pour mesurer la nervosité à l'entrée (modes adaptive / hybrid). */
  minTradesForEntry: number;
  /** Moins de trades que ça : true = nervosité de repli prudente, false = pas d'achat. */
  nervosityFallback: boolean;
  slK: number;
  slMinPct: number;
  slMaxPct: number;
  tpM: number;
  /** hybrid : part vendue au TP1, TP1 = max(tp1Mult × SL, tp1FloorPct). */
  tp1Fraction: number;
  tp1Mult: number;
  tp1FloorPct: number;
  /** hybrid : stop du reste remonté à l'entrée + ce coussin (frais de sortie + slippage). */
  breakevenPct: number;
  /** hybrid : trailing = clamp(trailK × nervosité courante, trailMinPct, trailMaxPct) sous le plus haut. */
  trailK: number;
  trailMinPct: number;
  trailMaxPct: number;
}

export const EXIT_MODES = ['fixed', 'adaptive', 'hybrid'] as const;
export type ExitMode = (typeof EXIT_MODES)[number];

/** Pire cas par défaut : le prix passe sous le stop puis la vente glisse du slippage max autorisé. */
export const defaultWorstLossPct = (stopLossPct: number, exitSlippagePct: number): number =>
  Math.min(100, 100 - (100 - stopLossPct) * (1 - exitSlippagePct / 100));

export function loadRiskConfig(): RiskConfig {
  const stopLossPct = env.num('RISK_STOP_LOSS_PCT', 25);
  const exitSlippagePct = env.num('RISK_EXIT_SLIPPAGE_PCT', 60);
  return {
    positionSol: env.num('RISK_POSITION_SOL', 0.25),
    maxOpenPositions: env.num('RISK_MAX_OPEN', 4),
    minReserveSol: env.num('RISK_MIN_RESERVE_SOL', 1),
    maxSessionLossPct: env.num('RISK_MAX_SESSION_LOSS_PCT', 20),
    maxEntriesPerMinute: env.num('RISK_MAX_ENTRIES_PER_MIN', 6),
    stopLossPct,
    takeProfitPct: env.num('RISK_TAKE_PROFIT_PCT', 80),
    trailingArmPct: env.num('RISK_TRAILING_ARM_PCT', 30),
    trailingStopPct: env.num('RISK_TRAILING_STOP_PCT', 20),
    maxHoldSec: env.num('RISK_MAX_HOLD_SEC', 300),
    exitOnCreatorSell: env.bool('RISK_EXIT_ON_CREATOR_SELL', true),
    entrySlippagePct: env.num('RISK_ENTRY_SLIPPAGE_PCT', 15),
    exitSlippagePct,
    creatorBlacklist: env.list('CREATOR_BLACKLIST'),
    allowMayhem: env.bool('RISK_ALLOW_MAYHEM', false),
    maxFeedLagMs: env.num('RISK_MAX_FEED_LAG_MS', 3000),
    lossBudget: env.bool('RISK_LOSS_BUDGET', true),
    worstLossPct: env.num('RISK_WORST_LOSS_PCT', defaultWorstLossPct(stopLossPct, exitSlippagePct)),
    maxEntryProgressPct: env.num('RISK_MAX_ENTRY_PROGRESS_PCT', 85),
    maxSameSlotBuyShare: env.num('RISK_MAX_SAME_SLOT_SHARE', 1),
    maxEarlyTop3Share: env.num('RISK_MAX_EARLY_TOP3_SHARE', 1),
    maxMicroBuyCluster: env.num('RISK_MAX_MICRO_CLUSTER', Number.POSITIVE_INFINITY),
    exitMode: env.oneOf('RISK_EXIT_MODE', EXIT_MODES, 'fixed'),
    minTradesForEntry: env.num('RISK_MIN_TRADES_ENTRY', 5),
    nervosityFallback: env.bool('RISK_NERVOSITY_FALLBACK', false),
    slK: env.num('RISK_SL_K', 2.5),
    slMinPct: env.num('RISK_SL_MIN_PCT', 8),
    slMaxPct: env.num('RISK_SL_MAX_PCT', 60),
    tpM: env.num('RISK_TP_M', 2.5),
    tp1Fraction: env.num('RISK_TP1_FRACTION', 0.5),
    tp1Mult: env.num('RISK_TP1_MULT', 1.5),
    tp1FloorPct: env.num('RISK_TP1_FLOOR_PCT', 25),
    breakevenPct: env.num('RISK_BREAKEVEN_PCT', 2),
    trailK: env.num('RISK_TRAIL_K', 1.5),
    trailMinPct: env.num('RISK_TRAIL_MIN_PCT', 10),
    trailMaxPct: env.num('RISK_TRAIL_MAX_PCT', 25),
  };
}
