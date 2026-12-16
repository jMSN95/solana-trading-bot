import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRiskConfig, type RiskConfig } from '../config/risk';
import { freshCurve, price } from '../src/2-parser/curve';
import { MarketState, microBuyCluster, nervosity } from '../src/2-parser/state';
import { RiskManager } from '../src/4-decision/risk-manager';
import { pairedBootstrap } from '../src/6-monitoring/stats';
import type { Curve, SimulatedPosition, TokenView } from '../src/types';

const cfg = (o: Partial<RiskConfig> = {}): RiskConfig => ({ ...loadRiskConfig(), ...o });

test('nervosité = moyenne des variations relatives entre trades', () => {
  assert.equal(nervosity([1]), null);
  assert.ok(Math.abs((nervosity([1, 1.1, 0.99]) ?? 0) - (0.1 + 0.1) / 2) < 1e-12);
});

test('microBuyCluster : wallets distincts aux montants quasi identiques', () => {
  const buys = [0.5, 0.505, 0.498, 0.51, 2, 0.1].map((sol, i) => ({ trader: `W${i}`, sol }));
  assert.equal(microBuyCluster(buys), 4);
  assert.equal(microBuyCluster([{ trader: 'A', sol: 0.5 }, { trader: 'A', sol: 0.5 }]), 1); // même wallet = 1
});

test('MarketState : signaux de bundle à partir des slots', () => {
  const m = new MarketState();
  const c0 = freshCurve();
  const curve = (dSol: number): Curve => ({ ...c0, virtualSol: c0.virtualSol + dSol, realSol: dSol, virtualTokens: (c0.virtualSol * c0.virtualTokens) / (c0.virtualSol + dSol) });
  m.apply({ kind: 'create', ts: 0, mint: 'M', creator: 'DEV', name: 'T', symbol: 'T', slot: 100 });
  m.apply({ kind: 'trade', ts: 0, mint: 'M', trader: 'DEV', isBuy: true, sol: 1, tokens: 1, curve: curve(1), slot: 100 });
  m.apply({ kind: 'trade', ts: 300, mint: 'M', trader: 'B1', isBuy: true, sol: 2, tokens: 1, curve: curve(3), slot: 100 }); // bundle
  m.apply({ kind: 'trade', ts: 700, mint: 'M', trader: 'B2', isBuy: true, sol: 1, tokens: 1, curve: curve(4), slot: 101 }); // bundle
  for (let i = 0; i < 4; i++) m.apply({ kind: 'trade', ts: 5000 + i * 1000, mint: 'M', trader: `R${i}`, isBuy: true, sol: 0.25, tokens: 1, curve: curve(4.25 + i * 0.25), slot: 120 + i });
  const v = m.view('M', 9000);
  assert.ok(v);
  assert.ok(Math.abs((v.sameSlotBuyShare ?? 0) - 3 / 4) < 1e-9, `same slot ${v.sameSlotBuyShare}`); // 3 SOL sur 4 hors créateur
  assert.ok(Math.abs((v.earlyTop3Share ?? 0) - 3.25 / 4) < 1e-9);
  assert.equal(v.microBuyCluster, 4);
  assert.equal(v.tradesCount, 7);
  assert.equal(v.tradesInWindow, 7);
  assert.ok((v.nervosity30s ?? 0) > 0);
});

const token = (o: Partial<TokenView> = {}): TokenView => {
  const curve = freshCurve();
  return {
    mint: 'M', symbol: 'T', creator: 'C', seenCreation: true, ageSec: 20, price: price(curve), multiple: 1, progressPct: 0, curve, buys: 10, sells: 2,
    uniqueBuyers: 10, solPerBuyer: 0.5, netSol: 5, volumeSol: 6, creatorSold: false, migrated: false, solQuoted: true, mayhemMode: false,
    tradesCount: 12, tradesInWindow: 12, nervosity30s: 0.04, avgTradeSol: 0.5, sameSlotBuyShare: 0, earlyTop3Share: 0.3, microBuyCluster: 1, ...o,
  };
};
const req = (t: TokenView) => ({ token: t, balanceSol: 10, openPositions: 0, alreadyTraded: false, inFlight: false, now: 0 });

test('anti-bundle et nervosité minimale à l’entrée', () => {
  const r = new RiskManager(cfg({ maxSameSlotBuyShare: 0.3, maxEarlyTop3Share: 0.6, maxMicroBuyCluster: 4, exitMode: 'adaptive' }));
  assert.equal(r.approve(req(token())).ok, true);
  assert.equal(r.approve(req(token({ sameSlotBuyShare: 0.5 }))).ok, false);
  assert.equal(r.approve(req(token({ earlyTop3Share: 0.8 }))).ok, false);
  assert.equal(r.approve(req(token({ microBuyCluster: 4 }))).ok, false);
  assert.equal(r.approve(req(token({ tradesInWindow: 3 }))).ok, false); // < 5 trades : pas d'achat
  const fb = new RiskManager(cfg({ exitMode: 'adaptive', nervosityFallback: true }));
  assert.equal(fb.approve(req(token({ tradesInWindow: 3 }))).ok, true);
  assert.equal(fb.entryNervosity(token({ tradesInWindow: 3 })), 0.12); // repli prudent
  assert.equal(new RiskManager(cfg()).approve(req(token({ tradesInWindow: 0 }))).ok, true); // mode fixe : inchangé
});

const pos = (o: Partial<SimulatedPosition> = {}): SimulatedPosition => ({
  mint: 'M', symbol: 'T', creator: 'C', openedAt: 0, entryPrice: 1, tokens: 1, costSol: 1, peakPrice: 1, lastPrice: 1, reason: '', ...o,
});

test('sortie adaptative : SL = clamp(k × N), objectif = m × SL', () => {
  const r = new RiskManager(cfg({ exitMode: 'adaptive', slK: 2.5, tpM: 2, maxHoldSec: 120 }));
  assert.deepEqual(r.entryExits(0.04), { slPct: 10, tpPct: 20 });
  assert.equal(r.entryExits(0.01).slPct, 8); // plancher
  assert.equal(r.entryExits(0.5).slPct, 60); // plafond
  const p = pos({ ...r.entryExits(0.04), nEntry: 0.04 });
  assert.equal(r.exitReason(p, token({ price: 0.89 }), 1000), 'stop adaptatif');
  assert.equal(r.exitReason(p, token({ price: 1.21 }), 1000), 'objectif adaptatif');
  assert.equal(r.exitReason(p, token({ price: 1.05 }), 1000), null);
  assert.equal(r.exitReason(p, token({ price: 1.05 }), 121_000), 'durée max');
});

test('sortie hybride : TP1 partiel, breakeven, trailing adaptatif', () => {
  const r = new RiskManager(cfg({ exitMode: 'hybrid', slK: 2.5, maxHoldSec: 180 }));
  const ex = r.entryExits(0.04); // SL 10 %, TP1 = max(15 %, 25 %) = 25 %
  assert.deepEqual(ex, { slPct: 10, tpPct: 25 });
  const p = pos({ ...ex, nEntry: 0.04 });
  assert.equal(r.exitReason(p, token({ price: 1.26 }), 1000), RiskManager.TP1);
  const after = { ...p, tp1Done: true, peakPrice: 1.6 };
  // trailing = clamp(1,5 × 4 %, 10 %, 25 %) = 10 % sous 1,6 = 1,44
  assert.equal(r.exitReason(after, token({ price: 1.5, nervosity30s: 0.04 }), 1000), null);
  assert.equal(r.exitReason(after, token({ price: 1.43, nervosity30s: 0.04 }), 1000), 'trailing adaptatif');
  assert.equal(r.exitReason(after, token({ price: 1.01 }), 1000), 'stop breakeven');
});

test('pairedBootstrap : écart net par heure', () => {
  assert.ok(pairedBootstrap([1, 2, 1, 3, 2], 2000) > 0.99);
  assert.ok(pairedBootstrap([-1, -2, -1], 2000) < 0.01);
});
