import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buy, freshCurve, sell } from '../src/2-parser/curve';
import { loadPaperConfig } from '../src/5-execution/paper-executor';
import type { Curve, MarketEvent } from '../src/types';
import { V3Engine } from '../src/v3/engine';
import { V3 } from '../src/v3/params';

const paper = () => ({ ...loadPaperConfig(), seed: 1, failureRate: 0 });

/** Token sain : 12 acheteurs distincts, achats réguliers de 0,25 SOL pendant 25 s (≈ 3 SOL nets). */
function healthyToken(mint = 'M'): { events: MarketEvent[]; curve: Curve; t: number } {
  const events: MarketEvent[] = [{ kind: 'create', ts: 0, mint, creator: 'DEV', name: 'T', symbol: 'T' }];
  let c = freshCurve();
  let t = 0;
  for (let i = 0; i < 12; i++) {
    t = 2000 + i * 2000;
    const r = buy(c, 0.25);
    c = r.curve;
    events.push({ kind: 'trade', ts: t, mint, trader: `B${i}`, isBuy: true, sol: 0.25, tokens: r.tokens, curve: c });
    events.push({ kind: 'tick', ts: t + 500 });
  }
  return { events, curve: c, t };
}

test('V3 : paramètres du plan figés', () => {
  assert.equal(V3.stopLossPct, 12);
  assert.equal(V3.positionSol, 0.1);
  assert.equal(V3.maxOpenPositions, 2);
  assert.equal(V3.minScore, 75);
  assert.equal(V3.maxHoldSec, 90);
});

test('V3 : achète un token sain puis sort quand le créateur vend', async () => {
  const e = new V3Engine({ paper: paper(), fixedDelayMs: 500 });
  const { events, curve, t } = healthyToken();
  for (const ev of events) await e.handle(ev);
  // un acheteur de plus, pour exécuter l'achat après le délai
  const r = buy(curve, 0.2);
  await e.handle({ kind: 'trade', ts: t + 1000, mint: 'M', trader: 'X', isBuy: true, sol: 0.2, tokens: r.tokens, curve: r.curve });
  const s = sell(r.curve, 1000);
  await e.handle({ kind: 'trade', ts: t + 3000, mint: 'M', trader: 'DEV', isBuy: false, sol: s.sol, tokens: 1000, curve: s.curve });
  await e.handle({ kind: 'tick', ts: t + 5000 });
  const done = await e.finish();
  assert.equal(done.trades.length, 1, JSON.stringify(e.vetoes));
  const tr = done.trades[0];
  assert.ok(tr);
  assert.equal(tr.exitReason, 'le créateur vend');
  assert.ok(tr.score >= 75);
  assert.ok(tr.costSol > 0.1 && tr.costSol < 0.11);
  assert.ok(tr.before.length > 0);
});

test('V3 : refuse si un premier acheteur a revendu', async () => {
  const e = new V3Engine({ paper: paper(), fixedDelayMs: 500 });
  const { events } = healthyToken();
  const first = events[1];
  assert.ok(first && first.kind === 'trade');
  // B0 revend tout au début (après le 3e achat), avant que le token passe les filtres de base
  const third = events[5];
  assert.ok(third && third.kind === 'trade');
  const dump = sell(third.curve, first.tokens);
  const evs: MarketEvent[] = [...events.slice(0, 7), { kind: 'trade', ts: third.ts + 100, mint: 'M', trader: 'B0', isBuy: false, sol: dump.sol, tokens: first.tokens, curve: dump.curve }];
  // la suite du token rejouée sur la courbe après la revente
  let c = dump.curve;
  for (const ev of events.slice(7)) {
    if (ev.kind !== 'trade') {
      evs.push(ev);
      continue;
    }
    const r = buy(c, ev.sol);
    c = r.curve;
    evs.push({ ...ev, tokens: r.tokens, curve: c });
  }
  for (const ev of evs) await e.handle(ev);
  await e.finish();
  assert.equal(e.trades.length, 0);
  assert.ok((e.vetoes['un premier acheteur revend'] ?? 0) > 0 || (e.vetoes['grosse vente récente'] ?? 0) > 0, JSON.stringify(e.vetoes));
});

test('V3 : stop-loss −12 % sur la cotation de vente', async () => {
  const e = new V3Engine({ paper: paper(), fixedDelayMs: 500 });
  const { events, curve, t } = healthyToken();
  for (const ev of events) await e.handle(ev);
  const r = buy(curve, 0.2);
  await e.handle({ kind: 'trade', ts: t + 1000, mint: 'M', trader: 'X', isBuy: true, sol: 0.2, tokens: r.tokens, curve: r.curve });
  // un acheteur (pas le créateur) revend gros : le prix chute nettement
  const crash = sell(r.curve, 80_000_000);
  await e.handle({ kind: 'trade', ts: t + 2000, mint: 'M', trader: 'B5', isBuy: false, sol: crash.sol, tokens: 80_000_000, curve: crash.curve });
  await e.handle({ kind: 'tick', ts: t + 4000 });
  const done = await e.finish();
  assert.equal(done.trades.length, 1);
  assert.match(done.trades[0]?.exitReason ?? '', /stop-loss|chute de liquidité/);
});
