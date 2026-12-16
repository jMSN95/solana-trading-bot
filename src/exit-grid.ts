/**
 * Comparaison des règles de sortie (et des filtres anti-bundle) sur les sessions réelles enregistrées.
 * On rejoue le VRAI marché avec le bot complet (frais réels, délai, slippage, rugs), une fois par règle.
 *
 *   npm run exits                                    → toutes les sessions logs/events-*.jsonl (≥ 5 Mo)
 *   EXIT_FILES=a.jsonl,b.jsonl EXIT_STRATEGY=early npm run exits
 *   EXIT_LEGACY_GRID=true npm run exits              → ajoute l'ancienne grille SL/TP/durée fixes
 *
 * Familles comparées :
 *   (a) actuel      : réglage du .env (SL/TP/trailing fixes)
 *   (b) adaptive    : SL = clamp(k × N_entrée, 8 %, 60 %), objectif = m × SL, durée max
 *   (c) hybrid      : TP1 50 % à max(1,5 × SL, +25 %), reste au breakeven puis trailing clamp(1,5 × N, 10 %, 25 %)
 *   (+ antibundle)  : mêmes sorties, entrées refusées si bundle probable (seuils fixés AVANT le test)
 *
 * Anti-illusion : walk-forward. Pour l'heure N, on prend la meilleure règle sur les heures 1..N−1, puis on la juge
 * sur N. Règle de décision FIXÉE AVANT de lancer (4 critères, cf. `decide`).
 */
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultWorstLossPct, loadRiskConfig, type RiskConfig } from '../config/risk';
import { makeChainClock } from './1-data/chain-clock';
import { ReplaySource } from './1-data/replay';
import { makeStrategy } from './3-strategy/registry';
import { RiskManager } from './4-decision/risk-manager';
import { loadPaperConfig, PaperExecutor } from './5-execution/paper-executor';
import { Logger, stamp } from './6-monitoring/logger';
import { fmt } from './6-monitoring/metrics';
import { pairedBootstrap, sessionMonteCarlo } from './6-monitoring/stats';
import { Bot } from './bot';
import { env } from './shared/env';
import type { ClosedTrade, MarketEvent } from './types';

env.load();
const LOG_DIR = env.str('LOG_DIR', 'logs');
const STRATEGY = env.str('EXIT_STRATEGY', env.str('STRATEGY', 'early'));
const MIN_TRAIN = env.num('EXIT_MIN_TRAIN', 3);
const nums = (name: string, def: number[]): number[] => (env.list(name).length ? env.list(name).map(Number) : def);
const quiet = new Logger('silent');

/** Seuils anti-bundle fixés avant le test (pas réglés sur les données). */
const ANTI_BUNDLE: Partial<RiskConfig> = {
  maxSameSlotBuyShare: env.num('EXIT_BUNDLE_SAME_SLOT', 0.3),
  maxEarlyTop3Share: env.num('EXIT_BUNDLE_TOP3', 0.6),
  maxMicroBuyCluster: env.num('EXIT_BUNDLE_CLUSTER', 4),
};

interface Variant {
  key: string;
  family: string;
  cfg: Partial<RiskConfig>;
}

const base = loadRiskConfig();
const CURRENT_KEY = 'actuel';

function variants(): Variant[] {
  const v: Variant[] = [{ key: CURRENT_KEY, family: 'a', cfg: {} }];
  for (const k of nums('EXIT_K', [2, 2.5, 3]))
    for (const h of nums('EXIT_HOLD', [120, 180])) {
      for (const m of nums('EXIT_M', [2, 3])) v.push({ key: `adapt k${k} m${m} ${h}s`, family: 'b', cfg: { exitMode: 'adaptive', slK: k, tpM: m, maxHoldSec: h } });
      v.push({ key: `hybride k${k} ${h}s`, family: 'c', cfg: { exitMode: 'hybrid', slK: k, maxHoldSec: h } });
    }
  if (env.bool('EXIT_LEGACY_GRID', false))
    for (const sl of [15, 25, 40, 60]) for (const tp of [30, 60, 100, 200]) for (const h of [30, 60, 120])
      v.push({ key: `SL${sl}/TP${tp}/${h}s`, family: 'fixe', cfg: { stopLossPct: sl, takeProfitPct: tp, maxHoldSec: h } });
  if (env.bool('EXIT_ANTI_BUNDLE', true)) for (const x of [...v]) v.push({ key: `${x.key} +antibundle`, family: `${x.family}+ab`, cfg: { ...x.cfg, ...ANTI_BUNDLE } });
  return v;
}
const GRID = variants();

function files(): string[] {
  const list = env.list('EXIT_FILES');
  if (list.length) return list;
  return readdirSync(LOG_DIR)
    .filter((f) => f.startsWith('events-') && f.endsWith('.jsonl'))
    .map((f) => join(LOG_DIR, f))
    .filter((f) => statSync(f).size >= 5_000_000)
    .sort();
}

async function loadEvents(file: string): Promise<MarketEvent[]> {
  const out: MarketEvent[] = [];
  const clock = makeChainClock();
  for await (const raw of new ReplaySource(file).events()) for (const e of clock ? clock.process(raw) : [raw]) out.push(e);
  for (const e of clock?.flush() ?? []) out.push(e);
  return out;
}

type Trade = Pick<ClosedTrade, 'pnlSol' | 'pnlPct' | 'openedAt' | 'closedAt' | 'exitReason' | 'slPct' | 'tp1Done'>;
interface Cell {
  pnlSol: number;
  trades: Trade[];
  vetoed: number;
}

/** Une passe par session : toutes les règles voient les mêmes événements, avec la même graine d'exécution. */
async function runFile(file: string, seed: number): Promise<Record<string, Cell>> {
  const events = await loadEvents(file);
  const paper = loadPaperConfig();
  const bots = GRID.map((x) => {
    const cfg: RiskConfig = { ...base, ...x.cfg };
    if (env.str('RISK_WORST_LOSS_PCT') === '' && x.cfg.stopLossPct != null) cfg.worstLossPct = defaultWorstLossPct(x.cfg.stopLossPct, base.exitSlippagePct);
    if (env.str('RISK_WORST_LOSS_PCT') === '' && cfg.exitMode !== 'fixed') cfg.worstLossPct = defaultWorstLossPct(cfg.slMaxPct, base.exitSlippagePct);
    return { x, bot: new Bot({ strategy: makeStrategy(STRATEGY), risk: new RiskManager(cfg), executor: new PaperExecutor({ ...paper, seed }), log: quiet }) };
  });
  for (const e of events) for (const b of bots) await b.bot.handle(e);
  const out: Record<string, Cell> = {};
  for (const b of bots) {
    const r = await b.bot.finish();
    out[b.x.key] = {
      pnlSol: r.pnlSol,
      vetoed: r.vetoed,
      trades: b.bot.trades.map((t) => ({ pnlSol: t.pnlSol, pnlPct: t.pnlPct, openedAt: t.openedAt, closedAt: t.closedAt, exitReason: t.exitReason, slPct: t.slPct, tp1Done: t.tp1Done })),
    };
  }
  return out;
}

const sum = (xs: readonly number[]): number => xs.reduce((a, x) => a + x, 0);

/** Drawdown max (SOL) de la courbe cumulée des trades, dans l'ordre de fermeture. */
function maxDrawdownSol(trades: readonly Trade[]): number {
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const t of [...trades].sort((a, b) => a.closedAt - b.closedAt)) {
    cum += t.pnlSol;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  return dd;
}

const withoutBest = (trades: readonly Trade[]): number => {
  if (!trades.length) return 0;
  return sum(trades.map((t) => t.pnlSol)) - Math.max(...trades.map((t) => t.pnlSol));
};

interface Series {
  hourly: number[];
  trades: Trade[];
}

interface Verdict {
  totalSol: number;
  currentSol: number;
  betterHours: number;
  hours: number;
  mcBeat: number;
  withoutBestSol: number;
  currentWithoutBestSol: number;
  ddSol: number;
  currentDdSol: number;
  trades: number;
  checks: { pnl: boolean; hours: boolean; monteCarlo: boolean; robust: boolean };
  adopt: boolean;
}

/**
 * Les 4 critères, fixés avant le test :
 *  1) PnL net total > réglage actuel ;
 *  2) meilleure que l'actuel sur ≥ 60 % des heures jugées ;
 *  3) meilleure dans ≥ 90 % des tirages Monte Carlo (bootstrap des heures, apparié) ;
 *  4) sans son meilleur trade : PnL > 0 ET > actuel sans son meilleur trade ; drawdown ≤ 1,15 × l'actuel ; ≥ 30 trades.
 */
function decide(s: Series, cur: Series): Verdict {
  const totalSol = sum(s.hourly);
  const currentSol = sum(cur.hourly);
  const diffs = s.hourly.map((x, i) => x - (cur.hourly[i] ?? 0));
  const betterHours = diffs.filter((d) => d > 0).length;
  const hours = s.hourly.length;
  const mcBeat = pairedBootstrap(diffs);
  const withoutBestSol = withoutBest(s.trades);
  const currentWithoutBestSol = withoutBest(cur.trades);
  const ddSol = maxDrawdownSol(s.trades);
  const currentDdSol = maxDrawdownSol(cur.trades);
  const checks = {
    pnl: totalSol > currentSol,
    hours: betterHours >= Math.ceil(0.6 * hours),
    monteCarlo: mcBeat >= 0.9,
    robust: withoutBestSol > 0 && withoutBestSol > currentWithoutBestSol && ddSol <= 1.15 * currentDdSol + 1e-12 && s.trades.length >= 30,
  };
  return { totalSol, currentSol, betterHours, hours, mcBeat, withoutBestSol, currentWithoutBestSol, ddSol, currentDdSol, trades: s.trades.length, checks, adopt: Object.values(checks).every(Boolean) };
}

const ok = (b: boolean): string => (b ? '✅' : '❌');

async function main(): Promise<void> {
  const list = files();
  if (list.length < MIN_TRAIN + 1) throw new Error(`il faut au moins ${MIN_TRAIN + 1} sessions (trouvées : ${list.length})`);
  const start = loadPaperConfig().startBalanceSol;
  const pct = (sol: number): string => `${sol >= 0 ? '+' : ''}${fmt((sol / start) * 100)} %`;
  console.log(`Règles de sortie — stratégie ${STRATEGY} — ${list.length} sessions × ${GRID.length} règles — ARGENT FICTIF`);
  console.log(`Actuel : SL ${base.stopLossPct} % / TP ${base.takeProfitPct} % / trailing ${base.trailingStopPct} % dès +${base.trailingArmPct} % / ${base.maxHoldSec} s`);
  console.log(`Anti-bundle (fixé avant) : même slot > ${(ANTI_BUNDLE.maxSameSlotBuyShare ?? 0) * 100} %, top 3 > ${(ANTI_BUNDLE.maxEarlyTop3Share ?? 0) * 100} %, ≥ ${ANTI_BUNDLE.maxMicroBuyCluster} wallets identiques\n`);

  const byFile: Array<Record<string, Cell>> = [];
  for (const [i, f] of list.entries()) {
    const t0 = Date.now();
    byFile.push(await runFile(f, 1));
    const cur = byFile[i]?.[CURRENT_KEY];
    console.log(`  ${String(i + 1).padStart(2)}/${list.length} ${f} : actuel ${pct(cur?.pnlSol ?? 0)} (${cur?.trades.length ?? 0} trades) — ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
  const judged = byFile.slice(MIN_TRAIN);
  const series = (key: string, cells: ReadonlyArray<Record<string, Cell>>): Series => ({ hourly: cells.map((c) => c[key]?.pnlSol ?? 0), trades: cells.flatMap((c) => c[key]?.trades ?? []) });
  const current = series(CURRENT_KEY, judged);

  // 1. walk-forward : la seule mesure qui compte pour décider
  console.log(`\n▶ Hors échantillon (walk-forward, heures ${MIN_TRAIN + 1} à ${list.length}) : règle choisie sur les heures précédentes, jugée sur la suivante`);
  const wf: Series = { hourly: [], trades: [] };
  const steps: Array<{ file: string; chosen: string; chosenSol: number; currentSol: number }> = [];
  for (let i = MIN_TRAIN; i < list.length; i++) {
    let best = CURRENT_KEY;
    let bestPnl = sum(byFile.slice(0, i).map((c) => c[CURRENT_KEY]?.pnlSol ?? 0));
    for (const x of GRID) {
      const p = sum(byFile.slice(0, i).map((c) => c[x.key]?.pnlSol ?? 0));
      if (p > bestPnl) [best, bestPnl] = [x.key, p];
    }
    const ch = byFile[i]?.[best];
    wf.hourly.push(ch?.pnlSol ?? 0);
    wf.trades.push(...(ch?.trades ?? []));
    const step = { file: list[i] ?? '', chosen: best, chosenSol: ch?.pnlSol ?? 0, currentSol: byFile[i]?.[CURRENT_KEY]?.pnlSol ?? 0 };
    steps.push(step);
    console.log(`  heure ${String(i + 1).padStart(2)} : ${best.padEnd(30)} ${pct(step.chosenSol).padStart(9)}   actuel ${pct(step.currentSol).padStart(9)}`);
  }
  const v = decide(wf, current);
  console.log(`\n  Critère 1 — PnL net : ${pct(v.totalSol)} contre ${pct(v.currentSol)} pour l'actuel  ${ok(v.checks.pnl)}`);
  console.log(`  Critère 2 — heures gagnées : ${v.betterHours}/${v.hours} (il en faut ${Math.ceil(0.6 * v.hours)})  ${ok(v.checks.hours)}`);
  console.log(`  Critère 3 — Monte Carlo : meilleure dans ${fmt(v.mcBeat * 100, 0)} % des tirages (il faut ≥ 90 %)  ${ok(v.checks.monteCarlo)}`);
  console.log(
    `  Critère 4 — sans le meilleur trade : ${pct(v.withoutBestSol)} (actuel ${pct(v.currentWithoutBestSol)}) ; drawdown ${pct(-v.ddSol)} (max ${pct(-1.15 * v.currentDdSol)}) ; ${v.trades} trades (≥ 30)  ${ok(v.checks.robust)}`,
  );

  // 2. chaque règle telle quelle sur les mêmes heures (information : beaucoup de règles comparées ⇒ un succès isolé peut être de la chance)
  console.log(`\n▶ Chaque règle sur les heures ${MIN_TRAIN + 1} à ${list.length} (${GRID.length} règles comparées : une seule qui passe peut être de la chance)`);
  console.log('  ' + ['règle'.padEnd(32), 'PnL'.padEnd(10), 'trades'.padEnd(7), 'moy/trade'.padEnd(10), 'h>actuel'.padEnd(9), 'MC'.padEnd(5), 'sans best'.padEnd(10), 'DD'.padEnd(9), 'SL médian'.padEnd(10), 'critères'].join(' '));
  const rows = GRID.map((x) => {
    const s = series(x.key, judged);
    const d = decide(s, current);
    const sls = s.trades.map((t) => t.slPct).filter((n): n is number => n != null).sort((a, b) => a - b);
    const perTradePct = s.trades.length ? sum(s.trades.map((t) => t.pnlPct)) / s.trades.length : 0;
    return { key: x.key, family: x.family, ...d, perTradePct, slMedian: sls.length ? (sls[Math.floor(sls.length / 2)] ?? null) : null, mc: sessionMonteCarlo(s.trades, { blockSec: 600 }).pPositive };
  }).sort((a, b) => b.totalSol - a.totalSol);
  for (const r of rows) {
    const passed = Object.values(r.checks).filter(Boolean).length;
    console.log(
      '  ' +
        [
          r.key.padEnd(32),
          pct(r.totalSol).padEnd(10),
          String(r.trades).padEnd(7),
          `${fmt(r.perTradePct)} %`.padEnd(10),
          `${r.betterHours}/${r.hours}`.padEnd(9),
          `${fmt(r.mcBeat * 100, 0)}%`.padEnd(5),
          pct(r.withoutBestSol).padEnd(10),
          pct(-r.ddSol).padEnd(9),
          (r.slMedian == null ? '—' : `${fmt(r.slMedian, 1)} %`).padEnd(10),
          r.key === CURRENT_KEY ? 'référence' : `${passed}/4${r.adopt ? ' ✅' : ''}`,
        ].join(' '),
    );
  }

  const curPer = rows.find((r) => r.key === CURRENT_KEY)?.perTradePct ?? 0;
  if (curPer < 0) {
    console.log(`\n  ⚠️  Piège : l'actuel perd ${fmt(curPer)} % par trade. Toute règle qui trade MOINS perd moins au total sans être meilleure.`);
    console.log('     Regarde la colonne « moy/trade » : un vrai progrès baisse la perte PAR TRADE, pas seulement le nombre de trades.');
  }

  console.log('\n▶ Décision (règle fixée avant le test)');
  if (v.adopt) console.log(`  ✅ Changement justifié hors échantillon. Règle retenue à la dernière heure : ${steps.at(-1)?.chosen}`);
  else console.log('  ❌ La sélection hors échantillon ne passe pas les 4 critères : on garde le réglage actuel.');

  mkdirSync(LOG_DIR, { recursive: true });
  const out = join(LOG_DIR, `exit-grid-${stamp()}.json`);
  writeFileSync(out, JSON.stringify({ strategy: STRATEGY, files: list, base, antiBundle: ANTI_BUNDLE, walkForward: { steps, verdict: v }, rules: rows }, null, 2));
  console.log(`Détails : ${out}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
