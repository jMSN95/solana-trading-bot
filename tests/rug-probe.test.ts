import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Swap } from '../src/2-parser/pumpswap';
import { decodeBase58, INCINERATOR, LiquidityWatch, liqRow, onCurve, probePool, RugProbe, TOKEN_2022, WSOL } from '../src/v4/rug-probe';

const sw = (o: Partial<Swap>): Swap => ({ isBuy: true, pool: 'P', user: 'u', base: 0, quote: 0, poolBase: 1e15, poolQuote: 300e9, feeBps: 30, chainTs: 0, slot: 1, receivedAt: 0, ...o });

test('sonde : un retrait de liquidité (√k qui baisse) est détecté entre deux swaps', () => {
  const lw = new LiquidityWatch(0.03);
  assert.equal(lw.add(sw({ slot: 1, base: 1e12, quote: 0.3e9 })), null);
  // le swap suivant part de réserves divisées par 2 : la moitié de la liquidité a été retirée
  const e = lw.add(sw({ slot: 5, chainTs: 2000, poolBase: (1e15 - 1e12) / 2, poolQuote: 300.3e9 / 2 }));
  assert.ok(e);
  assert.equal(e.kind, 'retrait');
  assert.ok(Math.abs(e.ratio - 0.5) < 1e-9);
  assert.deepEqual(lw.summary('P', 3000), { withdrawals: 1, deposits: 0, minRatio: e.ratio });
  assert.equal(liqRow(e, 'quote').reserveSolAfter, 150.15);
});

test('sonde : des swaps manqués (frais) ne déclenchent rien ; un dépôt est vu ; le désordre est ignoré', () => {
  const lw = new LiquidityWatch(0.03);
  lw.add(sw({ slot: 10, base: 1e12, quote: 0.3e9 }));
  // swaps manqués entre les deux : k monte d'environ 0,5 % (frais) → aucun événement
  assert.equal(lw.add(sw({ slot: 20, poolBase: 1e15 * 0.99, poolQuote: 300.3e9 * 1.0151 })), null);
  // swap plus ancien arrivé en retard : ignoré, même avec des réserves très différentes
  assert.equal(lw.add(sw({ slot: 15, poolBase: 1e14, poolQuote: 30e9 })), null);
  const d = lw.add(sw({ slot: 30, poolBase: 2e15, poolQuote: 600e9 }));
  assert.equal(d?.kind, 'dépôt');
  assert.equal(lw.events, 1);
});

test('sonde : pool créé par un programme (PDA, hors courbe) ou par un portefeuille', () => {
  // classés par research/pumpswap_canonical.py (même méthode, en Python) sur lp-watch du 30/11
  assert.equal(onCurve(decodeBase58('33G39R9Adm7ExHcgJNDz9BmrHR8EKyWTVMsuxvQnxrhF')), false);
  assert.equal(onCurve(decodeBase58('DXuD2R8QmQ3dsJwZ2c1qz1StAeRfJTfpUsBjG1wt4eqk')), false);
  assert.equal(onCurve(decodeBase58('3fDoqXScuLc2QJubd49kZavq5nGPint8LG9wutayXrK9')), true);
  assert.equal(onCurve(decodeBase58('FK6mFLA3p4mDm499HU2WHW6SJ4ZXmb2njLFQZxHCches')), true);
});

const CREATOR = 'FK6mFLA3p4mDm499HU2WHW6SJ4ZXmb2njLFQZxHCches';
const LP = 'LPmint1111111111111111111111111111111111111';
const TOKEN = '5mL92bMeMqi5ZeVJS4A1BX5PQj9jXEM4NpH1o8G7pump';
function poolAccount(): string {
  const b = Buffer.alloc(301);
  const put = (o: number, k: string) => Buffer.from(decodeBase58(k)).copy(b, o + 32 - decodeBase58(k).length);
  put(11, CREATOR);
  put(43, TOKEN);
  put(75, WSOL);
  put(107, LP);
  b.writeBigUInt64LE(1000n, 203);
  return b.toString('base64');
}
const fakeRpc = (calls: string[]) => async (method: string, params: unknown[]): Promise<unknown> => {
  calls.push(method);
  if (method === 'getAccountInfo') return { value: { data: [poolAccount(), 'base64'] } };
  if (method === 'getTokenLargestAccounts') return { value: [{ address: 'a1', amount: '600' }, { address: 'a2', amount: '300' }, { address: 'a3', amount: '100' }] };
  const keys = (params[0] as string[]) ?? [];
  if (keys[0] === LP)
    return { value: [{ owner: 'x', data: { parsed: { info: { supply: '1000' } } } }, { owner: TOKEN_2022, data: { parsed: { info: { mintAuthority: null, freezeAuthority: 'F', extensions: [{ extension: 'transferFeeConfig' }] } } } }] };
  return { value: [{ data: { parsed: { info: { owner: CREATOR } } } }, { data: { parsed: { info: { owner: INCINERATOR } } } }, { data: { parsed: { info: { owner: 'z' } } } }] };
};

test('sonde RPC : créateur, jetons LP (part du créateur, part brûlée), token Token-2022 et autorités', async () => {
  const calls: string[] = [];
  const r = await probePool(fakeRpc(calls), 'P');
  assert.equal(calls.length, 4);
  assert.equal(r.creator, CREATOR);
  assert.equal(r.creatorIsProgram, false);
  assert.equal(r.lpMint, LP);
  assert.equal(r.tokenMint, TOKEN);
  assert.equal(r.lpSupplyPool, 1000);
  assert.equal(r.lpCreatorShare, 0.6);
  assert.equal(r.lpBurnedShare, 0.3);
  assert.equal(r.tokenProgram, 'token-2022');
  assert.deepEqual(r.tokenExtensions, ['transferFeeConfig']);
  assert.equal(r.mintAuthority, null);
  assert.equal(r.freezeAuthority, 'F');
});

test('sonde : file sans blocage, un pool sondé une fois, erreurs RPC journalisées sans exception', async () => {
  const rows: Array<{ pool: string; ok: boolean; accounts: string[]; error?: string }> = [];
  const calls: string[] = [];
  const p = new RugProbe(fakeRpc(calls), (r) => rows.push(r), undefined, { spacingMs: 0, maxQueue: 1, reprobeMs: 60_000, maxAttempts: 3, minBackoffMs: 1 });
  p.request('P', 'C', 1, 300, 1);
  p.request('P', 'C+vendeurs', 1, 300, 1); // même pool : pas de seconde sonde
  await p.drain();
  p.request('P', 'C', 2, 300, 2); // déjà sondé il y a moins de reprobeMs
  await p.drain();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.ok, true);
  // refus 429 : 3 essais, puis une seule ligne d'erreur ; un refus suivi d'un succès donne une ligne valide
  let n = 0;
  const flaky = new RugProbe(async (m, p) => { n++; if (n === 1) throw new Error('429'); return fakeRpc([])(m, p); }, (r) => rows.push(r), undefined, { spacingMs: 0, maxQueue: 5, reprobeMs: 0, maxAttempts: 3, minBackoffMs: 1 });
  flaky.request('S', 'C', 1, 300, 1);
  await flaky.drain(5000);
  assert.equal(flaky.probes, 1);
  assert.ok(rows.some((r) => r.pool === 'S' && r.ok));
  let calls429 = 0;
  const bad = new RugProbe(async () => { calls429++; throw new Error('429'); }, (r) => rows.push(r), undefined, { spacingMs: 0, maxQueue: 5, reprobeMs: 0, maxAttempts: 3, minBackoffMs: 1 });
  bad.request('Q', 'C', 1, 300, 1);
  await bad.drain(5000);
  assert.equal(calls429, 3);
  assert.equal(bad.errors, 1);
  assert.equal(rows.filter((r) => r.pool === 'Q').length, 1);
  assert.ok(rows.some((r) => r.pool === 'Q' && !r.ok && r.error === '429'));
});
