import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChainClock } from '../src/1-data/chain-clock';
import { freshCurve } from '../src/2-parser/curve';
import { FeedLag } from '../src/6-monitoring/feed-lag';
import type { MarketEvent } from '../src/types';

const trade = (ts: number, chainTs: number, slot: number): MarketEvent => ({
  kind: 'trade', ts, mint: 'M', trader: 'T', isBuy: true, sol: 0.1, tokens: 1, curve: freshCurve(), chainTs, slot,
});

test('horloge simulée : un flux reçu avec 20 s de retard est recalé à ~400 ms', () => {
  const clock = new ChainClock({ lagMs: 400, jitterMs: 0 });
  const lag = new FeedLag(100, 1);
  const out: MarketEvent[] = [];
  // 10 slots (≈ 4 s) reçus avec 20 s de retard
  for (let i = 0; i < 10; i++) {
    const chain = 1_000_000 + i * 400;
    out.push(...clock.process(trade(chain + 20_000, Math.floor(chain / 1000) * 1000, 500 + i)));
  }
  out.push(...clock.flush());
  const trades = out.filter((e) => e.kind === 'trade');
  for (const e of trades) if (e.kind === 'trade') lag.add(e.ts, e.chainTs);
  const m = lag.medianMs();
  assert.ok(m !== null && m < 1000, `retard simulé ${m} ms`);
  for (let i = 1; i < out.length; i++) assert.ok((out[i]?.ts ?? 0) >= (out[i - 1]?.ts ?? 0), 'heures croissantes');
  assert.ok(out.some((e) => e.kind === 'tick'), 'ticks générés sur l’horloge simulée');
});

test('horloge simulée : les ticks muraux de la source sont ignorés', () => {
  const clock = new ChainClock({ lagMs: 400 });
  assert.deepEqual(clock.process({ kind: 'tick', ts: 123 }), []);
});

test('horloge simulée : remet dans l’ordre de la blockchain un flux livré en désordre', () => {
  const clock = new ChainClock({ lagMs: 400, jitterMs: 0 });
  const order = [3, 1, 2, 5, 4, 7, 6, 9, 8, 10];
  const out: MarketEvent[] = [];
  for (const i of order) out.push(...clock.process(trade(99_000_000, 1_000_000 + Math.floor((i * 400) / 1000) * 1000, 1000 + i)));
  out.push(...clock.flush());
  const slots = out.flatMap((e) => (e.kind === 'trade' && e.slot !== undefined ? [e.slot] : []));
  assert.deepEqual(slots, [...slots].sort((a, b) => a - b));
  assert.equal(slots.length, 10);
});

test('horloge simulée : une heure aberrante ne fait pas exploser la mémoire (bug du 24/11 04h37)', () => {
  const clock = new ChainClock({ lagMs: 400, jitterMs: 0 });
  const out: MarketEvent[] = [];
  out.push(...clock.process(trade(0, 1_795_491_000_000, 1)));
  out.push(...clock.process(trade(0, 864_691_128_475_057_000_000, 2))); // relevé réel
  out.push(...clock.process(trade(0, 1_795_491_001_000, 3)));
  out.push(...clock.flush());
  assert.ok(out.length < 20, `${out.length} événements générés`);
  assert.equal(clock.rejected, 1);
});

test('décodeur : événement invraisemblable rejeté', async () => {
  const { isPlausible } = await import('../src/2-parser/events');
  assert.equal(isPlausible(trade(1_795_491_000_000, 864_691_128_475_057_000_000, 1), 1_795_491_000_000), false);
  assert.equal(isPlausible(trade(1_795_491_000_000, 1_795_490_999_000, 1), 1_795_491_000_000), true);
});
