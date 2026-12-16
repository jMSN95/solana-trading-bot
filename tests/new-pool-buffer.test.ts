import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Swap } from '../src/2-parser/pumpswap';
import { NewPoolBuffer } from '../src/v4/new-pool-buffer';
import { PoolNeufWatch } from '../src/v4/pool-neuf';

const H = Date.UTC(2026, 11, 10, 12, 10, 0);
const sw = (pool: string, t: number): Swap => ({ isBuy: true, pool, user: 'u' + t, base: 1, quote: 0.1e9, poolBase: 1e15, poolQuote: 68e9, feeBps: 125, chainTs: t, slot: 0, receivedAt: t });

test('pools neufs : les swaps d’avant la résolution du sens sont rendus une fois, dans l’ordre, sans les trop vieux', () => {
  const b = new NewPoolBuffer(10, 300, 180_000);
  b.hold(sw('P', H - 200_000));
  for (let i = 0; i < 5; i++) b.hold(sw('P', H + i));
  const out = b.release('P', 'quote-sol', H + 10);
  assert.equal(out.length, 5, 'le swap de plus de 3 min est exclu');
  assert.deepEqual(out.map((s) => s.chainTs), [H, H + 1, H + 2, H + 3, H + 4]);
  assert.equal(b.release('P', 'quote-sol', H + 10).length, 0, 'une seule fois');
  assert.equal(b.release('X', 'quote-sol', H).length, 0);
});

test('pools neufs : plafond du nombre de pools (le plus ancien est évincé) et de swaps par pool', () => {
  const b = new NewPoolBuffer(2, 3);
  for (const p of ['A', 'B', 'C']) b.hold(sw(p, H));
  assert.equal(b.has('A'), false);
  assert.equal(b.dropped, 1);
  for (let i = 0; i < 10; i++) b.hold(sw('B', H + i));
  assert.equal(b.release('B', 'quote-sol', H + 20).length, 3);
});

test('PN-30 : 20 achats gardés pendant la résolution du sens comptent pour le signal', () => {
  const w = new PoolNeufWatch({ orientation: () => 'quote-sol' });
  w.observe(sw('autre', H - 10 * 60_000));
  const b = new NewPoolBuffer();
  for (let i = 0; i < 20; i++) b.hold(sw('P', H + i * 1000));
  for (const s of b.release('P', 'quote-sol', H + 21_000)) w.observe(s);
  assert.equal(w.counts.signals, 1);
});
