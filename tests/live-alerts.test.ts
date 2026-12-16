import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveAlertText, refusalAlert, sellReasonText, systemAlertText } from '../src/5-execution/live/alerts';

test('alertes du réel : achat, vente, échecs et pauses en 2-3 lignes à emojis ; le bruit n’a pas de message', () => {
  const achat = liveAlertText({ mode: 'reel', event: 'achat', pool: 'P1', mint: 'M1', solIn: 0.05157884, sig: 'S1', enCours: 2, max: 4, jour: -0.2579, plafond: 0.4 })!;
  assert.match(achat, /^🟢 <b>ACHAT 0,0516 SOL<\/b>\n🔢 trade 2\/4 · 📊 jour −0,26 · <a href="https:\/\/dexscreener\.com\/solana\/M1">📈<\/a> · <a href="https:\/\/solscan\.io\/tx\/S1">🧾<\/a>$/);
  assert.doesNotMatch(achat, /P1|undefined|max/);
  // limite affichée seulement quand elle approche (≥ 75 %)
  assert.match(liveAlertText({ mode: 'reel', event: 'achat', solIn: 0.05, jour: -0.36, plafond: 0.4 })!, /📊 jour −0,36 ⚠️ max −0,40/);
  const perte = liveAlertText({ mode: 'reel', event: 'vente-totale', pool: 'P1', reason: 'SL -5.2 %', solIn: 0.05, pnlSol: -0.0026, sig: 'S2', dureeMs: 64_000, jour: -0.31, plafond: 0.4 })!;
  assert.match(perte, /^❌ <b>−0,0026 SOL<\/b> \(−5,2 %\) · ⏱️ 1:04\n🛑 stop-loss\n📊 jour −0,31 ⚠️ max −0,40 · /);
  const gain = liveAlertText({ mode: 'reel', event: 'vente-totale', reason: 'trailing après fenêtre', solIn: 0.0516, pnlSol: 0.0007, dureeMs: 150_000 })!;
  assert.match(gain, /^✅ <b>\+0,0007 SOL<\/b> \(\+1,4 %\) · ⏱️ 2:30\n🔒 gain sécurisé$/);
  const rug = liveAlertText({ mode: 'reel', event: 'vente-totale', reason: 'fenêtre de rug', solIn: 0.05157884, pnlSol: -0.051643831 })!;
  assert.match(rug, /^💀 <b>−0,0516 SOL<\/b> \(−100,0 %\) · rug suspecté\n⏳ pas assez monté/);
  assert.ok(rug.split('\n').length <= 3);
  const bloque = liveAlertText({ mode: 'reel', event: 'vente-impossible', mint: 'M', reason: 'rug', echecsDeVente: 3, reessaiDansMs: 120_000 })!;
  assert.match(bloque, /^🔴 <b>VENTE BLOQUÉE · essai 3<\/b>\n🔁 nouvel essai auto dans 2:00\n👉 si ça dure > 30 min : regarde 📈/);
  const echec = liveAlertText({ mode: 'reel', event: 'echec-achat', raison: 'non confirmée avant expiration', erreursDeSuite: 1 })!;
  assert.match(echec, /^🟠 <b>ACHAT RATÉ · frais seuls ≈ 0,0001<\/b>\n🔁 échec 1\/3 avant pause$/);
  assert.doesNotMatch(echec, /👉/); // rien à faire : pas de consigne
  assert.match(liveAlertText({ mode: 'reel', event: 'achats-coupes', raison: '3 erreurs' })!, /^🔴 <b>PAUSE · erreurs de suite<\/b>\n⏰ reprise auto dans 30 min/);
  assert.match(liveAlertText({ mode: 'ombre', event: 'demarrage', soldeSol: 1.41, positionsReprises: 0, jito: true })!, /OMBRE — ❤️ en marche : solde 1,4100 SOL/);
  assert.match(liveAlertText({ mode: 'ombre', event: 'achat', solIn: 0.05 })!, /👻 test/);
  for (const event of ['simulation-achat', 'simulation-vente', 'comptes-fermes', 'confirmee-achat', 'achat-refuse', 'achat-annule']) assert.equal(liveAlertText({ mode: 'reel', event }), null, event);
});

test('raisons de vente : 1 emoji + 2-3 mots, sans jargon', () => {
  for (const r of ['SL -5.0 %', 'fenêtre de rug', 'trailing après fenêtre', 'trailing (plus haut +12.0 %)', 'TP +20.0 %', 'durée max', 'flux vendeur', 'stagnation', 'fin de séance']) {
    const t = sellReasonText(r);
    assert.doesNotMatch(t, /SL|TP|trailing|fenêtre|rug/i, r);
    assert.ok(t.split(' ').length <= 4, t);
  }
});

test('refus d’achat : un message court par type (STOP, perte max, erreurs, solde), rien pour les refus ordinaires', () => {
  const stop = refusalAlert({ mode: 'reel', raison: "arrêt d'urgence (logs/live/STOP)" })!;
  assert.equal(stop.key, 'stop');
  assert.match(stop.text, /^⏸️ <b>PAUSE · ✋ STOP manuel<\/b>\n💰 ventes seulement\n👉 pour reprendre : supprime logs\/live\/STOP$/);
  // deux montants différents = même type (plus de spam)
  assert.equal(refusalAlert({ raison: 'perte possible 0.4175 SOL (…) > plafond 0.4 SOL' })!.key, refusalAlert({ raison: 'perte possible 0.4242 SOL (…) > plafond 0.4 SOL' })!.key);
  assert.match(refusalAlert({ raison: 'perte du jour 0.4100 SOL ≥ plafond 0.4 SOL' })!.text, /reprise auto à 00h/);
  assert.match(refusalAlert({ raison: "3 erreurs d'exécution de suite" })!.text, /PAUSE · erreurs de suite/);
  assert.match(refusalAlert({ raison: 'solde libre 0.0300 SOL < achat 0.0546' })!.text, /SOLDE TROP BAS[\s\S]*👉 recharge/);
  for (const r of ['4 position(s) réelle(s) maximum', 'pool déjà en position réelle', 'pool non coté en SOL (quote X)', 'pool en mode mayhem', 'loyer caché 0.00200 SOL > 1 % de la mise'])
    assert.equal(refusalAlert({ raison: r }), null, r);
});

test('alertes du Mac et du flux : même format court, 👉 seulement s’il faut agir', () => {
  assert.match(systemAlertText({ kind: 'flux-coupe', secondes: 45 }, 'reel'), /^🔴 <b>PAS DE DONNÉES · 45 s<\/b>\n⏸️ pas d'achat\n👉 vérifie internet du Mac$/);
  assert.match(systemAlertText({ kind: 'alimentation', level: 'batterie', pct: 80, criticalPct: 20 }, 'reel'), /MAC SUR BATTERIE 80 %[\s\S]*👉 rebranche le chargeur/);
  assert.doesNotMatch(systemAlertText({ kind: 'flux-retabli', secondes: 30 }, 'reel'), /👉/);
});

test('alertes du réel : texte échappé (HTML Telegram), jamais de clé', () => {
  const t = liveAlertText({ mode: 'reel', event: 'erreur', pool: 'P', err: '<script>&' })!;
  assert.match(t, /&lt;script&gt;&amp;/);
  assert.doesNotMatch(liveAlertText({ mode: 'reel', event: 'demarrage', soldeSol: 1, wallet: 'WALLETXYZ', jito: true })!, /WALLETXYZ/);
});

test('message horaire : résultat du jour de la garde et arrêt des achats', () => {
  const m = liveAlertText({ mode: 'reel', event: 'demarrage', soldeSol: 0.4, positionsReprises: 0, jito: true, guard: { day: '2026-12-08', realizedSol: -0.0312, consecutiveErrors: 0, halted: 'perte du jour' } })!;
  assert.match(m, /RÉEL — ❤️ en marche/);
  assert.match(m, /résultat du 08\/12 −0,0312 SOL/);
  assert.match(m, /achats arrêtés : perte du jour/);
  assert.match(m, /prochain message à l'heure pleine/);
});

test('fin de séance : bilan de l\'heure lisible (plus de message vide)', () => {
  const t = liveAlertText({ mode: 'ombre', event: 'arret', raison: 'fin de séance', positionsRestantes: 0, stats: { buys: 0, sells: 0, failed: 0, simulated: 182 }, perteDuJour: 0, resume: { compte: 'G4-E6', trades: 87, gagnes: 52, pnlSol: 0.75 } })!;
  assert.match(t, /📊 bilan de l'heure/);
  assert.match(t, /G4-E6 \(fictif\) : 87 trade\(s\), 52 gagné\(s\), \+0,75 SOL/);
  assert.match(t, /91 achat\(s\)\/vente\(s\) simulés, 0 échec\(s\), 0 trade\(s\) restant\(s\)/);
  assert.doesNotMatch(t, /fin de séance : $/);
});
