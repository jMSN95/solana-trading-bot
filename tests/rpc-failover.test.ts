import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Connection } from '@solana/web3.js';
import { failoverFetch, isFastRequest } from '../src/shared/rpc-failover';

const PRIMARY = 'https://chainstack.exemple/abc';
const HELIUS = 'https://helius.exemple/?api-key=k';

function fakeFetch(behaviour: (url: string) => Response | Error) {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const r = behaviour(url);
    if (r instanceof Error) throw r;
    return r;
  }) as typeof fetch;
  return { f, calls };
}

test('RPC : Chainstack sain → jamais Helius ; autres adresses jamais déroutées', async () => {
  const { f, calls } = fakeFetch(() => new Response('{}', { status: 200 }));
  const ff = failoverFetch({ primaries: [PRIMARY], secondary: HELIUS }, f);
  await ff(PRIMARY, { method: 'POST', body: '{}' });
  await ff('https://api.telegram.org/botX/sendMessage', { method: 'POST' });
  assert.deepEqual(calls, [PRIMARY, 'https://api.telegram.org/botX/sendMessage']);
  assert.equal(ff.stats.secondaryRequests, 0);
});

test('RPC : panne réseau, 429 ou 5xx de Chainstack → même requête rejouée chez Helius, puis Helius direct pendant le délai', async () => {
  let t = 0;
  let down = true;
  const { f, calls } = fakeFetch((url) => (url === PRIMARY && down ? new Error('ECONNRESET') : new Response('{"result":1}', { status: 200 })));
  let used = 0;
  const switches: string[] = [];
  const ff = failoverFetch({ primaries: [PRIMARY], secondary: HELIUS, cooldownMs: 30_000, now: () => t, onSecondary: () => used++, onSwitch: (r) => switches.push(r) }, f);
  const r = await ff(PRIMARY, { method: 'POST', body: '{"method":"sendTransaction"}' });
  assert.equal(r.status, 200);
  assert.deepEqual(calls, [PRIMARY, HELIUS]);
  t = 10_000;
  await ff(PRIMARY, { method: 'POST', body: '{}' });
  assert.deepEqual(calls.slice(2), [HELIUS], 'pendant le délai : Helius directement');
  t = 31_000;
  down = false;
  await ff(PRIMARY, { method: 'POST', body: '{}' });
  assert.deepEqual(calls.slice(3), [PRIMARY], 'après le délai : retour sur Chainstack');
  assert.equal(used, 2);
  assert.deepEqual(switches, ['ECONNRESET']);

  const s = fakeFetch((url) => (url === PRIMARY ? new Response('', { status: 503 }) : new Response('{}', { status: 200 })));
  const f2 = failoverFetch({ primaries: [PRIMARY], secondary: HELIUS }, s.f);
  assert.equal((await f2(PRIMARY, {})).status, 200);
  assert.deepEqual(s.calls, [PRIMARY, HELIUS]);
});

test('RPC : budget Helius épuisé → l’erreur d’origine remonte, pas de secours', async () => {
  const { f, calls } = fakeFetch((url) => (url === PRIMARY ? new Response('', { status: 429 }) : new Response('{}', { status: 200 })));
  const ff = failoverFetch({ primaries: [PRIMARY], secondary: HELIUS, allow: () => false }, f);
  assert.equal((await ff(PRIMARY, {})).status, 429);
  assert.deepEqual(calls, [PRIMARY]);
  const n = fakeFetch(() => new Error('down'));
  const f2 = failoverFetch({ primaries: [PRIMARY], secondary: null }, n.f);
  await assert.rejects(f2(PRIMARY, {}), /down/);
});

/** Faux fetch : le principal répond après `delayMs` (abandonnable par le signal), le secours tout de suite. */
function slowPrimary(delayMs: number) {
  const calls: string[] = [];
  const f = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url !== PRIMARY) return Promise.resolve(new Response('{"result":"helius"}', { status: 200 }));
    return new Promise<Response>((resolve, reject) => {
      const t = setTimeout(() => resolve(new Response('{"result":"chainstack"}', { status: 200 })), delayMs);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(init.signal!.reason ?? new Error('aborted'));
      });
    });
  }) as typeof fetch;
  return { f, calls };
}

test('RPC : méthodes de l’envoi réel reconnues (requête simple ou lot), les autres non', () => {
  assert.equal(isFastRequest({ body: '{"jsonrpc":"2.0","id":1,"method":"sendTransaction","params":[]}' }), true);
  assert.equal(isFastRequest({ body: '[{"method":"getBalance"},{"method": "getSignatureStatuses"}]' }), true);
  assert.equal(isFastRequest({ body: '{"method":"getLatestBlockhash"}' }), true);
  assert.equal(isFastRequest({ body: '{"method":"getTransaction"}' }), false);
  assert.equal(isFastRequest({ body: '{"method":"getSignaturesForAddress"}' }), false);
  assert.equal(isFastRequest({ body: new TextEncoder().encode('{"method":"sendTransaction"}') }), true);
  assert.equal(isFastRequest(undefined), false);
});

test('RPC : Chainstack muet sur un envoi → Helius après le délai court, pas après 10 s', async () => {
  const { f, calls } = slowPrimary(5_000);
  const reasons: string[] = [];
  const ff = failoverFetch({ primaries: [PRIMARY], secondary: HELIUS, fastTimeoutMs: 50, timeoutMs: 10_000, onSwitch: (r) => reasons.push(r) }, f);
  const t0 = Date.now();
  const r = await ff(PRIMARY, { method: 'POST', body: '{"method":"sendTransaction"}' });
  assert.equal(await r.text(), '{"result":"helius"}');
  assert.ok(Date.now() - t0 < 1_000, 'bascule en ~50 ms');
  assert.deepEqual(calls, [PRIMARY, HELIUS]);
  assert.deepEqual(reasons, ['délai 50 ms dépassé']);
});

test('RPC : requête ordinaire lente mais sous son délai → reste chez Chainstack ; au-delà → Helius', async () => {
  const a = slowPrimary(120);
  const ff = failoverFetch({ primaries: [PRIMARY], secondary: HELIUS, fastTimeoutMs: 50, timeoutMs: 1_000 }, a.f);
  assert.equal(await (await ff(PRIMARY, { method: 'POST', body: '{"method":"getTransaction"}' })).text(), '{"result":"chainstack"}');
  assert.deepEqual(a.calls, [PRIMARY]);
  const b = slowPrimary(5_000);
  const f2 = failoverFetch({ primaries: [PRIMARY], secondary: HELIUS, timeoutMs: 60 }, b.f);
  assert.equal(await (await f2(PRIMARY, { method: 'POST', body: '{"method":"getTransaction"}' })).text(), '{"result":"helius"}');
  assert.deepEqual(b.calls, [PRIMARY, HELIUS]);
});

test('RPC : abandon voulu par l’appelant → pas de secours Helius', async () => {
  const { f, calls } = slowPrimary(5_000);
  const ff = failoverFetch({ primaries: [PRIMARY], secondary: HELIUS, timeoutMs: 10_000 }, f);
  await assert.rejects(ff(PRIMARY, { method: 'POST', body: '{"method":"getTransaction"}', signal: AbortSignal.timeout(30) }));
  assert.deepEqual(calls, [PRIMARY]);
});

test('RPC : vrai Connection web3.js — Chainstack muet sur getLatestBlockhash → réponse Helius en délai court', async () => {
  const calls: string[] = [];
  const f = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url !== PRIMARY)
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(String(init!.body)).id, result: { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 9 } } }), { status: 200, headers: { 'content-type': 'application/json' } }));
    return new Promise<Response>((_r, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
  }) as typeof fetch;
  const ff = failoverFetch({ primaries: [PRIMARY], secondary: HELIUS, fastTimeoutMs: 50, timeoutMs: 10_000 }, f);
  const conn = new Connection(PRIMARY, { commitment: 'confirmed', fetch: ff });
  const t0 = Date.now();
  const r = await conn.getLatestBlockhash('confirmed');
  assert.equal(r.lastValidBlockHeight, 9);
  assert.ok(Date.now() - t0 < 1_000);
  assert.deepEqual(calls, [PRIMARY, HELIUS]);
});
