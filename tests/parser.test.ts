import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVENT, INSTRUCTION, NATIVE_SOL_QUOTE, WSOL_MINT } from '../config/programs';
import { buy, freshCurve, isConsistentCurve, LAUNCH_PRICE, multiple, priceFromRaw, progressPct, sell, virtualSolForMultiple } from '../src/2-parser/curve';
import { decodeLogLine, toMarketEvent } from '../src/2-parser/events';
import { base58 } from '../src/shared/base58';

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const i64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(v);
  return b;
};
const str = (s: string) => Buffer.concat([Buffer.from(Uint32Array.of(s.length).buffer), Buffer.from(s)]);

test('discriminators Anchor = valeurs connues de pump.fun', () => {
  assert.equal(INSTRUCTION.buy.toString('hex'), '66063d1201daebea');
  assert.equal(INSTRUCTION.sell.toString('hex'), '33e685a4017f83ad');
  assert.equal(EVENT.trade.toString('hex'), 'bddb7fd34ee661ee');
  assert.equal(EVENT.create.toString('hex'), '1b72a94ddeeb6376');
  assert.equal(EVENT.complete.toString('hex'), '5f72619cd42e9808');
});

test('prix : 6 décimales (token) contre 9 (SOL)', () => {
  assert.ok(Math.abs(LAUNCH_PRICE - 2.795899e-8) < 1e-13);
  assert.ok(Math.abs(priceFromRaw(30_000_000_000n, 1_073_000_000_000_000n) - LAUNCH_PRICE) < 1e-15);
});

test('courbe : un aller-retour ne crée pas d’argent', () => {
  const b = buy(freshCurve(), 1);
  const s = sell(b.curve, b.tokens);
  assert.ok(s.sol <= 1 + 1e-9 && s.sol > 0.999);
});

test('courbe : la remplir la termine vers ~85 SOL', () => {
  const r = buy(freshCurve(), 500);
  assert.equal(r.curve.complete, true);
  assert.ok(r.sol > 80 && r.sol < 90, `SOL utilisé : ${r.sol}`);
});

test('courbe : réserves cibles pour un multiple de prix', () => {
  const vs = virtualSolForMultiple(4);
  assert.ok(Math.abs(vs - 60) < 1e-9); // 30 × √4
  const r = buy(freshCurve(), vs - 30);
  assert.ok(Math.abs(multiple(r.curve) - 4) < 1e-9);
});

test('courbes 2026 : prix de lancement retrouvé par l’invariant, quel que soit le départ', () => {
  assert.equal(isConsistentCurve(freshCurve()), true);
  const c = buy(freshCurve(), 12).curve;
  assert.ok(Math.abs(multiple(c) - (c.virtualSol / 30) ** 2) < 1e-9);
  // courbe qui démarre à 14 SOL virtuels (mode « mayhem ») : on achète 3 SOL
  const mayhem = buy({ virtualSol: 14, virtualTokens: 1_073_000_000, realSol: 0, realTokens: 793_100_000, complete: false }, 3).curve;
  assert.ok(Math.abs(multiple(mayhem) - (17 / 14) ** 2) < 1e-9);
  assert.ok(progressPct(mayhem) > 0 && progressPct(mayhem) < 100);
  // réserves nulles (relevé réel) : incohérent → pas exploitable
  assert.equal(isConsistentCurve({ virtualSol: 0, virtualTokens: 467507660, realSol: 0, realTokens: 187607660, complete: false }), false);
});

/** Construit un TradeEvent au format 2026 complet. */
function tradeEvent2026(quoteMint: Buffer, o: { legacySol: bigint; quoteAmount: bigint; vQuote: bigint; rQuote: bigint }): Buffer {
  return Buffer.concat([
    EVENT.trade, Buffer.alloc(32, 7), u64(o.legacySol), u64(10_000_000_000_000n), Buffer.from([1]), Buffer.alloc(32, 9),
    i64(1_760_000_000n), u64(0n), u64(1_000_000_000_000_000n), u64(0n), u64(720_000_000_000_000n),
    Buffer.alloc(32, 1), u64(95n), u64(1_000n), Buffer.alloc(32, 2), u64(30n), u64(300n), // frais
    Buffer.from([1]), u64(0n), u64(0n), u64(0n), i64(0n), // volume
    str('buy_v2'), Buffer.from([1]), // ix_name, mayhem_mode
    u64(0n), u64(0n), u64(0n), u64(0n), // cashback, buyback
    Buffer.from(Uint32Array.of(2).buffer), Buffer.alloc(2 * 34, 5), // 2 actionnaires
    quoteMint, u64(o.quoteAmount), u64(o.vQuote), u64(o.rQuote),
    u64(0n), u64(0n), u64(0n), // holder_rewards…, creator_fee_unclaimed
  ]);
}

const WSOL = Buffer.from([6, 155, 136, 87, 254, 171, 129, 132, 251, 104, 127, 99, 70, 24, 192, 53, 218, 196, 57, 220, 26, 235, 59, 85, 152, 160, 240, 0, 0, 0, 0, 1]);

test('TradeEvent 2026 en SOL natif (clé nulle, cas majoritaire observé en direct)', () => {
  const data = tradeEvent2026(Buffer.alloc(32, 0), { legacySol: 400_000_000n, quoteAmount: 400_000_000n, vQuote: 30_400_000_000n, rQuote: 400_000_000n });
  const ev = decodeLogLine('Program data: ' + data.toString('base64'));
  assert.ok(ev?.type === 'trade');
  const me = toMarketEvent(ev, 0);
  assert.ok(me.kind === 'trade');
  assert.equal(me.quoteMint, NATIVE_SOL_QUOTE);
  assert.equal(me.sol, 0.4);
  assert.equal(me.curve.virtualSol, 30.4);
});

test('TradeEvent 2026 coté WSOL : montants et réserves lus dans les champs quote', () => {
  assert.equal(base58(WSOL), WSOL_MINT);
  const data = tradeEvent2026(WSOL, { legacySol: 0n, quoteAmount: 400_000_000n, vQuote: 14_400_000_000n, rQuote: 400_000_000n });
  const ev = decodeLogLine('Program data: ' + data.toString('base64'));
  assert.ok(ev?.type === 'trade' && ev.quote);
  assert.equal(ev.quote.ixName, 'buy_v2');
  assert.equal(ev.quote.mayhemMode, true);
  const me = toMarketEvent(ev, 0);
  assert.ok(me.kind === 'trade');
  assert.equal(me.sol, 0.4);
  assert.equal(me.curve.virtualSol, 14.4);
  assert.equal(me.quoteMint, WSOL_MINT);
  assert.equal(me.mayhemMode, true);
});

test('TradeEvent 2026 coté en USDC : quote repérée, champs SOL non utilisés', () => {
  const usdc = Buffer.alloc(32, 3);
  const ev = decodeLogLine('Program data: ' + tradeEvent2026(usdc, { legacySol: 0n, quoteAmount: 25_000_000n, vQuote: 1n, rQuote: 1n }).toString('base64'));
  assert.ok(ev?.type === 'trade');
  const me = toMarketEvent(ev, 0);
  assert.ok(me.kind === 'trade');
  assert.equal(me.quoteMint, base58(usdc));
  assert.equal(me.sol, 0);
});

test('décodage TradeEvent (champs supplémentaires en fin ignorés)', () => {
  const mint = Buffer.alloc(32, 7);
  const data = Buffer.concat([
    EVENT.trade, mint, u64(500_000_000n), u64(17_000_000_000_000n), Buffer.from([1]), Buffer.alloc(32, 9),
    i64(1_760_000_000n), u64(30_500_000_000n), u64(1_056_000_000_000_000n), u64(500_000_000n), u64(776_100_000_000_000n),
    Buffer.alloc(48),
  ]);
  const ev = decodeLogLine('Program data: ' + data.toString('base64'));
  assert.ok(ev?.type === 'trade');
  assert.equal(ev.mint, base58(mint));
  const me = toMarketEvent(ev, 1);
  assert.ok(me.kind === 'trade');
  assert.equal(me.sol, 0.5);
  assert.equal(me.tokens, 17_000_000);
  assert.equal(me.isBuy, true);
  assert.ok(Math.abs(me.curve.virtualSol - 30.5) < 1e-9);
});

test('décodage CreateEvent avec et sans champ creator', () => {
  const keys = [1, 2, 3].map((n) => Buffer.alloc(32, n));
  const base = Buffer.concat([EVENT.create, str('Chat'), str('CHAT'), str('https://x'), ...keys]);
  const old = decodeLogLine('Program data: ' + base.toString('base64'));
  assert.ok(old?.type === 'create');
  assert.equal(old.symbol, 'CHAT');
  assert.equal(old.creator, base58(Buffer.alloc(32, 3))); // creator = user
  const recent = decodeLogLine('Program data: ' + Buffer.concat([base, Buffer.alloc(32, 4)]).toString('base64'));
  assert.ok(recent?.type === 'create');
  assert.equal(recent.creator, base58(Buffer.alloc(32, 4)));
});

test('logs étrangers ou tronqués ignorés sans planter', () => {
  assert.equal(decodeLogLine('Program log: Instruction: Buy'), null);
  assert.equal(decodeLogLine('Program data: ' + Buffer.from('nimportequoi').toString('base64')), null);
  assert.equal(decodeLogLine('Program data: ' + EVENT.trade.toString('base64')), null);
});
