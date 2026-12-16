import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buyImpactPct, buyShare, priceAt, QUALITY_FILTERS, type Tick, TickWindow, topBuyerShare, uniqueBuyers } from '../src/3-strategy/pumpswap-filters';
import { costs, variants } from '../src/pumpswap-lab';

const tick = (tc: number, isBuy: boolean, sol: number, user: string, px = 1, quoteSol = 100): Tick => ({ tc, isBuy, sol, user, px, quoteSol });

test('filtres PumpSwap : mesures de base sur une fenêtre', () => {
  const w = [tick(0, true, 3, 'a'), tick(1000, true, 1, 'b'), tick(2000, false, 1, 'c'), tick(3000, true, 1, 'a')];
  assert.equal(uniqueBuyers(w), 2);
  assert.equal(buyShare(w), 5 / 6);
  assert.equal(topBuyerShare(w), 4 / 5);
  assert.equal(buyImpactPct(25, 0.25), 1);
});

test('fenêtre glissante : rien après l’instant de décision, rien de plus vieux que 60 s', () => {
  const tw = new TickWindow(60_000);
  for (const t of [0, 30_000, 70_000, 90_000]) tw.add('P', tick(t, true, 1, `u${t}`));
  const at80 = tw.get('P', 80_000);
  assert.deepEqual(at80.map((t) => t.tc), [30_000, 70_000], 'le swap de 90 s (futur) est exclu');
  assert.equal(priceAt([tick(0, true, 1, 'a', 1), tick(5000, true, 1, 'a', 2)], 4000), 1);
});

test('F6 refuse un prix en baisse, F7 refuse un petit pool, F5 refuse une grosse vente récente', () => {
  const f = Object.fromEntries(QUALITY_FILTERS.map((q) => [q.id, q.pass]));
  const now = 20_000;
  // réserves base 1e12, quote 100 SOL ⇒ prix 0,1 ; prix passés plus hauts ⇒ baisse
  const w = [tick(5_000, true, 1, 'a', 0.2), tick(12_000, true, 1, 'b', 0.15)];
  assert.equal(f.F6?.({ now, w, base: 1e12, quote: 100e9, positionSol: 0.25 }), false);
  assert.equal(f.F7?.({ now, w, base: 1e12, quote: 20e9, positionSol: 0.25 }), false);
  assert.equal(f.F7?.({ now, w, base: 1e12, quote: 100e9, positionSol: 0.25 }), true);
  assert.equal(f.F5?.({ now, w: [tick(17_000, false, 1, 'z')], base: 1e12, quote: 100e9, positionSol: 0.25 }), false);
});

test('coûts : PnL avant frais = PnL net + frais d’achat + frais de vente + réseau', () => {
  const t = { strategy: 'x', pool: 'P', entryTc: 0, exitTc: 1, solIn: 0.25205, solOut: 0.26, pnlSol: 0.26 - 0.25205, pnlPct: 0, reason: '', entrySlippagePct: 0, delayMs: 0 };
  const c = costs(t, 30, 0.25, 0.00005, 0.002);
  assert.ok(Math.abs(c.feeBuySol - 0.00075) < 1e-12);
  assert.ok(c.feeSellSol > 0.00077 && c.feeSellSol < 0.00078);
  assert.ok(c.grossPct > (t.pnlSol / t.solIn) * 100);
});

test('variantes : A, 4 seuils d’acheteurs, 7 filtres, 2 sorties, 2 strictes ; la Règle A reste intacte', () => {
  const v = variants();
  assert.equal(v.length, 17);
  const a = v.find((x) => x.id === 'A');
  assert.equal(a?.minBuyers, 0);
  assert.equal(a?.rule.stopLossPct, 5);
  assert.equal(a?.rule.takeProfitPct, 10);
});

test('Règle C (banc) : âge du pool sur la même horloge que la décision', async () => {
  const { ruleCPass } = await import('../src/3-strategy/pumpswap-filters');
  const now = 473_772_185 * 400; // slot réaliste × 400 ms
  const w = ['a', 'b', 'c', 'd', 'e'].map((u, i) => tick(now - 10_000 + i * 1000, true, 1, u));
  const ctx = { now, w, base: 1e12, quote: 200e9, positionSol: 0.25, netSol: 5 };
  assert.equal(ruleCPass({ ...ctx, poolAgeMs: 16 * 60_000 }), true);
  assert.equal(ruleCPass({ ...ctx, poolAgeMs: 14 * 60_000 }), false, 'pool trop jeune');
  assert.equal(ruleCPass({ ...ctx, poolAgeMs: 16 * 60_000, netSol: 1 }), false, 'achats nets < 1 % de la réserve');
  assert.equal(ruleCPass({ ...ctx, poolAgeMs: 16 * 60_000, w: w.slice(0, 4) }), false, '< 5 acheteurs');
});
