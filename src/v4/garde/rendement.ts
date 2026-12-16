/**
 * GARDE M8 (b) — rendement net réel, indicateurs de risque et diagnostic post-trade. Calcul pur sur des trades.
 *
 * Profit brut = net + priority fees + frais du pool + slippage achat + slippage vente + ventes ratées.
 * Les slippages sont ESTIMÉS à partir des écarts mesurés (prix obtenu / prix au moment de la décision, frais du pool
 * retirés). Les achats ratés (priority fee payée sans position) ne sont pas rattachés à un trade : ils sont dans le
 * PnL du compte mais pas ici (affichés à part par le bilan quand ils sont connus).
 * Diagnostic : une catégorie par trade et, pour chaque catégorie fréquente, UNE piste d'ajustement isolée à tester
 * hors ligne (jamais appliquée automatiquement, jamais plusieurs paramètres à la fois).
 */
import { EXEC, type ETrade } from '../../bot-e/trader';

export interface NetBreakdown {
  trades: number;
  grossSol: number;
  priorityFeesSol: number;
  poolFeesSol: number;
  slippageBuySol: number;
  slippageSellSol: number;
  failedTxSol: number;
  rugLossSol: number;
  netSol: number;
  /** SOL × heures immobilisés en position. */
  capitalHoursSol: number;
}

export function netBreakdown(ts: ETrade[]): NetBreakdown {
  const o: NetBreakdown = { trades: ts.length, grossSol: 0, priorityFeesSol: 0, poolFeesSol: 0, slippageBuySol: 0, slippageSellSol: 0, failedTxSol: 0, rugLossSol: 0, netSol: 0, capitalHoursSol: 0 };
  for (const t of ts) {
    const size = t.sizeSol ?? t.solIn;
    const prioIn = EXEC.priorityFeeSol;
    const prioOut = EXEC.priorityFeeSol * t.reasons.length;
    const feeIn = Math.max(0, (t.entryCostSol ?? 0) - prioIn);
    const feeOut = Math.max(0, (t.exitCostSol ?? 0) - prioOut);
    const slipIn = Math.max(0, (size * t.entrySlippagePct) / 100 - feeIn);
    const exitGross = Math.max(0, t.solOut + (t.exitCostSol ?? 0));
    const slipOut = Math.max(0, (exitGross * t.exitSlippagePct) / 100 - feeOut);
    const failed = t.failedSellSol ?? 0;
    o.priorityFeesSol += prioIn + prioOut;
    o.poolFeesSol += feeIn + feeOut;
    o.slippageBuySol += slipIn;
    o.slippageSellSol += slipOut;
    o.failedTxSol += failed;
    o.netSol += t.pnlSol;
    if (t.pnlPct <= -50) o.rugLossSol += t.pnlSol;
    o.capitalHoursSol += (size * Math.max(0, t.exitTc - t.entryTc)) / 3600_000;
  }
  o.grossSol = o.netSol + o.priorityFeesSol + o.poolFeesSol + o.slippageBuySol + o.slippageSellSol + o.failedTxSol;
  return o;
}

export interface RiskStats {
  trades: number;
  netSol: number;
  winRate: number;
  profitFactor: number;
  maxDrawdownSol: number;
  expectancySol: number;
  /** Gain moyen / perte moyenne (en valeur absolue). */
  payoff: number;
  worstSol: number;
  rugs: number;
  feesSol: number;
  /** Moyenne / écart-type du PnL par trade. */
  sharpePerTrade: number;
  /** Net / drawdown max (Infinity si aucun repli). */
  netOverDrawdown: number;
}

export function riskStats(ts: ETrade[]): RiskStats {
  const s = [...ts].sort((a, b) => a.exitTc - b.exitTc);
  const p = s.map((t) => t.pnlSol);
  const n = p.length;
  const net = p.reduce((a, x) => a + x, 0);
  const wins = p.filter((x) => x > 0);
  const losses = p.filter((x) => x < 0);
  const gw = wins.reduce((a, x) => a + x, 0);
  const gl = -losses.reduce((a, x) => a + x, 0);
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const x of p) {
    cum += x;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  const mu = n ? net / n : 0;
  const sd = n > 1 ? Math.sqrt(p.reduce((a, x) => a + (x - mu) ** 2, 0) / (n - 1)) : 0;
  return {
    trades: n,
    netSol: net,
    winRate: n ? wins.length / n : Number.NaN,
    profitFactor: gl > 0 ? gw / gl : gw > 0 ? Number.POSITIVE_INFINITY : Number.NaN,
    maxDrawdownSol: dd,
    expectancySol: mu,
    payoff: wins.length && losses.length ? gw / wins.length / (gl / losses.length) : Number.NaN,
    worstSol: n ? Math.min(...p) : 0,
    rugs: s.filter((t) => t.pnlPct <= -50).length,
    feesSol: s.reduce((a, t) => a + t.feesSol, 0),
    sharpePerTrade: sd > 0 ? mu / sd : Number.NaN,
    netOverDrawdown: dd > 0 ? net / dd : net > 0 ? Number.POSITIVE_INFINITY : Number.NaN,
  };
}

export type Diagnosis = 'rug' | 'manipulation' | 'entrée ratée' | 'faux signal' | 'sortie trop tardive' | 'sortie trop précoce' | 'entrée réussie' | 'neutre';

export interface DiagCtx {
  /** Plus haut atteint pendant la position (%). */
  peakPct: number;
  /** Plus haut dans les 5 min après la sortie, par rapport au prix de sortie (%) ; undefined si non suivi. */
  postMaxPct?: number;
  anomaliesAtEntry: number;
}

export function diagnose(t: ETrade, c: DiagCtx): Diagnosis {
  const reasons = t.reasons.join(' | ');
  if (t.pnlPct <= -50 || (t.exitReserveSol !== undefined && t.entryReserveSol !== undefined && t.exitReserveSol <= 0.5 * t.entryReserveSol)) return 'rug';
  if (t.pnlSol < 0 && (c.anomaliesAtEntry > 0 || /distribution massive|premiers acheteurs/.test(reasons))) return 'manipulation';
  const fillGap = t.entryFillPx && t.entryTriggerPx ? (t.entryFillPx / t.entryTriggerPx - 1) * 100 : 0;
  if (t.entrySlippagePct > 3 || fillGap > 3 || (t.pnlSol < 0 && /SL/.test(reasons) && t.exitTc - t.entryTc < 30_000)) return 'entrée ratée';
  if (t.pnlSol < 0 && c.peakPct >= 8) return 'sortie trop tardive';
  if (t.pnlSol < 0 && c.peakPct < 2) return 'faux signal';
  if (c.postMaxPct !== undefined && c.postMaxPct >= 15) return 'sortie trop précoce';
  if (t.pnlSol > 0) return 'entrée réussie';
  return 'neutre';
}

/** Une piste d'ajustement isolée par catégorie fréquente (≥ 30 % des trades, ≥ 20 trades). Jamais appliquée seule. */
export const SUGGESTION: Record<Diagnosis, string> = {
  rug: 'tester hors ligne un seuil M1 de blocage plus bas (60 → 50), seul',
  manipulation: 'tester hors ligne M7 avec maxAnomalies = 0 (une seule anomalie suffit à refuser), seul',
  'entrée ratée': 'tester hors ligne un slippage d’entrée maximal plus strict (5 → 3 %), seul',
  'faux signal': 'tester hors ligne un score de qualité minimal plus haut (50 → 60), seul',
  'sortie trop tardive': 'tester hors ligne un trailing armé plus tôt (+8 → +6 %), seul',
  'sortie trop précoce': 'tester hors ligne une sécurisation partielle plus petite (40 → 25 %), seul',
  'entrée réussie': '—',
  neutre: '—',
};

export function suggestions(diag: Diagnosis[]): Array<{ category: Diagnosis; share: number; suggestion: string }> {
  const n = diag.length;
  if (n < 20) return [];
  const c = new Map<Diagnosis, number>();
  for (const d of diag) c.set(d, (c.get(d) ?? 0) + 1);
  return [...c]
    .filter(([d, k]) => k / n >= 0.3 && SUGGESTION[d] !== '—')
    .map(([d, k]) => ({ category: d, share: k / n, suggestion: SUGGESTION[d] }));
}
