import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Swap } from '../src/2-parser/pumpswap';
import { PN } from '../src/v4/pool-neuf';
import { ARMS, PNZ, ZArms, ZBrain, chooseArm, zTargets, type ZRecord } from '../src/v4/pn30z';

const H = Date.UTC(2026, 11, 10, 12, 0, 0);
const sw = (pool: string, t: number): Swap => ({ isBuy: true, pool, user: 'u', base: 1, quote: 1, poolBase: 1e15, poolQuote: 50e9, feeBps: 125, chainTs: t, slot: 0, receivedAt: t });

test('PN30z : objectif et stop proportionnels à la volatilité, bornés ; réglage FIXE = PN-30', () => {
  const ref = zTargets(PNZ.sigmaRef, '1x1');
  assert.ok(Math.abs(ref.tp - 1.3) < 1e-9 && Math.abs(ref.sl - 0.5) < 1e-9);
  const calm = zTargets(PNZ.sigmaRef / 2, '1x1');
  assert.ok(Math.abs(calm.tp - 1.15) < 1e-9 && Math.abs(calm.sl - 0.75) < 1e-9);
  const wild = zTargets(PNZ.sigmaRef * 100, '1x1');
  assert.equal(wild.tp, PNZ.tpMaxNet);
  assert.ok(Math.abs(wild.sl - (1 - PNZ.slMaxDepth)) < 1e-9);
  assert.deepEqual(zTargets(0.9, 'FIXE'), { tp: PN.takeProfitNet, sl: PN.stopLossNet });
  assert.equal(ARMS.length, 10);
});

test('PN30z : bras suivis sur le prix réel, vente 2 s après la décision ; un stop pendant un rug se vend au prix d’après', () => {
  let px = 1;
  const out: ZRecord[] = [];
  const z = new ZArms(() => px, (r) => out.push(r));
  const T = H + 5 * 60_000;
  z.start('P', 1, T, PNZ.sigmaRef, '1x1');
  px = 1.4; // au-dessus de +30 % net pour 1x1 (1,3 × 1,025 = 1,3325)
  z.observe(sw('P', T + 10_000));
  px = 1.38;
  z.observe(sw('P', T + 12_500)); // vente du 1x1 à 1,38
  px = 0.45; // sous le stop −50 % net (0,5125)
  z.observe(sw('P', T + 20_000));
  px = 0.02; // rug
  z.observe(sw('P', T + 22_500));
  z.observe(sw('autre', T + 31 * 60_000)); // durée max dépassée : tout est vendu
  assert.equal(out.length, 1);
  const r = out[0]!;
  assert.equal(r.exits['1x1'], 'objectif');
  assert.ok(Math.abs(r.arms['1x1']! - (1.38 / PN.costPad - 1) * 100) < 0.01);
  assert.equal(r.exits['FIXE'], 'objectif');
  assert.ok(Object.values(r.exits).includes('rug'), 'un bras large touche le stop et est vendu après le rug');
});

const recs = (n: number, days: string[], a: number, b: number): ZRecord[] =>
  Array.from({ length: n }, (_, i) => {
    const arms = Object.fromEntries(ARMS.map((k) => [k, 0]));
    arms['1x1'] = a + (i % 2 ? 3 : -3);
    arms['1.6x1'] = b + (i % 2 ? 3 : -3) + (i % 3) * 0.1;
    return { at: '', day: days[i % days.length]!, pool: `p${i}`, sigma: 0.2, chosen: '1x1', arms, exits: {} };
  });

test('PN30z : le cerveau ne change pas sans données suffisantes ni preuve nette, au plus une fois par jour', () => {
  const days = ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14'];
  assert.equal(chooseArm(recs(40, days, 1, 5), '1x1', '2026-12-14').changed, false, '< 60 entrées');
  assert.equal(chooseArm(recs(80, ['2026-12-11', '2026-12-12'], 1, 5), '1x1', '2026-12-14').changed, false, '< 3 jours');
  const ok = chooseArm(recs(80, days, 1, 5), '1x1', '2026-12-14');
  assert.equal(ok.changed, true);
  assert.equal(ok.arm, '1.6x1');
  assert.equal(chooseArm(recs(80, days, 1, 1.5), '1x1', '2026-12-14').changed, false, 'écart < 1 pt');
  assert.equal(chooseArm(recs(80, days, 1, 5), '1x1', '2026-12-14', '2026-12-14').changed, false, 'déjà changé aujourd’hui');
});

test('PN30z : le cerveau écrit son état et relit ses résultats à la séance suivante', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pnz-'));
  const b1 = new ZBrain(dir, '2026-12-14T10:00:00.000Z');
  assert.equal(b1.state.arm, '1x1');
  for (const r of recs(80, ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14'], 1, 5)) b1.record(r);
  const b2 = new ZBrain(dir, '2026-12-14T11:00:00.000Z');
  assert.equal(b2.state.arm, '1.6x1');
  assert.equal(b2.state.history.length, 1);
  const saved = JSON.parse(readFileSync(join(dir, 'pn30z-cerveau.json'), 'utf8'));
  assert.equal(saved.arm, '1.6x1');
  assert.equal(new ZBrain(dir, '2026-12-14T12:00:00.000Z').state.history.length, 1);
});
