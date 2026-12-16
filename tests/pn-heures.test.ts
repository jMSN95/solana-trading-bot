/** §41 (12/12) : comptes PN « -H » — heures de Paris exclues et glissement d'entrée ≤ 3 %. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offHour, parisHour, PNH, poolNeuf30A, PoolNeufWatch, withHoursFilter } from '../src/v4/pool-neuf';

test('parisHour : heure de Paris, hiver (UTC+1) et été (UTC+2)', () => {
  assert.equal(parisHour(Date.parse('2026-12-12T07:30:00Z')), 8);
  assert.equal(parisHour(Date.parse('2026-12-12T23:10:00Z')), 0);
  assert.equal(parisHour(Date.parse('2026-07-01T06:00:00Z')), 8);
});

test('offHour : 8h-12h et 20h-24h exclus, bornes comprises au début seulement', () => {
  assert.deepEqual([7, 8, 11, 12, 19, 20, 23, 0].map(offHour), [false, true, true, false, false, true, true, false]);
});

test('withHoursFilter : refuse aux heures exclues, glissement 3 %, compte et description', () => {
  const w = new PoolNeufWatch({ orientation: () => 'quote-sol' });
  const d = withHoursFilter(poolNeuf30A(w, 'PN-30-A-H'), w);
  assert.equal(d.id, 'PN-30-A-H');
  assert.equal(d.session.maxEntrySlippagePct, PNH.maxEntrySlippagePct);
  const check = d.checks.at(-1)![1];
  w.realNow = Date.parse('2026-12-12T09:00:00Z'); // 10h Paris
  assert.equal(check({} as never, 'p', 0, 0.1), 'x');
  w.realNow = Date.parse('2026-12-12T05:00:00Z'); // 6h Paris
  assert.equal(check({} as never, 'p', 0, 0.1), null);
});
