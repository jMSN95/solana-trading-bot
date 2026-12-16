/**
 * J5 — Benchmark : B (momentum) contre C (témoin aléatoire), sur deux périodes.
 * Les deux stratégies voient exactement les mêmes événements, avec les mêmes frais, la même
 * latence simulée et le même RiskManager.
 *
 *   npm run benchmark                                       → 2 régimes simulés (mécanique seulement)
 *   BENCH_FILES=logs/events-A.jsonl,logs/events-B.jsonl npm run benchmark   → 2 périodes RÉELLES
 *
 * Variables : BENCH_RUNS (20), BENCH_DURATION_SEC (3600, simulation), BENCH_RANDOM_P (0.08).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRiskConfig } from '../config/risk';
import { makeChainClock } from './1-data/chain-clock';
import { ReplaySource } from './1-data/replay';
import { MarketSimulator, REGIME_NAMES, REGIMES } from './1-data/simulator';
import type { MarketSource } from './1-data/source';
import { loadMomentumParams, MomentumStrategy, RandomStrategy } from './3-strategy/strategies';
import { RiskManager } from './4-decision/risk-manager';
import { loadPaperConfig, PaperExecutor } from './5-execution/paper-executor';
import { Logger, stamp } from './6-monitoring/logger';
import { fmt, type Report } from './6-monitoring/metrics';
import { bootstrapBeat, mean, stdev, welch } from './6-monitoring/stats';
import { Bot } from './bot';
import { env } from './shared/env';

env.load();
const RUNS = env.num('BENCH_RUNS', 20);
const DURATION = env.num('BENCH_DURATION_SEC', 3600);
const RANDOM_P = env.num('BENCH_RANDOM_P', 0.08);
const FILES = env.list('BENCH_FILES');
const REAL = FILES.length > 0;
const paper = loadPaperConfig();
const quiet = new Logger('silent');

const periods: Array<{ name: string; source: (run: number) => MarketSource }> = REAL
  ? FILES.map((f) => ({ name: `réel ${f}`, source: () => new ReplaySource(f) }))
  : REGIME_NAMES.map((r, i) => ({
      name: `simulé ${REGIMES[r].label}`,
      source: (run: number) => new MarketSimulator({ seed: 10_000 * (i + 1) + run, durationSec: DURATION, regime: REGIMES[r] }),
    }));

async function runOnce(source: MarketSource, run: number): Promise<Array<Report & { perTrade: number[] }>> {
  const make = (strategy: MomentumStrategy | RandomStrategy) =>
    new Bot({ strategy, risk: new RiskManager(loadRiskConfig()), executor: new PaperExecutor({ ...paper, seed: 31 * (run + 1) }), log: quiet });
  const bots = [make(new MomentumStrategy(loadMomentumParams())), make(new RandomStrategy(RANDOM_P, 7919 * (run + 1)))];
  const clock = REAL ? makeChainClock() : undefined; // FEED_CLOCK=chain : même horloge simulée que le live
  for await (const raw of source.events()) for (const e of clock ? clock.process(raw) : [raw]) for (const b of bots) await b.handle(e);
  for (const e of clock?.flush() ?? []) for (const b of bots) await b.handle(e);
  return Promise.all(bots.map(async (b) => ({ ...(await b.finish()), perTrade: b.trades.map((t) => t.pnlPct) })));
}

const col = (s: string, w: number) => s.padEnd(w);

async function main(): Promise<void> {
  console.log(`Benchmark J5 — ${periods.length} période(s) × ${RUNS} runs — ARGENT FICTIF\n`);
  if (periods.length < 2) console.log('⚠️  J5 demande DEUX périodes distinctes.\n');

  const results: Record<string, Record<string, Array<Report & { perTrade: number[] }>>> = {};
  const passed: boolean[] = [];

  for (const p of periods) {
    const by: Record<string, Array<Report & { perTrade: number[] }>> = {};
    for (let run = 0; run < RUNS; run++) {
      for (const r of await runOnce(p.source(run), run)) (by[r.label] ??= []).push(r);
    }
    results[p.name] = by;

    console.log(`▶ ${p.name}`);
    console.log('  ' + [col('stratégie', 11), col('PnL moy %', 10), col('écart-type', 11), col('runs > 0', 9), col('trades/run', 11), col('gagnants', 9), col('moy/trade %', 12), col('DD max %', 8)].join(' '));
    for (const [label, reps] of Object.entries(by)) {
      const pnl = reps.map((r) => r.pnlPct);
      const trades = reps.reduce((a, r) => a + r.trades, 0);
      console.log(
        '  ' +
          [
            col(label, 11),
            col(fmt(mean(pnl)), 10),
            col(fmt(stdev(pnl)), 11),
            col(`${pnl.filter((x) => x > 0).length}/${reps.length}`, 9),
            col(fmt(trades / reps.length, 1), 11),
            col(trades ? `${fmt(mean(reps.filter((r) => r.trades).map((r) => r.winRatePct)), 1)} %` : '—', 9),
            col(fmt(mean(reps.map((r) => r.avgTradePct))), 12),
            col(fmt(mean(reps.map((r) => r.maxDrawdownPct))), 8),
          ].join(' '),
      );
    }
    const b = (by['momentum'] ?? []).map((r) => r.pnlPct);
    const c = (by['aléatoire'] ?? []).map((r) => r.pnlPct);
    const w = welch(b, c);
    const ok = mean(b) > mean(c) && w.p < 0.05;
    passed.push(ok);
    console.log(`  momentum vs aléatoire : t=${fmt(w.t)}  p≈${fmt(w.p, 4)}  → ${ok ? 'momentum bat le hasard' : 'momentum ne bat PAS le hasard'}`);
    const beat = bootstrapBeat((by['momentum'] ?? []).flatMap((r) => r.perTrade), (by['aléatoire'] ?? []).flatMap((r) => r.perTrade));
    console.log(`  Monte Carlo par trade : momentum meilleur que le hasard dans ${fmt(beat * 100, 0)} % des tirages (≥ 95 % pour y croire)`);
    if (mean(c) > 0) console.log('  ⚠️  le hasard est gagnant sur cette période : méfiance (données trop favorables ?)');
    console.log();
  }

  const dir = env.str('LOG_DIR', 'logs');
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `benchmark-${stamp()}.json`);
  writeFileSync(out, JSON.stringify({ real: REAL, runs: RUNS, randomP: RANDOM_P, results }, null, 2));

  if (!REAL) {
    console.log('ℹ️  Données SIMULÉES : le critère J5 ne peut pas être validé ici (on ne teste que la mécanique).');
    console.log('    Pour J5 : 2 sessions `npm run paper` à des moments différents, puis BENCH_FILES=a.jsonl,b.jsonl npm run benchmark');
  } else {
    console.log(passed.length >= 2 && passed.every(Boolean) ? '✅ J5 validé sur les périodes réelles fournies.' : '❌ J5 non validé : pas d’exécution réelle.');
  }
  console.log(`Détails : ${out}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
