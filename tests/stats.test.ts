import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootstrapBeat, sessionMonteCarlo } from '../src/6-monitoring/stats';

const trades = (pnls: number[]) => pnls.map((pnlSol, i) => ({ pnlSol, openedAt: i * 60_000 }));

test('Monte Carlo : session uniformément gagnante = gain robuste', () => {
  const m = sessionMonteCarlo(trades(Array.from({ length: 30 }, () => 0.01)), { runs: 2000 });
  assert.equal(m.pPositive, 1);
  assert.ok(Math.abs(m.p50 - 0.3) < 1e-9);
});

test('Monte Carlo : une session sauvée par un seul trade est démasquée', () => {
  const pnls = [...Array.from({ length: 29 }, () => -0.02), 1.0]; // +0,42 SOL grâce à un seul +1 SOL
  const m = sessionMonteCarlo(trades(pnls), { runs: 5000 });
  assert.ok(m.pnlSol > 0);
  assert.ok(m.pPositive < 0.8, `pPositive ${m.pPositive}`);
  assert.ok(m.withoutTop3Sol < 0);
  assert.equal(m.top3Share, 1);
});

test('Monte Carlo : reproductible et tranches de temps', () => {
  const t = trades([0.1, -0.05, 0.02, -0.01, 0.03, -0.2, 0.05]);
  assert.deepEqual(sessionMonteCarlo(t, { runs: 500, seed: 3 }), sessionMonteCarlo(t, { runs: 500, seed: 3 }));
  const blocks = sessionMonteCarlo(t, { runs: 500, blockSec: 600 }); // tout dans une tranche de 10 min
  assert.equal(blocks.p5, blocks.p95);
  assert.deepEqual(sessionMonteCarlo([], {}).trades, 0);
});

test('bootstrapBeat : sépare un vrai écart, pas du bruit', () => {
  const a = Array.from({ length: 50 }, (_, i) => 2 + (i % 5));
  const b = Array.from({ length: 50 }, (_, i) => -2 + (i % 5));
  assert.ok(bootstrapBeat(a, b, 2000) > 0.99);
  assert.ok(Math.abs(bootstrapBeat(a, a, 2000) - 0.5) < 0.1);
  assert.ok(Number.isNaN(bootstrapBeat([1], [2])));
});
