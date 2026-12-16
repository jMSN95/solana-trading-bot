/** 08/12 : envoi réel — limite Jito 1 / s, pause « Retry after », erreurs journalisées (Jito et RPC). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Jito, MIN_GAP_MS, retryAfterMs } from '../src/5-execution/live/jito';
import { sendErrorText } from '../src/5-execution/live/live-trader';

test('retryAfterMs : lit la pause demandée par Jito, bornée à 10 s', () => {
  assert.equal(retryAfterMs('Jito sendTransaction : HTTP 429 Rate limit exceeded. Limit: 1 per second for txn requests. Back-off triggered: Retry after 3760ms'), 3760);
  assert.equal(retryAfterMs('retry after 99999 ms'), 10_000);
  assert.equal(retryAfterMs('Failed to deserialize packet'), null);
});

function mockFetch(responses: Array<{ status: number; body: string }>): { calls: number; restore: () => void } {
  const orig = globalThis.fetch;
  const state = { calls: 0, restore: () => (globalThis.fetch = orig) };
  globalThis.fetch = (async () => {
    const r = responses[Math.min(state.calls, responses.length - 1)]!;
    state.calls++;
    return new Response(r.body, { status: r.status });
  }) as typeof fetch;
  return state;
}

test('Jito.send : au plus 1 envoi / 1,1 s ; un envoi sauté n’est pas une erreur', async () => {
  const m = mockFetch([{ status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'SIG' }) }]);
  try {
    const j = new Jito('https://jito', 75, 1000);
    assert.equal(await j.send('AAAA', 10_000), 'SIG');
    assert.equal(await j.send('AAAA', 10_000 + MIN_GAP_MS - 1), null);
    assert.equal(await j.send('AAAA', 10_000 + MIN_GAP_MS), 'SIG');
    assert.equal(m.calls, 2);
    assert.deepEqual([j.sent, j.errors, j.throttled, j.lastError], [2, 0, 1, null]);
  } finally {
    m.restore();
  }
});

test('Jito.send : erreur journalisée (même non JSON) et pause « Retry after » respectée', async () => {
  const m = mockFetch([
    { status: 429, body: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32097, message: 'Rate limit exceeded. Back-off triggered: Retry after 3000ms' } }) },
    { status: 502, body: '<html>Bad Gateway</html>' },
  ]);
  try {
    const j = new Jito('https://jito', 75, 1000);
    assert.equal(await j.send('AAAA', 0), null);
    assert.match(j.lastError ?? '', /HTTP 429 .*Retry after 3000ms/);
    assert.equal(await j.send('AAAA', 2000), null); // encore en pause : sauté, pas envoyé
    assert.equal(m.calls, 1);
    assert.equal(await j.send('AAAA', 3000), null); // pause finie : envoyé, erreur 502 non JSON
    assert.equal(m.calls, 2);
    assert.match(j.lastError ?? '', /HTTP 502 <html>Bad Gateway/);
    assert.deepEqual([j.sent, j.errors, j.throttled], [0, 2, 1]);
  } finally {
    m.restore();
  }
});

test('sendErrorText : message + fin des logs du preflight, tronqué', () => {
  const e = Object.assign(new Error('Simulation failed. Message: Transaction simulation failed: Blockhash not found.'), { logs: ['a', 'b', 'c', 'd', 'e'] });
  assert.equal(sendErrorText(e), 'Simulation failed. Message: Transaction simulation failed: Blockhash not found. [logs : b | c | d | e]');
  assert.equal(sendErrorText('boom'), 'boom');
  assert.equal(sendErrorText(new Error('x'.repeat(900))).length, 600);
});
