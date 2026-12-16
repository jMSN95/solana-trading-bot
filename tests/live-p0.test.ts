// Audit du 08/12, priorité P0 : STOP pendant un achat, fermeture de séance pendant un achat en vol, achats en vol
// retrouvés après un arrêt brutal. Fonctions pures + scénarios sur un LiveTrader dont le réseau est remplacé (aucun envoi).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import type { LiveConfig } from '../src/5-execution/live/config';
import { inflightOutcome, lastChanceBuy, stopBlocksBuys, type RealPosition } from '../src/5-execution/live/guard';
import { LiveTrader } from '../src/5-execution/live/live-trader';

const cfg = (dir: string, mode: LiveConfig['mode'] = 'reel'): LiveConfig => ({
  mode,
  account: 'TEST',
  rpcUrl: 'https://rpc.exemple',
  keypairFile: '/x/k.json',
  solPerTrade: 0.05,
  maxOpen: 4,
  maxDailyLossSol: 0.4,
  dailyStopSol: 0,
  reserveSol: 0.05,
  buySlippagePct: 3,
  sellSlippagePct: 5,
  emergencySlippagePct: 30,
  computeUnitLimit: 250_000,
  priorityMicroLamports: 200_000,
  jito: false,
  jitoUrl: 'https://jito',
  jitoTipPercentile: 50,
  jitoTipMinLamports: 10_000,
  jitoTipMaxBuyLamports: 50_000,
  jitoTipMaxSellLamports: 300_000,
  maxConsecutiveErrors: 3,
  errorCooldownMs: 30 * 60_000,
  stopFile: join(dir, 'STOP'),
  dir,
});

const pos = (pool: string): RealPosition => ({ pool, baseMint: 'm', tokens: 1000n, solIn: 0.0525, solOut: 0, openedAt: 0, sig: 's' });
const events = (dir: string): Array<Record<string, unknown>> => {
  const f = readdirSync(dir).filter((n: string) => n.startsWith('journal-'));
  return f.flatMap((n: string) => readFileSync(join(dir, n), 'utf8').trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l)));
};

/** LiveTrader au réseau remplacé : blockhash factice, wallet aléatoire, aucune clé (un envoi réel est impossible). */
function fakeTrader(mode: LiveConfig['mode'] = 'reel') {
  const dir = mkdtempSync(join(tmpdir(), 'live-p0-'));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- accès aux membres privés pour remplacer le réseau
  const t = new LiveTrader(cfg(dir, mode)) as any;
  t.conn = { getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1 }) };
  t.wallet = Keypair.generate().publicKey;
  return { t, dir };
}

test('lastChanceBuy : fin de séance, STOP, batterie bloquent ; sinon permis', () => {
  assert.equal(lastChanceBuy({ closing: false, stopFile: false, power: 'secteur' }), null);
  assert.match(lastChanceBuy({ closing: true, stopFile: false, power: 'secteur' }) ?? '', /fin de séance/);
  assert.match(lastChanceBuy({ closing: false, stopFile: true, power: 'secteur' }) ?? '', /STOP/);
  assert.match(lastChanceBuy({ closing: false, stopFile: false, power: 'batterie' }) ?? '', /batterie/);
});

test('inflightOutcome : confirmé → reconstituer, échoué → frais, introuvable → attendre 2 min puis abandonner', () => {
  assert.equal(inflightOutcome({ found: true, err: false }, 5_000), 'reconstituer');
  assert.equal(inflightOutcome({ found: true, err: true }, 5_000), 'frais-seuls');
  assert.equal(inflightOutcome(null, 30_000), 'attendre');
  assert.equal(inflightOutcome(null, 130_000), 'abandonner');
});

test("STOP apparu pendant la préparation d'un achat : annulé AVANT la signature", async () => {
  const { t, dir } = fakeTrader();
  writeFileSync(join(dir, 'STOP'), '');
  const r = await t.execute('achat', 'POOL', 'MINT', [], { solEn: 'base' });
  assert.equal(r, null);
  assert.ok(events(dir).some((e) => e.event === 'achat-annule' && /STOP/.test(String(e.raison))));
  // rien n'a été enregistré comme envoyé
  assert.equal(t.inflight.size, 0);
});

test("STOP n'empêche jamais une vente : elle passe le contrôle (et échoue ici seulement faute de clé)", async () => {
  const { t, dir } = fakeTrader();
  writeFileSync(join(dir, 'STOP'), 'VENDRE');
  await assert.rejects(t.execute('vente', 'POOL', 'MINT', []), /sans clé/);
});

test("fin de séance commencée pendant la préparation d'un achat : annulé avant la signature", async () => {
  const { t, dir } = fakeTrader();
  t.closing = true;
  assert.equal(await t.execute('achat', 'POOL', 'MINT', []), null);
  assert.ok(events(dir).some((e) => e.event === 'achat-annule' && /fin de séance/.test(String(e.raison))));
});

test("fin de séance : un achat déjà envoyé et confirmé pendant la fermeture est vendu lui aussi", async () => {
  const { t } = fakeTrader();
  const sold: string[] = [];
  t.positions.set('A', pos('A'));
  t.sell = async (pool: string) => {
    sold.push(pool);
    t.positions.delete(pool);
  };
  // achat en vol sur B : confirmé 50 ms après le début de la fermeture
  t.enqueue('B', async () => {
    await new Promise((r) => setTimeout(r, 50));
    t.positions.set('B', pos('B'));
  });
  await t.closeAll('test', 2000);
  assert.deepEqual(sold.sort(), ['A', 'B']);
  assert.equal(t.positions.size, 0);
});

test("fin de séance : un achat en file d'attente derrière une autre opération n'est jamais envoyé", async () => {
  const { t, dir } = fakeTrader();
  t.power = 'secteur';
  // l'achat (via buy) passe après la fermeture : il doit être refusé au premier contrôle
  t.closing = true;
  await t.buy('C');
  assert.ok(events(dir).some((e) => e.event === 'achat-refuse' && /fin de séance/.test(String(e.raison))));
});

test("achat en vol : enregistré dans etat.json avant l'envoi, effacé ensuite", async () => {
  const { t, dir } = fakeTrader();
  t.inflight.set('P', { pool: 'P', sig: 'SIG', mint: 'M', solSide: 'base', at: Date.now() });
  t.save();
  const saved = JSON.parse(readFileSync(join(dir, 'etat.json'), 'utf8'));
  assert.equal(saved.inflight[0].sig, 'SIG');
  t.inflight.delete('P');
  t.save();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'etat.json'), 'utf8')).inflight, []);
  assert.ok(existsSync(join(dir, 'etat.json')));
});

test('achat en vol retrouvé au démarrage : confirmé → position reconstituée depuis la chaîne', async () => {
  const { t, dir } = fakeTrader();
  t.conn = { getSignatureStatuses: async () => ({ value: [{ err: null, confirmationStatus: 'confirmed' }] }) };
  t.readFill = async (sig: string) => ({ sig, solDelta: -0.0525, tokenDelta: 777n, feeLamports: 60_000 });
  await t.recoverInflight({ pool: 'P', sig: 'SIG', mint: 'M', solSide: 'base', at: Date.now() - 10_000 });
  assert.equal(t.positions.get('P')?.tokens, 777n);
  assert.equal(t.positions.get('P')?.solIn, 0.0525);
  assert.ok(events(dir).some((e) => e.event === 'achat-retrouve'));
});

test('achat en vol échoué sur chaîne : seuls ses frais comptent dans la perte du jour', async () => {
  const { t } = fakeTrader();
  t.conn = { getSignatureStatuses: async () => ({ value: [{ err: { InstructionError: [2, { Custom: 6004 }] } }] }) };
  t.readFill = async (sig: string) => ({ sig, solDelta: -0.000055, tokenDelta: 0n, feeLamports: 55_000 });
  await t.recoverInflight({ pool: 'P', sig: 'SIG', mint: 'M', solSide: 'base', at: Date.now() - 10_000 });
  assert.equal(t.positions.size, 0);
  assert.ok(Math.abs(t.guard.realizedSol + 0.000055) < 1e-12);
});

test("loyer rendu après la vente d'un trade : net (loyer − frais de fermeture) crédité au PnL du jour", async () => {
  const { t } = fakeTrader();
  t.guard.realizedSol = -0.0525;
  t.readFill = async (sig: string) => ({ sig, solDelta: 0.00204 - 0.000015, tokenDelta: 0n, feeLamports: 15_000 });
  await t.creditChainDelta('SIG', 'M', 'loyer-credite');
  assert.ok(Math.abs(t.guard.realizedSol - (-0.0525 + 0.002025)) < 1e-12);
});

test('fermeture des comptes après une vente : « Blockhash not found » → une 2e tentative, une seule (cas du 09/12)', async () => {
  const { t, dir } = fakeTrader();
  let calls = 0;
  t.conn.getParsedTokenAccountsByOwner = async () => {
    calls++;
    throw new Error('Simulation failed. Blockhash not found');
  };
  const t0 = Date.now();
  await t.closeEmptyAccounts(Keypair.generate().publicKey.toBase58());
  assert.equal(calls, 2);
  assert.ok(Date.now() - t0 >= 2_900);
  const ev = events(dir).filter((e) => e.event === 'fermeture-echec');
  assert.equal(ev.length, 2);
  assert.equal(ev[0]?.nouvelEssaiDansMs, 3_000);
  assert.equal(ev[1]?.nouvelEssaiDansMs, undefined);
  // balayage du démarrage (sans mint) : pas de nouvel essai, le suivant le refera
  calls = 0;
  await t.closeEmptyAccounts();
  assert.equal(calls, 1);
});

test('10/12 : le fichier STOP bloque les achats réels, pas les achats simulés de l’ombre', () => {
  assert.equal(stopBlocksBuys('reel', true), true);
  assert.equal(stopBlocksBuys('ombre', true), false);
  assert.equal(stopBlocksBuys('reel', false), false);
  assert.equal(stopBlocksBuys('off', true), false);
});

test('ombre : tokens lus dans le compte simulé (octets 64-71), comptes absents ignorés', async () => {
  const { simulatedTokenAmount } = await import('../src/5-execution/live/live-trader');
  const buf = Buffer.alloc(165);
  buf.writeBigUInt64LE(123456789n, 64);
  assert.equal(simulatedTokenAmount([null, { data: [buf.toString('base64'), 'base64'] }]), 123456789n);
  assert.equal(simulatedTokenAmount([null, null]), undefined);
  assert.equal(simulatedTokenAmount(undefined), undefined);
  assert.equal(simulatedTokenAmount([{ data: [Buffer.alloc(10).toString('base64'), 'base64'] }]), undefined);
});

test('alerte disque : orange sous 20 Go, rouge sous 8 Go', async () => {
  const { systemAlertText } = await import('../src/5-execution/live/alerts');
  assert.match(systemAlertText({ kind: 'disque', libreGo: 15 }, 'ombre'), /🟠.*15 Go/);
  assert.match(systemAlertText({ kind: 'disque', libreGo: 5 }, 'ombre'), /🔴.*5 Go/);
});

test('ombre : bilan du jour relu dans le journal, alerte de vente lisible', async () => {
  const { shadowDayFromJournal } = await import('../src/5-execution/live/live-trader');
  const { liveAlertText, sellReasonText } = await import('../src/5-execution/live/alerts');
  const dir = mkdtempSync('/tmp/ombre-');
  const f = `${dir}/journal.jsonl`;
  writeFileSync(f, [JSON.stringify({ event: 'ombre-vente', pnlSol: 0.01 }), JSON.stringify({ event: 'ombre-vente', pnlSol: -0.004 }), '{"event":"ombre-vente","pnl', JSON.stringify({ event: 'achat', pnlSol: 5 })].join('\n'));
  const r = shadowDayFromJournal(f);
  assert.equal(r.trades, 2);
  assert.equal(r.gagnes, 1);
  assert.ok(Math.abs(r.pnlSol - 0.006) < 1e-12);
  assert.deepEqual(shadowDayFromJournal(`${dir}/absent.jsonl`), { pnlSol: 0, trades: 0, gagnes: 0 });
  const t = liveAlertText({ mode: 'ombre', event: 'ombre-vente', pnlSol: 0.0123, pnlPct: 24.6, dureeMs: 252_000, reason: 'TP +30 % net', solIn: 0.05, ombreJour: 0.03, ombreTrades: 3, ombreGagnes: 2, mint: 'Abc' })!;
  assert.match(t, /👻 ✅ <b>OMBRE \+0,0123 SOL<\/b> \(\+24,6 %\) · ⏱️ 4:12/);
  assert.match(t, /🎯 objectif atteint · mise 0,0500 SOL/);
  assert.match(t, /📊 ombre jour \+0,0300 SOL · 3 trades, 2 gagnés/);
  assert.match(liveAlertText({ mode: 'ombre', event: 'ombre-vente', pnlSol: -0.049, pnlPct: -98, reason: 'stop −50 % net', solIn: 0.05 })!, /💀.*rug suspecté/);
  assert.equal(sellReasonText('stop −50 % net'), '🛑 stop-loss');
  assert.equal(sellReasonText('stop au point mort'), '🛟 point mort');
  assert.equal(sellReasonText('durée max (30 min réelles)'), '⏱️ temps max');
});
