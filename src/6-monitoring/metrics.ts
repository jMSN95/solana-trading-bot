import type { ClosedTrade } from '../types';
import { sessionMonteCarlo, type SessionMonteCarlo } from './stats';

/** Latences (ms) par étape : p50 / p95 / max. */
export class Latency {
  private readonly samples = new Map<string, number[]>();

  add(stage: string, ms: number): void {
    const list = this.samples.get(stage) ?? [];
    if (list.length >= 50_000) list.shift();
    list.push(ms);
    this.samples.set(stage, list);
  }

  summary(): Record<string, { n: number; p50: number; p95: number; max: number }> {
    const out: Record<string, { n: number; p50: number; p95: number; max: number }> = {};
    for (const [stage, list] of this.samples) {
      const s = [...list].sort((a, b) => a - b);
      const q = (p: number) => Math.round((s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0) * 100) / 100;
      out[stage] = { n: s.length, p50: q(0.5), p95: q(0.95), max: q(1) };
    }
    return out;
  }
}

export interface Report {
  label: string;
  startSol: number;
  endSol: number;
  pnlSol: number;
  pnlPct: number;
  trades: number;
  winRatePct: number;
  avgTradePct: number;
  profitFactor: number;
  maxDrawdownPct: number;
  avgHoldSec: number;
  signals: number;
  vetoed: number;
  failedTx: number;
  failedTxSol: number;
  exits: Record<string, number>;
  halted: string | null;
  /** Monte Carlo des trades (tranches de 10 min) : chance ou avantage ? */
  monteCarlo: SessionMonteCarlo;
}

export function buildReport(i: {
  label: string;
  startSol: number;
  endSol: number;
  closed: readonly ClosedTrade[];
  equity: readonly number[];
  signals: number;
  vetoed: number;
  failedTx: number;
  failedTxSol: number;
  halted: string | null;
  /** Tirages Monte Carlo (0 = désactivé, pour les rejeux en masse). */
  monteCarloRuns?: number;
}): Report {
  const n = i.closed.length;
  const gains = i.closed.filter((t) => t.pnlSol > 0);
  const won = gains.reduce((a, t) => a + t.pnlSol, 0);
  const lost = -i.closed.filter((t) => t.pnlSol < 0).reduce((a, t) => a + t.pnlSol, 0);
  let peak = i.startSol;
  let dd = 0;
  for (const e of i.equity) {
    peak = Math.max(peak, e);
    dd = Math.max(dd, (1 - e / peak) * 100);
  }
  const exits: Record<string, number> = {};
  for (const t of i.closed) exits[t.exitReason] = (exits[t.exitReason] ?? 0) + 1;
  return {
    label: i.label,
    startSol: i.startSol,
    endSol: i.endSol,
    pnlSol: i.endSol - i.startSol,
    pnlPct: (i.endSol / i.startSol - 1) * 100,
    trades: n,
    winRatePct: n ? (gains.length / n) * 100 : 0,
    avgTradePct: n ? i.closed.reduce((a, t) => a + t.pnlPct, 0) / n : 0,
    profitFactor: lost > 0 ? won / lost : won > 0 ? Number.POSITIVE_INFINITY : 0,
    maxDrawdownPct: dd,
    avgHoldSec: n ? i.closed.reduce((a, t) => a + t.holdSec, 0) / n : 0,
    signals: i.signals,
    vetoed: i.vetoed,
    failedTx: i.failedTx,
    failedTxSol: i.failedTxSol,
    exits,
    halted: i.halted,
    monteCarlo: sessionMonteCarlo(i.closed, { runs: i.monteCarloRuns ?? 10_000, blockSec: 600 }),
  };
}

export const fmt = (x: number, d = 2): string => (Number.isFinite(x) ? x.toFixed(d) : '∞');

export function printReport(r: Report): string {
  const exits = Object.entries(r.exits).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
  return [
    `═════ ${r.label} — ARGENT FICTIF ═════`,
    `Solde        ${fmt(r.startSol, 4)} → ${fmt(r.endSol, 4)} SOL   PnL ${r.pnlSol >= 0 ? '+' : ''}${fmt(r.pnlSol, 4)} SOL (${fmt(r.pnlPct)} %)`,
    `Trades       ${r.trades}   gagnants ${fmt(r.winRatePct, 1)} %   moyenne/trade ${fmt(r.avgTradePct)} %`,
    `Risque       profit factor ${fmt(r.profitFactor)}   drawdown max ${fmt(r.maxDrawdownPct)} %   durée moy. ${fmt(r.avgHoldSec, 0)} s`,
    `Décisions    ${r.signals} signaux, ${r.vetoed} refusés par le RiskManager`,
    `Échecs tx    ${r.failedTx} (coût ${fmt(r.failedTxSol, 4)} SOL)`,
    `Sorties      ${exits || '—'}`,
    printMonteCarlo(r.monteCarlo, r.startSol),
    r.halted ? `⛔ Coupe-circuit : ${r.halted}` : 'Coupe-circuit non déclenché',
  ].join('\n');
}

const pctOf = (sol: number, startSol: number): string => `${sol >= 0 ? '+' : ''}${fmt((sol / startSol) * 100)} %`;

export function printMonteCarlo(m: SessionMonteCarlo, startSol: number): string {
  if (m.trades === 0) return 'Monte Carlo  —';
  if (m.runs === 0) return `Monte Carlo  désactivé ; sans les 3 meilleurs trades : ${pctOf(m.withoutTop3Sol, startSol)}`;
  const verdict = m.trades < 20 ? 'trop peu de trades pour conclure' : m.pPositive >= 0.95 ? 'gain robuste' : m.pPositive <= 0.05 ? 'perte robuste' : 'chance possible';
  return [
    `Monte Carlo  ${m.runs} sessions rejouées (tranches de 10 min) : gagnante ${fmt(m.pPositive * 100, 0)} % du temps, PnL p5 ${pctOf(m.p5, startSol)} / p50 ${pctOf(m.p50, startSol)} / p95 ${pctOf(m.p95, startSol)} → ${verdict}`,
    `             sans les 3 meilleurs trades : ${pctOf(m.withoutTop3Sol, startSol)} (ils font ${fmt(m.top3Share * 100, 0)} % des gains)`,
  ].join('\n');
}
