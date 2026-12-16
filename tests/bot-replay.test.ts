import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadRiskConfig } from '../config/risk';
import { EventRecorder, ReplaySource } from '../src/1-data/replay';
import { MarketSimulator, REGIMES } from '../src/1-data/simulator';
import type { MarketSource } from '../src/1-data/source';
import { loadMomentumParams, MomentumStrategy, RandomStrategy, type Strategy } from '../src/3-strategy/strategies';
import { RiskManager } from '../src/4-decision/risk-manager';
import { loadPaperConfig, PaperExecutor } from '../src/5-execution/paper-executor';
import { Logger } from '../src/6-monitoring/logger';
import { Bot } from '../src/bot';
import type { MarketEvent } from '../src/types';

const sim = (seed: number) => new MarketSimulator({ seed, durationSec: 900, regime: REGIMES.hot });

async function collect(src: MarketSource): Promise<MarketEvent[]> {
  const all: MarketEvent[] = [];
  for await (const e of src.events()) all.push(e);
  return all;
}

async function run(src: MarketSource, strategy: Strategy = new MomentumStrategy(loadMomentumParams())) {
  const bot = new Bot({ strategy, risk: new RiskManager(loadRiskConfig()), executor: new PaperExecutor({ ...loadPaperConfig(), seed: 9 }), log: new Logger('silent') });
  let maxOpen = 0;
  for await (const e of src.events()) {
    await bot.handle(e);
    maxOpen = Math.max(maxOpen, bot.open.length);
  }
  return { bot, maxOpen, report: await bot.finish() };
}

test('simulateur déterministe et horodatages croissants', async () => {
  const a = await collect(sim(5));
  const b = await collect(sim(5));
  assert.ok(a.length > 2000, `${a.length} événements`);
  assert.deepEqual(a, b);
  for (let i = 1; i < a.length; i++) assert.ok((a[i]?.ts ?? 0) >= (a[i - 1]?.ts ?? 0));
});

test('simulateur : le hasard ne doit pas être rentable', async () => {
  const { report } = await run(sim(21), new RandomStrategy(0.2, 1));
  assert.ok(report.trades > 10, `${report.trades} trades`);
  assert.ok(report.pnlSol < 0, `le hasard gagne ${report.pnlSol} SOL : simulateur trop optimiste`);
});

test('bot : comptabilité exacte et limite de positions jamais dépassée', async () => {
  const { bot, maxOpen, report } = await run(sim(5));
  assert.ok(report.trades > 0);
  assert.equal(bot.open.length, 0);
  assert.ok(maxOpen <= loadRiskConfig().maxOpenPositions, `max ouvert : ${maxOpen}`);
  const sum = bot.trades.reduce((a, t) => a + t.pnlSol, 0);
  assert.ok(Math.abs(report.endSol - (report.startSol + sum - report.failedTxSol)) < 1e-9);
});

test('rejeu JSONL = même résultat que la session d’origine', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memebot-'));
  try {
    const rec = new EventRecorder(dir);
    for (const e of await collect(sim(11))) rec.record(e);
    const live = await run(sim(11));
    const replay = await run(new ReplaySource(rec.file));
    assert.equal(replay.report.trades, live.report.trades);
    assert.ok(Math.abs(replay.report.endSol - live.report.endSol) < 1e-9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rug : la vente ratée n’est pas réessayée en boucle (frais bornés)', async () => {
  const { freshCurve, buy, sell } = await import('../src/2-parser/curve');
  const bot = new Bot({
    strategy: { name: 'toujours', evaluate: (t) => ({ mint: t.mint, strategy: 'toujours', reason: 'test' }) },
    risk: new RiskManager(loadRiskConfig()),
    executor: new PaperExecutor({ ...loadPaperConfig(), failureRate: 0 }),
    log: new Logger('silent'),
  });
  let curve = freshCurve();
  let ts = 1_000_000;
  const ev = (isBuy: boolean, c: typeof curve): MarketEvent => ({ kind: 'trade', ts: (ts += 500), mint: 'R', trader: 'X', isBuy, sol: 1, tokens: 1, curve: c });
  await bot.handle({ kind: 'create', ts, mint: 'R', creator: 'C', name: 'r', symbol: 'RUG' });
  for (let i = 0; i < 30; i++) await bot.handle(ev(true, (curve = buy(curve, 0.5).curve))); // entrée
  curve = sell(curve, curve.virtualTokens).curve; // le créateur vide la courbe
  for (let i = 0; i < 600; i++) await bot.handle(ev(false, curve)); // 5 minutes de marché mort
  const r = await bot.finish();
  assert.ok(r.failedTx <= 6, `${r.failedTx} ventes ratées : boucle de frais`);
  assert.equal(bot.open.length, 0);
});
