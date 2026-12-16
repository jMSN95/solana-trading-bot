import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Swap } from '../src/2-parser/pumpswap';
import { PoolBook } from '../src/3-strategy/pumpswap-momentum';
import { type Pos, SessionAccount } from '../src/bot-e/trader';
import type { ExitParams, SessionParams } from '../src/bot-e/params';

const EXIT: ExitParams = { name: 't', stopLossPct: 100, partialPct: 0, partialFraction: 0, takeProfitPct: 0, trailArmPct: 0, trailPct: 0, maxHoldMs: Number.POSITIVE_INFINITY };
const S: SessionParams = { startSol: 10, targetPct: Number.POSITIVE_INFINITY, stopPct: 20, maxOpen: 8, riskPerTradePct: 100, maxPositionPct: 1, lossStreak: Number.POSITIVE_INFINITY, pauseMs: 0, poolCooldownMs: 60 * 60_000, maxEntrySlippagePct: 10, maxExitSlippagePct: 30 };
let slot = 1_000_000;
/** Swap d'achat minuscule (le prix bouge à peine) sur un pool de `q` SOL ; `slot` avance de 5 (2 s en temps chaîne). */
const sw = (pool: string, q = 50, tokens = 1e15): Swap => {
  slot += 5;
  return { isBuy: true, pool, user: 'u', base: 1000, quote: 1, poolBase: tokens, poolQuote: q * 1e9, feeBps: 125, chainTs: Date.UTC(2026, 11, 11) + slot, slot, receivedAt: 0 };
};
const feed = (b: PoolBook, a: SessionAccount, s: Swap) => (b.apply(s), a.onSwap(s));

test('positions gardées en fin de séance, reprises par la séance suivante et vendues par sa politique', () => {
  const b1 = new PoolBook();
  const a1 = new SessionAccount('PN-30-A', b1, EXIT, S, 1);
  a1.exitPolicy = () => null; // rien ne se vend pendant la 1re séance
  for (let i = 0; i < 3; i++) feed(b1, a1, sw('P'));
  assert.equal(a1.enter('P', b1.now), true);
  for (let i = 0; i < 3; i++) feed(b1, a1, sw('P'));
  assert.equal(a1.open.size, 1, 'achat exécuté');
  const solIn = a1.open.get('P')!.solIn;
  a1.closeAll(() => true);
  assert.equal(a1.trades.length, 0, 'rien de vendu en fin de séance');
  const carried = a1.carryOut();
  assert.equal(carried.length, 1);
  const st = b1.snapshot('P')!;
  assert.equal(st.feeBps, 125);
  // séance suivante : nouveau carnet, nouveau compte, reprise depuis le fichier (copie JSON)
  const json = JSON.parse(JSON.stringify({ carried, st })) as { carried: Pos[]; st: typeof st };
  const b2 = new PoolBook();
  b2.seed('P', json.st);
  const a2 = new SessionAccount('PN-30-A', b2, EXIT, S, 2);
  a2.carryIn(json.carried);
  assert.equal(a2.open.size, 1);
  assert.ok(Math.abs(a2.balance - (10 - solIn)) < 1e-12, 'SOL engagé sorti du solde');
  assert.equal(a2.holds('P'), true, 'le miroir réel voit la position reprise');
  assert.equal(a2.enter('P', b2.now), false, 'pas de 2e achat sur un pool repris');
  a2.exitPolicy = (p, _n, px) => (px > p.entryPx * 1.2 ? { fraction: 1, reason: 'TP' } : null);
  for (let i = 0; i < 4; i++) feed(b2, a2, sw('P', 70)); // le prix monte (+40 %)
  assert.equal(a2.trades.length, 1);
  assert.equal(a2.trades[0]!.reasons.at(-1), 'TP');
  assert.ok(a2.trades[0]!.pnlSol > 0);
});

test('sans `keep`, fin de séance inchangée : tout est vendu', () => {
  const b = new PoolBook();
  const a = new SessionAccount('X', b, EXIT, S, 3);
  a.exitPolicy = () => null;
  for (let i = 0; i < 3; i++) feed(b, a, sw('Q'));
  a.enter('Q', b.now);
  for (let i = 0; i < 3; i++) feed(b, a, sw('Q'));
  a.closeAll();
  assert.equal(a.trades.length, 1);
  assert.equal(a.trades[0]!.reasons.at(-1), 'fin de session');
  assert.equal(a.carryOut().length, 0);
});
