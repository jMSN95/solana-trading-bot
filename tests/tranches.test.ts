import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { sessionSlot, tranches, type TradeRow } from '../src/tools/tranches';

const row = (day: string, h: number, pnl: number, account = 'PN-30-A'): TradeRow => ({ account, session: `${day} session ${String(h).padStart(2, '0')}h00`, pnlSol: pnl, solIn: 0.1 });

test('tranches : heure de Paris lue dans la séance, tranches de 4 h, comptes et dates filtrés', () => {
  assert.deepEqual(sessionSlot('2026-12-10 session 23h00'), { day: '2026-12-10', hour: 23 });
  const t = tranches([row('2026-12-11', 21, -0.05), row('2026-12-11', 5, 0.02), row('2026-12-10', 21, 1), row('2026-12-11', 21, 1, 'PN-30')], 'PN-30-A', '2026-12-11', '2026-12-12');
  assert.equal(t.by[5]!.n, 1);
  assert.ok(Math.abs(t.by[5]!.pct + 50) < 1e-9);
  assert.equal(t.by[1]!.n, 1);
  assert.equal(t.verdict, 'en cours');
});

test('tranches : verdict seulement après 28 jours et 150 trades dans 20h-24h ; couper si négative et reste positif', () => {
  const bad = [...Array.from({ length: 150 }, () => row('2026-12-12', 22, -0.01)), row('2026-12-12', 10, 0.05)];
  assert.equal(tranches(bad, 'PN-30-A', '2026-12-11', '2027-01-07').verdict, 'en cours', '27 jours');
  assert.equal(tranches(bad, 'PN-30-A', '2026-12-11', '2027-01-08').verdict, 'couper 20h-24h');
  assert.equal(tranches(bad.slice(1), 'PN-30-A', '2026-12-11', '2027-01-08').verdict, 'en cours', '149 trades');
  const restBad = [...bad.slice(0, 150), row('2026-12-12', 10, -0.05)];
  assert.equal(tranches(restBad, 'PN-30-A', '2026-12-11', '2027-01-08').verdict, 'garder 20h-24h');
});
