/**
 * Plateforme v4 — tableau de bord d'une session d'une heure (12 indicateurs du plan) + ligne JSON par compte.
 */
import { appendFileSync } from 'node:fs';
import type { ETrade, SessionAccount } from '../bot-e/trader';
import type { Platform } from './platform';
import { RISK } from './platform';
import { DayPolicy, MODE_NAME, WEEKDAY_FR } from './jours-us';

const mean = (x: number[]) => (x.length ? x.reduce((a, v) => a + v, 0) / x.length : Number.NaN);
const median = (x: number[]) => {
  const s = [...x].sort((a, b) => a - b);
  return s.length ? (s[s.length >> 1] as number) : Number.NaN;
};
const f2 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}` : 'n/a');
const counts = (r: Record<string, Set<string>>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.size]));
const f3 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(3)}` : 'n/a');

export interface Dash {
  pnlSol: number;
  pct: number;
  trades: number;
  wins: number;
  meanPct: number;
  medianPct: number;
  avgWinPct: number;
  avgLossPct: number;
  maxDrawdownSol: number;
  entrySlipPct: number;
  exitSlipPct: number;
  feesSol: number;
  entryCostSol: number;
  exitCostSol: number;
  failedTx: number;
  failedTxSol: number;
  rugs: number;
  rugLossSol: number;
  forced: number;
  forcedLossSol: number;
  dataGapTrades: number;
  grossWinSol: number;
  grossLossSol: number;
  /** Rendement de la session avec un coût caché de 0,5 / 1 / 2 % par côté (achat et vente). */
  pctCost: Record<string, number>;
}

export function dash(a: SessionAccount): Dash {
  const t = a.trades;
  const pnl = a.realizedPnl();
  const start = a.s.startSol;
  let c = 0;
  let pk = 0;
  let dd = 0;
  for (const x of [...t].sort((p, q) => p.exitTc - q.exitTc)) {
    c += x.pnlSol;
    pk = Math.max(pk, c);
    dd = Math.min(dd, c - pk);
  }
  const wins = t.filter((x) => x.pnlSol > 0);
  const losses = t.filter((x) => x.pnlSol <= 0);
  const rugs = t.filter((x) => x.pnlPct <= -50);
  const forced = t.filter((x) => x.forcedExit);
  const sz = (x: ETrade) => x.sizeSol ?? a.size;
  const pctCost = Object.fromEntries([0.5, 1, 2].map((k) => [`${k}`, ((pnl - t.reduce((s, x) => s + (2 * k * sz(x)) / 100, 0)) / start) * 100]));
  return {
    pnlSol: pnl,
    pct: (pnl / start) * 100,
    trades: t.length,
    wins: wins.length,
    meanPct: mean(t.map((x) => x.pnlPct)),
    medianPct: median(t.map((x) => x.pnlPct)),
    avgWinPct: mean(wins.map((x) => x.pnlPct)),
    avgLossPct: mean(losses.map((x) => x.pnlPct)),
    maxDrawdownSol: dd,
    entrySlipPct: mean(t.map((x) => x.entrySlippagePct)),
    exitSlipPct: median(t.map((x) => x.exitSlippagePct)),
    feesSol: t.reduce((s, x) => s + x.feesSol, 0),
    entryCostSol: t.reduce((s, x) => s + (x.entryCostSol ?? 0), 0),
    exitCostSol: t.reduce((s, x) => s + (x.exitCostSol ?? 0), 0),
    failedTx: a.failedTx,
    failedTxSol: a.failedTx * 0.00005,
    rugs: rugs.length,
    rugLossSol: rugs.reduce((s, x) => s + x.pnlSol, 0),
    forced: forced.length,
    forcedLossSol: forced.reduce((s, x) => s + Math.min(0, x.pnlSol), 0),
    dataGapTrades: t.filter((x) => x.dataGap).length,
    grossWinSol: wins.reduce((s, x) => s + x.pnlSol, 0),
    grossLossSol: losses.reduce((s, x) => s + x.pnlSol, 0),
    pctCost,
  };
}

const row = (name: string, d: Dash, extra: string) =>
  `| ${name} | ${f3(d.pnlSol)} | ${f2(d.pct)} % | ${f2(d.meanPct)} / ${f2(d.medianPct)} % | ${d.trades} (${d.trades ? Math.round((100 * d.wins) / d.trades) : 0} %) | ${f2(d.avgWinPct)} / ${f2(d.avgLossPct)} % | ${f3(d.maxDrawdownSol)} | ${f2(d.entrySlipPct)} / ${f2(d.exitSlipPct)} % | ${d.feesSol.toFixed(4)} (${d.failedTx} ratées) | ${d.rugs} / ${d.forced} (${f3(d.rugLossSol)}) | ${extra} |`;

/** Écrit le tableau de bord de la session dans `out` (markdown) et une ligne par stratégie dans `sessionsFile`. */
export function writeReport(p: Platform, o: { label: string; day: string; out: string; sessionsFile?: string; horaireFile?: string; extra?: Record<string, unknown> }): string {
  const L: string[] = [];
  L.push(`## Plateforme v4 — ${o.label} (argent fictif, capital 10 SOL par compte et par heure)`, '');
  L.push(`Swaps : ${p.swaps} — trous du flux > 5 s : ${p.gaps} — retard du flux au dernier swap : ${(p.market.lagMs / 1000).toFixed(1)} s`, '');
  L.push(
    '| Stratégie | PnL net (SOL) | Rendement | Marge moy. / méd. | Trades (gagnants) | Gain / perte moy. | Drawdown max (SOL) | Slippage achat / vente | Frais SOL (tx ratées) | Rugs / ventes forcées (SOL) | Écart aux 10 témoins |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  );
  for (const g of p.groups) {
    const d = dash(g.acct);
    const w = g.witnesses.map((x) => dash(x));
    const wp = w.map((x) => x.pct);
    const beaten = wp.filter((x) => x < d.pct).length;
    L.push(row(`**${g.def.id}** (${g.def.role}, ${g.signals} entrées)`, d, `${f2(d.pct - mean(wp))} pt (bat ${beaten}/${wp.length}) ; témoins ${f2(mean(wp))} %`));
    if (o.sessionsFile)
      appendFileSync(
        o.sessionsFile,
        JSON.stringify({ day: o.day, label: o.label, id: g.def.id, role: g.def.role, signals: g.signals, ...d, witnessPct: wp, witnessTrades: w.map((x) => x.trades), witnessPctCost: w.map((x) => x.pctCost), vetos: counts(g.vetos), gaps: p.gaps, jourUS: p.sessionDay, target: g.acct.targetHit, stop: g.acct.stopHit, ...(o.extra ?? {}) }) + '\n',
      );
  }
  const twins = p.groups.filter((g) => g.twin);
  if (twins.length) {
    const jd = p.sessionDay;
    const jtxt = jd ? ` ; jour de New York ${WEEKDAY_FR[jd.weekday]} ${jd.day} : ${jd.active ? MODE_NAME[jd.mode] : 'normal (règles par jour pas encore actives)'}` : '';
    L.push('', `**Jumeaux qui appliquent les règles** (calendrier horaire : ${p.gate?.mode ?? 'off'}, heure de Paris${jtxt} ; mêmes signaux que la stratégie, mise × ${jd ? DayPolicy.sizeFactor(jd.mode) : 1}) :`, '');
    L.push('| Compte | PnL net (SOL) | Rendement | Marge moy. / méd. | Trades (gagnants) | Gain / perte moy. | Drawdown max (SOL) | Slippage achat / vente | Frais SOL (tx ratées) | Rugs / ventes forcées (SOL) | Refus horaires |', '|---|---|---|---|---|---|---|---|---|---|---|');
    for (const g of twins) {
      const tw = g.twin as SessionAccount;
      const d = dash(tw);
      const v = Object.entries(counts(g.twinVetos)).map(([k, n]) => `${k} ${n}`).join(' ; ') || 'aucun';
      L.push(row(`${tw.name}`, d, v));
      if (o.horaireFile) appendFileSync(o.horaireFile, JSON.stringify({ day: o.day, label: o.label, id: tw.name, strategy: g.def.id, mode: p.gate?.mode, jourUS: p.sessionDay, ...d, vetos: counts(g.twinVetos), raw: dash(g.acct) }) + '\n');
    }
  }
  L.push('', '**Entrées refusées par filtre** (pools distincts dont le déclencheur était vrai mais qu\'un filtre a refusés ; seul le premier filtre qui refuse est compté) :', '');
  for (const g of p.groups) {
    const v = Object.entries(counts(g.vetos)).sort((a, b) => b[1] - a[1]);
    L.push(`- ${g.def.id} : ${v.length ? v.map(([k, n]) => `${k} ${n}`).join(' ; ') : 'aucun refus'}`);
  }
  const pf = p.portfolio;
  if (pf) {
    const d = dash(pf);
    const byTag = new Map<string, ETrade[]>();
    for (const t of pf.trades) (byTag.get(t.tag ?? '?') ?? byTag.set(t.tag ?? '?', []).get(t.tag ?? '?'))?.push(t);
    L.push('', `### Portefeuille commun (gestionnaire de risque : ${RISK.maxOpen} positions, 1 par pool, −${RISK.sessionLossPct} % par session, −${RISK.dailyLossPct} % par jour, pause après ${RISK.lossStreak} pertes)`, '');
    L.push('| Compte | PnL net (SOL) | Rendement | Marge moy. / méd. | Trades (gagnants) | Gain / perte moy. | Drawdown max (SOL) | Slippage achat / vente | Frais SOL (tx ratées) | Rugs / ventes forcées (SOL) | Remarques |', '|---|---|---|---|---|---|---|---|---|---|---|');
    L.push(row('**Portefeuille**', d, `${pf.events.join(' ; ') || '—'} ; PnL du jour avant cette heure ${f3(p.priorDailySol)} SOL`));
    for (const [tag, ts] of byTag) {
      const s = ts.reduce((a, t) => a + t.pnlSol, 0);
      L.push(`| ↳ ${tag} | ${f3(s)} | | ${f2(mean(ts.map((t) => t.pnlPct)))} / ${f2(median(ts.map((t) => t.pnlPct)))} % | ${ts.length} | | | | | ${ts.filter((t) => t.pnlPct <= -50).length} / ${ts.filter((t) => t.forcedExit).length} | pools signalés ${p.pfSignals[tag]?.size ?? 0} |`);
    }
    L.push('', `Signaux non pris par le portefeuille (pools distincts) : ${Object.entries(counts(p.pfVetos)).map(([k, n]) => `${k} ${n}`).join(' ; ') || 'aucun'}`);
    if (o.sessionsFile)
      appendFileSync(o.sessionsFile, JSON.stringify({ day: o.day, label: o.label, id: 'PORTEFEUILLE', role: 'portefeuille', ...d, events: pf.events, signals: counts(p.pfSignals), vetos: counts(p.pfVetos), jourUS: p.sessionDay, priorDailySol: p.priorDailySol, gaps: p.gaps, ...(o.extra ?? {}) }) + '\n');
  }
  L.push('', 'Lecture : « Marge » = PnL net du trade ÷ SOL engagés (frais, slippage, délai et tx ratées inclus). Drawdown = pire recul du PnL réalisé dans l\'heure. Slippage de vente : médiane.', '');
  const text = L.join('\n');
  appendFileSync(o.out, text + '\n');
  return text;
}
