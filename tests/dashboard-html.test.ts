import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dashboardHtml, donut, fluxLine, heatmap, ranking, type SessionRow } from '../src/tools/dashboard-html';

const row = (id: string, day: string, h: number, pnlSol: number): SessionRow => ({ id, day, label: `${day} session ${String(h).padStart(2, '0')}h00`, pnlSol, trades: 10, wins: 6, rugs: 1 });

test('classement § 26 : éligibilité (60 séances, pire séance ≥ −max(0,60 ; 20 % du gain), 75 % de jours complets positifs)', () => {
  const rows: SessionRow[] = [];
  for (const day of ['2026-12-04', '2026-12-05', '2026-12-06']) for (let h = 0; h < 22; h++) rows.push(row('A', day, h, 0.1), row('B', day, h, h === 3 && day === '2026-12-05' ? -2 : 0.1));
  rows.push(row('A', '2026-12-03', 1, -9)); // avant la fenêtre : ignorée
  const [a, b] = ranking(rows, [['A', 'a'], ['B', 'b']], '2026-12-04');
  assert.equal(a!.sessions, 66);
  assert.equal(a!.eligible, true);
  assert.equal(a!.fullDays, 3);
  assert.ok(Math.abs(a!.worst - 0.1) < 1e-9);
  assert.equal(b!.eligible, false, 'pire séance −2 < −max(0,6 ; 20 % de 4,5)');
});

test('calendrier, courbe, anneau : SVG / HTML sans ligne vide (Obsidian couperait le bloc)', () => {
  const rows = [row('A', '2026-12-06', 0, 0.5), row('A', '2026-12-06', 1, -0.2)];
  const hm = heatmap(rows, 'A', ['2026-12-06']);
  assert.match(hm, /bs-hm-pos/);
  assert.match(hm, /bs-hm-neg/);
  assert.equal((hm.match(/bs-hm-c /g) ?? []).length, 24);
  const html = dashboardHtml({
    stamp: 'x', liveMode: 'ombre', walletSol: 1, portfolioToday: 0.5, sims: { ok: 99, n: 100 },
    flux: { ok: true, reconnects: '0', lagMs: '100', helius: '0' }, lastSession: '06/12 23h00', noBilan: { open: [], fixed: [] },
    followed: { id: 'A', name: 'A' }, todayFollowed: { pnl: 0.3, trades: 20, wins: 12, rugs: 2, sessions: 2 },
    candidates: ranking(rows, [['A', 'A']], '2026-12-04'), charts: [{ name: 'A', color: '#fff', total: 0.3, trades: 4, rugs: 1, hours: 2, values: [0.5, 0.3] }], calendar: hm, events: [{ when: 'Lun', what: 'verdicts' }],
  });
  assert.ok(!/\n\s*\n/.test(html), 'aucune ligne vide');
  assert.match(html, /<svg viewBox/);
  assert.match(donut([{ value: 0, color: '#000' }]), /<circle/);
});

test('après minuit, sans heure terminée : le tableau dit « hier » au lieu de « aujourd\'hui »', () => {
  const html = dashboardHtml({
    stamp: 's', liveMode: 'ombre', sims: { ok: 1, n: 1 },
    flux: { ok: true, reconnects: '0', lagMs: '100', helius: '0' }, lastSession: '07/12 00h01', noBilan: { open: [], fixed: [] },
    followed: { id: 'X', name: 'G4-E6' }, todayFollowed: { pnl: 15, trades: 900, wins: 500, rugs: 9, sessions: 24, when: 'hier (06/12)' },
    candidates: [], charts: [], calendar: '', events: [],
  });
  assert.match(html, /Trades de G4-E6 hier \(06\/12\)/);
  assert.doesNotMatch(html, /G4-E6 · aujourd'hui/);
});

test('connexion : une reconnexion sans donnée perdue est un avertissement, une vraie coupure un échec (07/12)', () => {
  const base = { ok: false, reconnects: '15', lagMs: '165', helius: '1', session: '07/12 21h00' };
  const warn = fluxLine({ ...base, cuts: 0, noFluxS: 0, backupS: 1998 });
  assert.equal(warn.ok, null);
  assert.match(warn.text, /aucune donnée perdue \(heure de 07\/12 21h00\) ; 15 reconnexion\(s\).*secours Helius branché 33 min/);
  assert.doesNotMatch(warn.text, /coupure/);
  const ko = fluxLine({ ...base, cuts: 2, noFluxS: 40 });
  assert.equal(ko.ok, false);
  assert.match(ko.text, /2 vraie\(s\) coupure\(s\), 40 s sans données/);
  assert.deepEqual(fluxLine({ ...base, ok: true, reconnects: '0', cuts: 0, noFluxS: 0 }), { ok: true, text: 'Connexion à la blockchain : OK' });
});
