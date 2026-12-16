import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountStats, KEPT, RETIRED } from '../src/tools/obsidian-sync';

test('comptes : témoins du hasard et jumeaux @horaire exclus, GARDE regroupé, rugs < −40 %', () => {
  const L = (account: string, pnlSol: number, pnlPct: number, at = '2026-12-14T10:00:00Z') => JSON.stringify({ account, pnlSol, solIn: 0.1, pnlPct, at });
  const m = accountStats([L('PN-30-A', 0.03, 30), L('PN-30-A', -0.05, -50), L('PN-30-A-hasard-1', 1, 10), L('PN-30-A@horaire', 1, 10), L('GARDE[seul:M4]', 0.01, 10), L('GARDE[aucun]', 0.01, 10), L('PN-30-A', 9, 9, '2026-12-01T00:00:00Z'), 'ligne coupée'], '2026-12-10');
  const a = m.get('PN-30-A')!;
  assert.equal(a.n, 2);
  assert.ok(Math.abs(a.pnl + 0.02) < 1e-9);
  assert.equal(a.rugs, 1);
  assert.equal(a.win, 1);
  assert.equal(m.get('GARDE')!.n, 2);
  assert.equal(m.has('PN-30-A-hasard-1'), false);
});

test('aucun compte à la fois gardé et retiré', () => {
  const kept = new Set(KEPT.map((k) => k.id));
  assert.deepEqual(RETIRED.filter((r) => kept.has(r.id)), []);
});
