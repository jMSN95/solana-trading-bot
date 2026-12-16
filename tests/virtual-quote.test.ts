// 10/12 23h : réserve virtuelle des pools PumpSwap (le programme prix avec quote + réserve virtuelle)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { virtualQuote } from '../src/2-parser/pumpswap';
import { effQuote, PoolBook } from '../src/3-strategy/pumpswap-momentum';

test('réserve virtuelle lue dans les événements de vente (octet 392) et d’achat (après le nom d’instruction)', () => {
  const sell = Buffer.alloc(449);
  sell.writeBigUInt64LE(16_921_669_617n, 392);
  assert.equal(virtualQuote(sell, false), 16_921_669_617);
  const neg = Buffer.alloc(449);
  neg.writeBigInt64LE(-5n, 392);
  neg.writeBigInt64LE(-1n, 400);
  assert.equal(virtualQuote(neg, false), -5);
  const name = Buffer.from('buy_exact_quote_in_v2');
  const buy = Buffer.alloc(405 + name.length + 32 + 16 + 40);
  buy.writeUInt32LE(name.length, 401);
  name.copy(buy, 405);
  buy.writeBigUInt64LE(17_000_000_000n, 405 + name.length + 32);
  assert.equal(virtualQuote(buy, true), 17_000_000_000);
  assert.equal(virtualQuote(Buffer.alloc(352), false), undefined);
  assert.equal(virtualQuote(Buffer.alloc(352), true), undefined);
});

test('le carnet garde la réserve virtuelle du dernier swap ; sinon celle du fichier de rejeu', () => {
  const b = new PoolBook();
  b.vqLookup = (p) => (p === 'P2' ? 7e9 : undefined);
  const sw = (pool: string, vq?: number) => ({ isBuy: true, pool, user: 'u', base: 1e9, quote: 1e8, poolBase: 1e15, poolQuote: 80e9, feeBps: 125, chainTs: 1_000, slot: 1, receivedAt: 1, ...(vq !== undefined ? { vq } : {}) });
  assert.ok(b.apply(sw('P1', 17e9)));
  assert.equal(effQuote(b.get('P1')!), 80e9 + 1e8 + 17e9);
  assert.ok(b.apply(sw('P2')));
  assert.equal(b.get('P2')!.vq, 7e9);
  assert.ok(b.apply(sw('P3')));
  assert.equal(effQuote(b.get('P3')!), 80e9 + 1e8);
});
