import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Activity, decodeAmount, decodePool } from '../src/lp-watch';

test('lp-watch : décodage du compte Pool (offsets vérifiés on-chain) et du montant d’un coffre', () => {
  const d = Buffer.alloc(301);
  d.fill(1, 11, 43); // créateur
  d.fill(2, 107, 139); // lp_mint
  d.fill(3, 171, 203); // coffre SOL
  d.writeBigUInt64LE(123_456n, 203);
  const p = decodePool(d);
  assert.ok(p);
  assert.equal(p.lpSupply, 123_456);
  assert.notEqual(p.lpMint, p.quoteVault);
  assert.equal(decodePool(Buffer.alloc(100)), null);
  const a = Buffer.alloc(8);
  a.writeBigUInt64LE(5_000_000_000n);
  assert.equal(decodeAmount(a), 5e9);
});

test('lp-watch : seuls les pools actifs (≥ N swaps sur la fenêtre) sont suivis, les plus actifs d’abord', () => {
  const act = new Activity();
  for (let i = 0; i < 60; i++) act.add('A', 1000 + i);
  for (let i = 0; i < 80; i++) act.add('B', 1000 + i);
  for (let i = 0; i < 10; i++) act.add('C', 1000 + i);
  assert.deepEqual(act.top(2000, 600_000, 50, 10), ['B', 'A']);
  assert.deepEqual(act.top(2000 + 700_000, 600_000, 50, 10), [], 'fenêtre dépassée');
});
