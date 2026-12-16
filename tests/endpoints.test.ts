import assert from 'node:assert/strict';
import { test } from 'node:test';
import { feedWsEndpoints, httpRpcUrl, isPublicEndpoint, recoveryRpc, wsEndpoints } from '../src/shared/endpoints';

const KEYS = ['PUBLIC_ENDPOINTS', 'WS_ENDPOINTS', 'WS_ENDPOINT', 'GRPC_ENDPOINT', 'GRPC_TOKEN', 'RPC_URL', 'RECOVERY_RPC_URL', 'RECOVERY_RPC', 'HELIUS_API_KEY', 'HELIUS_MODE'];
const PRIV_WS = 'wss://solana-mainnet.core.chainstack.com/abc';
const PRIV_HTTP = 'https://solana-mainnet.core.chainstack.com/abc';

/** Exécute `fn` avec exactement ces variables (les autres de KEYS effacées), puis restaure. */
function withEnv(vars: Record<string, string>, fn: () => void): void {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    fn();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('isPublicEndpoint : points publics Solana reconnus, fournisseurs privés non', () => {
  assert.equal(isPublicEndpoint('wss://api.mainnet-beta.solana.com'), true);
  assert.equal(isPublicEndpoint('https://api.mainnet.solana.com/'), true);
  assert.equal(isPublicEndpoint('wss://solana-rpc.publicnode.com'), true);
  assert.equal(isPublicEndpoint(PRIV_WS), false);
  assert.equal(isPublicEndpoint('wss://mainnet.helius-rpc.com/?api-key=x'), false);
  assert.equal(isPublicEndpoint('pas une url'), false);
});

test('défaut (PUBLIC_ENDPOINTS absent) : comportement historique, repli public', () => {
  withEnv({}, () => {
    assert.deepEqual(feedWsEndpoints(), ['wss://api.mainnet-beta.solana.com']);
    assert.equal(httpRpcUrl(), 'https://api.mainnet-beta.solana.com');
    assert.equal(recoveryRpc().url, 'https://api.mainnet-beta.solana.com');
  });
  withEnv({ WS_ENDPOINTS: 'wss://api.mainnet-beta.solana.com,wss://api.mainnet.solana.com' }, () => {
    assert.equal(wsEndpoints().length, 2);
  });
});

test('PUBLIC_ENDPOINTS=off : les WebSockets publics du .env sont écartés', () => {
  withEnv({ PUBLIC_ENDPOINTS: 'off', WS_ENDPOINTS: `wss://api.mainnet-beta.solana.com,${PRIV_WS}` }, () => {
    assert.deepEqual(wsEndpoints(), [PRIV_WS]);
    assert.deepEqual(feedWsEndpoints(), [PRIV_WS]);
  });
});

test('PUBLIC_ENDPOINTS=off + gRPC seul : aucun WebSocket, pas de repli public', () => {
  withEnv({ PUBLIC_ENDPOINTS: 'off', WS_ENDPOINTS: 'wss://api.mainnet-beta.solana.com', GRPC_ENDPOINT: 'https://yellowstone-solana-mainnet.core.chainstack.com:443' }, () => {
    assert.deepEqual(feedWsEndpoints(), []);
  });
});

test('PUBLIC_ENDPOINTS=off sans flux privé ni RPC : refus explicite au démarrage', () => {
  withEnv({ PUBLIC_ENDPOINTS: 'off' }, () => {
    assert.throws(() => feedWsEndpoints(), /PUBLIC_ENDPOINTS=off/);
    assert.throws(() => httpRpcUrl(), /RPC_URL manquant/);
    assert.throws(() => recoveryRpc(), /aucun RPC de rattrapage/);
  });
});

test('PUBLIC_ENDPOINTS=off : HTTP et rattrapage sur RPC_URL, repli Helius sur RPC_URL (jamais le public)', () => {
  withEnv({ PUBLIC_ENDPOINTS: 'off', RPC_URL: PRIV_HTTP }, () => {
    assert.equal(httpRpcUrl(), PRIV_HTTP);
    assert.deepEqual(recoveryRpc(), { url: PRIV_HTTP, helius: false, publicUrl: PRIV_HTTP });
  });
  withEnv({ PUBLIC_ENDPOINTS: 'off', RPC_URL: PRIV_HTTP, HELIUS_API_KEY: 'k' }, () => {
    const r = recoveryRpc();
    assert.equal(r.helius, true);
    assert.equal(r.publicUrl, PRIV_HTTP);
  });
  withEnv({ PUBLIC_ENDPOINTS: 'off', RPC_URL: PRIV_HTTP, RECOVERY_RPC_URL: 'https://autre.example/x' }, () => {
    assert.deepEqual(recoveryRpc(), { url: 'https://autre.example/x', helius: false, publicUrl: PRIV_HTTP });
  });
});
