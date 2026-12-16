import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchTrades, realTrips, report } from '../src/tools/reel-vs-fictif';

const rows = [
  { at: '2026-12-04T10:00:00Z', event: 'confirmee-achat', pool: 'P1', ms: 900, pourboireLamports: 10000 },
  { at: '2026-12-04T10:00:01Z', event: 'achat', pool: 'P1', solIn: 0.05 },
  { at: '2026-12-04T10:03:00Z', event: 'vente-totale', pool: 'P1', reason: 'TP', pnlSol: 0.004 },
  { at: '2026-12-04T10:05:00Z', event: 'achat', pool: 'P2', solIn: 0.05 },
  { at: '2026-12-04T10:06:00Z', event: 'vente-totale', pool: 'P2', reason: 'SL', pnlSol: -0.003 },
  { at: '2026-12-04T10:07:00Z', event: 'vente-totale', pool: 'P3', pnlSol: 1 }, // vente sans achat : ignorée
  { at: '2026-12-04T10:08:00Z', event: 'achat-refuse', pool: 'P4', raison: 'pool sans SOL (x)' },
];

test('réel contre fictif : allers-retours réels lus dans le journal', () => {
  const t = realTrips(rows);
  assert.equal(t.length, 2);
  assert.equal(t[0]!.pool, 'P1');
  assert.ok(Math.abs(t[0]!.pnlPct - 8) < 1e-9);
  assert.equal(t[0]!.buyMs, 900);
  assert.ok(Math.abs(t[1]!.pnlPct + 6) < 1e-9);
});

test('réel contre fictif : le loyer rendu par la fermeture du compte du token revient au trade (cas du 08/12)', () => {
  const t = realTrips([
    { at: '2026-12-08T19:26:01Z', event: 'achat', pool: '4yww', solIn: 0.05157884 },
    { at: '2026-12-08T19:28:31Z', event: 'vente-totale', pool: '4yww', pnlSol: 0.000676006 },
    { at: '2026-12-08T19:28:32Z', event: 'comptes-fermes', n: 1, loyerRecupereSol: 0.00151384 },
    { at: '2026-12-08T19:29:00Z', event: 'achat', pool: 'X', solIn: 0.0516 },
    { at: '2026-12-08T19:30:00Z', event: 'vente-totale', pool: 'X', pnlSol: -0.01 },
    { at: '2026-12-08T19:31:00Z', event: 'comptes-fermes', n: 3, loyerRecupereSol: 0.0045 }, // fermeture groupée : ignorée
  ]);
  assert.ok(Math.abs(t[0]!.pnlSol - 0.002189846) < 1e-9);
  assert.ok(Math.abs(t[0]!.pnlPct - 4.38) < 0.01); // et non +1,31 %
  assert.equal(t[1]!.pnlSol, -0.01);
});

test('réel contre fictif : appariement même pool, sortie la plus proche, 2 min au plus, une seule fois', () => {
  const t = realTrips(rows);
  const fict = [
    { pool: 'P1', at: Date.parse('2026-12-04T10:02:50Z'), pnlPct: 10 },
    { pool: 'P1', at: Date.parse('2026-12-04T10:02:00Z'), pnlPct: 99 },
    { pool: 'P2', at: Date.parse('2026-12-04T10:20:00Z'), pnlPct: -5 }, // trop loin
  ];
  const p = matchTrades(t, fict);
  assert.equal(p[0]!.fict?.pnlPct, 10);
  assert.ok(Math.abs(p[0]!.gapPt! + 2) < 1e-9);
  assert.equal(p[1]!.fict, undefined);
  const md = report('2026-12-04', 'PORTEFEUILLE', p, rows);
  assert.match(md, /appariés au fictif : 1/);
  assert.match(md, /moyenne -2\.00 pt/);
  assert.match(md, /⛔/);
  assert.match(md, /pool sans SOL ×1/);
});

test('réel contre fictif : journal sans trade réel', () => {
  assert.match(report('2026-12-03', 'PORTEFEUILLE', [], []), /rien à comparer/);
});
