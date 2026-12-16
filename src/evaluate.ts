/**
 * Évaluation HORS ÉCHANTILLON d'une stratégie sur des sessions réelles enregistrées.
 *
 *   EVAL_FILES=logs/events-A.jsonl[,…] [EVAL_STRATEGY=momentum] npx tsx src/evaluate.ts
 *
 * - la stratégie est rejouée une fois (mêmes frais, même délai, même RiskManager que le live) ;
 * - le témoin aléatoire est rejoué sur EVAL_RANDOM_SEEDS graines, avec une probabilité calibrée
 *   pour prendre à peu près autant de trades ;
 * - p (rang) = part des versions aléatoires qui font au moins aussi bien que la stratégie ;
 * - IC 95 % par bootstrap sur le PnL moyen par trade.
 * Résultat écrit dans logs/eval-*.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRiskConfig } from '../config/risk';
import { makeChainClock } from './1-data/chain-clock';
import { ReplaySource } from './1-data/replay';
import { RandomStrategy, type Strategy } from './3-strategy/strategies';
import { RiskManager } from './4-decision/risk-manager';
import { loadPaperConfig, PaperExecutor } from './5-execution/paper-executor';
import { Logger, stamp } from './6-monitoring/logger';
import { fmt, printMonteCarlo, type Report } from './6-monitoring/metrics';
import { bootstrapBeat, mean, sessionMonteCarlo, type SessionMonteCarlo } from './6-monitoring/stats';
import { Bot } from './bot';
import { makeStrategy, STRATEGY_NAMES } from './3-strategy/registry';
import { env } from './shared/env';
import { Rng } from './shared/rng';
import type { ClosedTrade, MarketEvent } from './types';

env.load();
const FILES = env.list('EVAL_FILES');
const SEEDS = env.num('EVAL_RANDOM_SEEDS', 50);
const quiet = new Logger('silent');

async function loadEvents(file: string): Promise<MarketEvent[]> {
  const out: MarketEvent[] = [];
  const clock = makeChainClock();
  for await (const raw of new ReplaySource(file).events()) for (const e of clock ? clock.process(raw) : [raw]) out.push(e);
  for (const e of clock?.flush() ?? []) out.push(e);
  return out;
}

async function run(events: MarketEvent[], strategy: Strategy, seed: number): Promise<{ report: Report; trades: readonly ClosedTrade[] }> {
  const bot = new Bot({ strategy, risk: new RiskManager(loadRiskConfig()), executor: new PaperExecutor({ ...loadPaperConfig(), seed }), log: quiet });
  for (const e of events) await bot.handle(e);
  return { report: await bot.finish(), trades: bot.trades };
}

/** IC 95 % par bootstrap de la moyenne. */
function bootstrapCi(xs: readonly number[], n = 2000): [number, number] {
  if (xs.length < 2) return [Number.NaN, Number.NaN];
  const rng = new Rng(99);
  const means: number[] = [];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < xs.length; j++) s += xs[Math.floor(rng.next() * xs.length)] ?? 0;
    means.push(s / xs.length);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(0.025 * n)] ?? Number.NaN, means[Math.floor(0.975 * n)] ?? Number.NaN];
}

export interface EvalResult {
  file: string;
  strategy: string;
  trades: number;
  pnlPct: number;
  perTradeMean: number;
  perTradeCi: [number, number];
  winRatePct: number;
  random: { pnlPctMean: number; tradesMean: number; perTradeMean: number; beatShare: number };
  /** P(moyenne par trade de la stratégie > celle du hasard), bootstrap. */
  beatRandomBootstrap: number;
  monteCarlo: SessionMonteCarlo;
  exits: Record<string, number>;
}

export async function evaluate(file: string, strategyName: string): Promise<EvalResult> {
  const events = await loadEvents(file);
  const s = await run(events, makeStrategy(strategyName), 1);
  const per = s.trades.map((t) => t.pnlPct);
  // calibrer le hasard pour qu'il prenne ~autant de trades (le RiskManager refuse une partie des tirages)
  const target = Math.max(5, s.report.trades);
  let p = 0.05;
  for (let it = 0; it < 4; it++) {
    const got = mean(await Promise.all([0, 1, 2].map(async (k) => (await run(events, new RandomStrategy(p, 500 + k), 1)).report.trades)));
    if (got <= 0) p = Math.min(1, p * 4);
    else p = Math.min(1, p * (target / got));
  }
  const rnd: Report[] = [];
  const rndPer: number[] = [];
  for (let k = 0; k < SEEDS; k++) {
    const r = await run(events, new RandomStrategy(p, 1000 + k), 1);
    rnd.push(r.report);
    rndPer.push(...r.trades.map((t) => t.pnlPct));
  }
  return {
    file,
    strategy: strategyName,
    trades: s.report.trades,
    pnlPct: s.report.pnlPct,
    perTradeMean: mean(per),
    perTradeCi: bootstrapCi(per),
    winRatePct: s.report.winRatePct,
    random: {
      pnlPctMean: mean(rnd.map((r) => r.pnlPct)),
      tradesMean: mean(rnd.map((r) => r.trades)),
      perTradeMean: mean(rndPer),
      beatShare: rnd.filter((r) => r.pnlPct >= s.report.pnlPct).length / rnd.length,
    },
    beatRandomBootstrap: bootstrapBeat(per, rndPer),
    monteCarlo: sessionMonteCarlo(s.trades, { blockSec: 600 }),
    exits: s.report.exits,
  };
}

async function main(): Promise<void> {
  if (FILES.length === 0) throw new Error('EVAL_FILES vide');
  const strategies = env.list('EVAL_STRATEGY').length ? env.list('EVAL_STRATEGY') : ['momentum'];
  for (const n of strategies) if (!STRATEGY_NAMES.includes(n)) throw new Error(`stratégie inconnue : ${n} (${STRATEGY_NAMES.join(', ')})`);
  const results: EvalResult[] = [];
  for (const file of FILES) {
    for (const name of strategies) {
      const r = await evaluate(file, name);
      results.push(r);
      console.log(`\n▶ ${name} sur ${file}`);
      console.log(`  stratégie : ${r.trades} trades, PnL ${fmt(r.pnlPct)} %, gagnants ${fmt(r.winRatePct, 1)} %, moyenne/trade ${fmt(r.perTradeMean)} % (IC95 ${fmt(r.perTradeCi[0])} ; ${fmt(r.perTradeCi[1])})`);
      console.log(`  hasard (${SEEDS} graines) : ${fmt(r.random.tradesMean, 1)} trades, PnL moyen ${fmt(r.random.pnlPctMean)} %, moyenne/trade ${fmt(r.random.perTradeMean)} %`);
      console.log(`  p (part du hasard qui fait au moins aussi bien) = ${fmt(r.random.beatShare, 2)}`);
      console.log(`  Monte Carlo : meilleure que le hasard dans ${fmt(r.beatRandomBootstrap * 100, 0)} % des tirages ; ${printMonteCarlo(r.monteCarlo, loadPaperConfig().startBalanceSol).replace(/^Monte Carlo\s+/, '')}`);
      console.log(`  sorties : ${JSON.stringify(r.exits)}`);
    }
  }
  const dir = env.str('LOG_DIR', 'logs');
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `eval-${stamp()}.json`);
  writeFileSync(out, JSON.stringify(results, null, 2));
  console.log(`\nDétails : ${out}`);
}

if (process.argv[1]?.endsWith('evaluate.ts')) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
