import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { base58, type GrpcStream, type GrpcUpdate, subscribeRequest, toLogsNotification } from '../src/1-data/grpc-source';
import { LogsFeed } from '../src/1-data/logs-feed';
import { Logger } from '../src/6-monitoring/logger';

const silent = () => new Logger('silent', '');
const PROGRAM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';

/** Faux flux gRPC : garde les requêtes envoyées, émet des mises à jour à la demande. */
class FakeStream extends EventEmitter {
  writes: unknown[] = [];
  closed = false;
  write(req: unknown, cb?: (err?: Error | null) => void) {
    this.writes.push(req);
    cb?.(null);
    return true;
  }
  cancel() {
    this.closed = true;
  }
}
const txUpdate = (sigByte: number, slot: number, logs: string[], err: unknown = null): GrpcUpdate => ({
  filters: ['feed'],
  transaction: { slot: String(slot), transaction: { signature: new Uint8Array(64).fill(sigByte), isVote: false, meta: { err, logMessages: logs } } },
});

test('base58 : vecteurs connus', () => {
  assert.equal(base58(new Uint8Array([])), '');
  assert.equal(base58(new Uint8Array([0, 0, 1])), '112');
  assert.equal(base58(new TextEncoder().encode('Hello World!')), '2NEpo7TZRRrLZSi2U');
  assert.equal(base58(new Uint8Array(32)), '11111111111111111111111111111111');
});

test('gRPC → notification logsSubscribe : signature, slot, logs ; votes et messages vides écartés', () => {
  const n = toLogsNotification(txUpdate(1, 42, ['Program data: abc']));
  assert.equal(n?.params.result.context.slot, 42);
  assert.equal(n?.params.result.value.signature, base58(new Uint8Array(64).fill(1)));
  assert.deepEqual(n?.params.result.value.logs, ['Program data: abc']);
  assert.equal(n?.params.result.value.err, null);
  assert.equal(toLogsNotification({ pong: { id: 1 } }), null);
  assert.equal(toLogsNotification({ transaction: { slot: 1, transaction: { isVote: true } } }), null);
  const req = subscribeRequest(PROGRAM) as { transactions: { feed: { accountInclude: string[]; failed: boolean; vote: boolean } }; commitment: number };
  assert.deepEqual(req.transactions.feed.accountInclude, [PROGRAM]);
  assert.equal(req.transactions.feed.failed, false);
  assert.equal(req.transactions.feed.vote, false);
  assert.equal(req.commitment, 0);
});

test('LogsFeed + gRPC : mêmes décodeurs, transactions échouées ignorées, doublons écartés, reconnexion après coupure', async () => {
  const streams: FakeStream[] = [];
  const live: string[][] = [];
  const feed = new LogsFeed<{ key: string; slot?: number }>(
    {
      label: 'PumpSwap',
      program: PROGRAM,
      endpoints: [],
      grpcEndpoints: [{ url: 'https://grpc.exemple.test', token: 'secret' }],
      grpcConnector: async () => {
        const s = new FakeStream();
        streams.push(s);
        return s as unknown as GrpcStream;
      },
      recovery: false,
      reconnectMaxMs: 50,
      decode: (logs, _sig, slot) => ({ items: logs.map((l) => ({ key: l, slot })), rejected: 0 }),
      onLive: (items) => live.push(items.map((i) => i.key)),
      onRecovered: () => {},
    },
    silent(),
  );
  assert.equal(feed.name, 'grpc:grpc.exemple.test', 'le jeton n’apparaît jamais');
  feed.start();
  await new Promise((r) => setTimeout(r, 20));
  const s1 = streams[0]!;
  assert.ok(s1.writes.length >= 2, 'abonnement + ping envoyés');
  assert.deepEqual((s1.writes[0] as { transactions: { feed: { accountInclude: string[] } } }).transactions.feed.accountInclude, [PROGRAM]);
  s1.emit('data', { pong: { id: 1 } });
  s1.emit('data', txUpdate(1, 10, ['swap-a']));
  s1.emit('data', txUpdate(2, 11, ['swap-b'], { InstructionError: [0, 'x'] })); // échouée
  s1.emit('data', txUpdate(1, 10, ['swap-a'])); // doublon
  assert.deepEqual(live, [['swap-a']]);
  const st = feed.stats['grpc:grpc.exemple.test']!;
  assert.equal(st.first, 1);
  s1.emit('error', new Error('UNAVAILABLE'));
  assert.equal(s1.closed, true, 'flux fermé après erreur');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(streams.length, 2, 'reconnexion automatique');
  streams[1]!.emit('data', txUpdate(3, 12, ['swap-c']));
  assert.deepEqual(live, [['swap-a'], ['swap-c']]);
  assert.equal(st.reconnects, 1);
  feed.stop();
});

test('LogsFeed + gRPC : flux « zombie » (pongs seulement, plus aucune transaction) reconnecté (03/12)', async () => {
  const streams: FakeStream[] = [];
  const feed = new LogsFeed<{ key: string; slot?: number }>(
    {
      label: 'PumpSwap',
      program: PROGRAM,
      endpoints: [],
      grpcEndpoints: [{ url: 'https://grpc.exemple.test' }],
      grpcConnector: async () => {
        const s = new FakeStream();
        streams.push(s);
        return s as unknown as GrpcStream;
      },
      recovery: false,
      reconnectMaxMs: 50,
      silenceTimeoutMs: 1200,
      decode: (logs, _sig, slot) => ({ items: logs.map((l) => ({ key: l, slot })), rejected: 0 }),
      onLive: () => {},
      onRecovered: () => {},
    },
    silent(),
  );
  feed.start();
  await new Promise((r) => setTimeout(r, 20));
  const s1 = streams[0]!;
  s1.emit('data', txUpdate(1, 10, ['swap-a']));
  // le serveur ne renvoie plus que des pongs
  const pongs = setInterval(() => s1.emit('data', { pong: { id: 1 } }), 200);
  await new Promise((r) => setTimeout(r, 3000));
  clearInterval(pongs);
  assert.equal(s1.closed, true, 'flux zombie fermé');
  assert.ok(streams.length >= 2, 'nouveau flux ouvert');
  feed.stop();
});
