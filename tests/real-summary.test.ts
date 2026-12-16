import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { cumulative, duration, parisTime, refusalKind, summarize, walletMatches } from '../src/tools/real-summary';
import { realCards, realProblems } from '../src/tools/dashboard-html';

const R = (at: string, event: string, x: Record<string, unknown> = {}) => ({ at, mode: 'reel', event, ...x });

// Journal du 08/12 au soir (valeurs réelles) : 2 gains, 2 rugs, loyers rendus crédités (code du 08/12 soir)
const rows = [
  R('2026-12-08T19:00:05Z', 'demarrage', { soldeSol: 1.155818429 }),
  R('2026-12-08T19:26:01Z', 'achat', { pool: 'A', solIn: 0.05157884, sig: 'sA' }),
  R('2026-12-08T19:26:07Z', 'achat', { pool: 'B', solIn: 0.051650241 }),
  R('2026-12-08T19:28:31Z', 'vente-totale', { pool: 'A', reason: 'trailing après fenêtre', pnlSol: 0.000676006 }),
  R('2026-12-08T19:28:32Z', 'loyer-credite', { sol: 0.00146384 }),
  R('2026-12-08T19:28:36Z', 'vente-totale', { pool: 'B', reason: 'fenêtre de rug', pnlSol: 0.000122676 }),
  R('2026-12-08T19:28:37Z', 'loyer-credite', { sol: 0.00146384 }),
  R('2026-12-08T19:28:34Z', 'achat', { pool: 'C', solIn: 0.05157884 }),
  R('2026-12-08T19:31:05Z', 'vente-totale', { pool: 'C', reason: 'fenêtre de rug', pnlSol: -0.051643826 }),
  R('2026-12-08T19:31:10Z', 'achat-refuse', { raison: 'perte possible 0.4175 SOL (jour + positions…)' }),
  R('2026-12-08T19:31:11Z', 'achat-refuse', { raison: "arrêt d'urgence (logs/live/STOP)" }),
  R('2026-12-08T19:31:12Z', 'echec-achat', { pool: 'D' }),
  R('2026-12-08T19:31:13Z', 'achat', { pool: 'E', solIn: 0.05 }), // encore ouverte
  { at: '2026-12-08T19:31:14Z', mode: 'ombre', event: 'achat', pool: 'F', solIn: 1 }, // ombre : ignorée
];

test('summarize : trades réels appariés, rugs, net = ventes + loyers + frais, refus classés', () => {
  const s = summarize(rows);
  assert.equal(s.trades.length, 4, 'A, B, C et E (ouverte) ; l’ombre est ignorée');
  assert.equal(s.closed, 3);
  assert.equal(s.wins, 2);
  assert.equal(s.rugs, 1);
  assert.equal(s.losses, 0);
  assert.ok(Math.abs(s.net - (0.000676006 + 0.000122676 - 0.051643826 + 2 * 0.00146384)) < 1e-12);
  assert.equal(s.buyFailures, 1);
  assert.deepEqual(s.refusals, { 'plafond de perte du jour': 1, 'STOP manuel': 1 });
  assert.equal(s.trades.at(-1)!.pnlSol, undefined, 'la position E est encore ouverte');
});

test('walletMatches : comparé au dernier solde lu, en attente si un trade était ouvert à ce moment-là', () => {
  const s = summarize([
    R('2026-12-09T00:00:00Z', 'demarrage', { soldeSol: 1 }),
    R('2026-12-09T00:01:00Z', 'achat', { pool: 'A', solIn: 0.05 }),
    R('2026-12-09T00:03:00Z', 'vente-totale', { pool: 'A', pnlSol: 0.002 }),
    R('2026-12-09T01:00:00Z', 'demarrage', { soldeSol: 1.002 }),
    R('2026-12-09T01:01:00Z', 'achat', { pool: 'B', solIn: 0.05 }),
    R('2026-12-09T01:03:00Z', 'vente-totale', { pool: 'B', pnlSol: -0.05 }), // après le dernier solde : pas comparé
  ]);
  assert.deepEqual(walletMatches(s).ok, true);
  const open = summarize([R('2026-12-09T00:00:00Z', 'demarrage', { soldeSol: 1 }), R('2026-12-09T00:01:00Z', 'achat', { pool: 'A', solIn: 0.05 }), R('2026-12-09T01:00:00Z', 'demarrage', { soldeSol: 0.95 })]);
  assert.equal(walletMatches(open).ok, null);
  assert.equal(walletMatches(summarize([])).ok, null);
  const bad = summarize([R('a', 'demarrage', { soldeSol: 1 }), R('b', 'demarrage', { soldeSol: 0.9 })]);
  assert.equal(walletMatches(bad).ok, false, '0,1 SOL disparus sans trade : anomalie');
  const before = summarize([R('a', 'achat', { pool: 'Z', solIn: 0.05 }), R('b', 'vente-totale', { pool: 'Z', pnlSol: -0.05 }), R('c', 'demarrage', { soldeSol: 1 }), R('d', 'demarrage', { soldeSol: 1 })]);
  assert.equal(walletMatches(before).ok, true, 'un trade fini avant le premier solde lu ne compte pas');
});

test('refusalKind, parisTime, duration', () => {
  assert.equal(refusalKind('solde libre 0.01 SOL < achat'), 'solde insuffisant');
  assert.equal(refusalKind("3 erreurs d'exécution de suite"), 'pause après erreurs');
  assert.equal(parisTime('2026-12-08T19:26:01Z'), '08/12 20h26');
  assert.equal(parisTime(undefined), '—');
  assert.equal(duration('2026-12-08T19:26:01Z', '2026-12-08T19:28:31Z'), '2 min 30');
  assert.equal(duration('2026-12-08T19:26:01Z', '2026-12-08T19:26:40Z'), '39 s');
  assert.equal(duration('pas une date', '2026-12-08T19:26:40Z'), '—');
  assert.deepEqual(cumulative([
    { pool: 'A', openedAt: '1', closedAt: '2026-12-09T00:05:00Z', solIn: 0.05, pnlSol: -0.05, rug: true },
    { pool: 'B', openedAt: '2', closedAt: '2026-12-09T00:03:00Z', solIn: 0.05, pnlSol: 0.01, rug: false },
  ]), [0.01, -0.04], 'dans l’ordre des ventes');
});

test('realCards : chiffres du réel, tableau des trades, aucune ligne vide (Obsidian coupe le bloc HTML)', () => {
  const s = summarize(rows);
  const html = realCards({ period: 'test', test: s, today: s, target: 300, dailyCap: 0.4, openNow: 1, stake: 0.05 }).join('');
  assert.ok(html.includes('Résultat réel du test'));
  assert.ok(html.includes('3<small> / 300'));
  assert.ok(html.includes('rug (pool vidé)'));
  assert.ok(html.includes('https://solscan.io/tx/sA'));
  assert.ok(!/\n\s*\n/.test(html));
  assert.equal(realProblems({ period: 'test', test: s, today: s, target: 300, dailyCap: 0.4, openNow: 1, stake: 0.05 }), 0);
});

test('summarize : un échec rattrapé au 2e essai n\'est pas un échec définitif (journal réel du 09/12)', () => {
  const s = summarize([
    R('2026-12-09T13:15:49Z', 'achat', { pool: 'P', solIn: 0.05 }),
    R('2026-12-09T13:16:06.4Z', 'echec-vente', { pool: 'P', attempt: 1 }),
    R('2026-12-09T13:16:07.1Z', 'vente-totale', { pool: 'P', pnlSol: -0.0516 }),
    R('2026-12-09T13:16:39Z', 'fermeture-echec', { mint: 'M1', nouvelEssaiDansMs: 3000 }),
    R('2026-12-09T13:16:42Z', 'comptes-fermes', { n: 1 }), // ancien journal : sans mint
    R('2026-12-09T14:00:00Z', 'fermeture-echec', { mint: 'M2', nouvelEssaiDansMs: 3000 }),
    R('2026-12-09T14:00:03Z', 'comptes-fermes', { mint: 'M3', n: 1 }), // un autre token : M2 reste en échec
    R('2026-12-09T14:01:00Z', 'achat', { pool: 'Q', solIn: 0.05 }),
    R('2026-12-09T14:02:00Z', 'echec-vente', { pool: 'Q', attempt: 1 }),
    R('2026-12-09T14:02:01Z', 'echec-vente', { pool: 'Q', attempt: 2 }),
  ]);
  assert.equal(s.sellFailures, 1);
  assert.equal(s.sellRetried, 1);
  assert.equal(s.closeFailures, 1);
  assert.equal(s.closeRetried, 1);
});
