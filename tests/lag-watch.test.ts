import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { GrpcStream, GrpcUpdate } from '../src/1-data/grpc-source';
import { LAG_WATCH_DEFAULTS, LagWatch } from '../src/1-data/lag-watch';
import { LogsFeed } from '../src/1-data/logs-feed';
import { holderArtifact } from '../src/5-execution/live/live-trader';
import { Logger } from '../src/6-monitoring/logger';

test('LagWatch : retard > 15 s pendant 30 s ET secours en avance → reconnexion, une seule par 5 min', () => {
  const w = new LagWatch();
  let t = 0;
  for (; t <= 29_000; t += 1000) {
    w.primary(t, 20_000, 1000);
    w.backupSlot(t, 1100);
    assert.equal(w.check(t), null, `pas avant 30 s (t=${t})`);
  }
  w.primary(30_000, 20_000, 1000);
  w.backupSlot(30_000, 1100);
  const why = w.check(30_000);
  assert.match(why ?? '', /secours en avance de 100 slots/);
  assert.equal(w.reconnects, 1);
  // toujours en retard juste après : pas de 2e reconnexion avant 5 min
  for (t = 31_000; t < 30_000 + LAG_WATCH_DEFAULTS.cooldownMs; t += 10_000) {
    w.primary(t, 20_000, 1000);
    w.backupSlot(t, 1100);
    assert.equal(w.check(t), null);
  }
});

test('LagWatch : toute la chaîne en retard (secours pas en avance) → pas de reconnexion sous 60 s de retard', () => {
  const w = new LagWatch();
  for (let t = 0; t <= 120_000; t += 1000) {
    w.primary(t, 20_000, 1000 + t / 400);
    w.backupSlot(t, 1000 + t / 400 + 5); // secours à peine devant
    assert.equal(w.check(t), null);
  }
});

test('LagWatch : retard > 60 s pendant 60 s → reconnexion même sans secours', () => {
  const w = new LagWatch();
  for (let t = 0; t < 60_000; t += 1000) {
    w.primary(t, 300_000, 1000);
    assert.equal(w.check(t), null);
  }
  w.primary(60_000, 300_000, 1000);
  assert.match(w.check(60_000) ?? '', /au-dessus de 60 s depuis 60 s/);
});

test('LagWatch : un message à l’heure remet le compteur à zéro ; secours périmé ignoré ; reset', () => {
  const w = new LagWatch();
  w.primary(0, 20_000, 1000);
  w.backupSlot(0, 1100);
  w.primary(20_000, 2_000, 1000); // à l'heure : le compte repart
  w.primary(21_000, 20_000, 1000);
  w.backupSlot(45_000, 1100);
  assert.equal(w.check(45_000), null, '24 s seulement depuis le dernier message à l’heure');
  w.primary(52_000, 20_000, 1000);
  assert.equal(w.check(52_000), null, 'secours vu il y a 7 s : périmé');
  w.backupSlot(52_000, 1100);
  w.reset();
  assert.equal(w.check(52_000), null, 'après reset (nouveau flux), on repart de zéro');
});

test('holderArtifact : échecs dus au détenteur emprunté, pas aux instructions de vente (journal du 04/12)', () => {
  assert.equal(holderArtifact(['Transfer: insufficient lamports 1435440, need 1513840', 'Program 11111111111111111111111111111111 failed: custom program error: 0x1']), true);
  assert.equal(holderArtifact(['Program log: Instruction: TransferChecked', 'Program log: Error: insufficient funds']), true);
  assert.equal(holderArtifact(['Program log: AnchorError caused by account: user_quote_token_account. Error Code: AccountNotInitialized. Error Number: 3012.']), true);
  assert.equal(holderArtifact(['Program log: AnchorError thrown in programs/pump-amm/src/instructions/swap/sell.rs:189. Error Code: ExceededSlippage.']), false);
  assert.equal(holderArtifact(undefined), false);
});

class FakeStream extends EventEmitter {
  closed = false;
  write(_req: unknown, cb?: (err?: Error | null) => void) {
    cb?.(null);
    return true;
  }
  cancel() {
    this.closed = true;
  }
}
const txUpdate = (sigByte: number, slot: number): GrpcUpdate => ({
  filters: ['feed'],
  transaction: { slot: String(slot), transaction: { signature: new Uint8Array(64).fill(sigByte), isVote: false, meta: { err: null, logMessages: ['swap'] } } },
});

test('LogsFeed + gRPC : flux qui arrive mais en retard prolongé → reconnecté (incident du 04/12, 20h40-21h42)', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { GRPC_LAG_HARD_MS: '1000', GRPC_LAG_HARD_FOR_MS: '1500', GRPC_LAG_RECONNECT_MS: '999999' });
  const streams: FakeStream[] = [];
  const feed = new LogsFeed<{ key: string; slot?: number; chainTs?: number }>(
    {
      label: 'PumpSwap',
      program: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
      endpoints: [],
      grpcEndpoints: [{ url: 'https://grpc.exemple.test' }],
      grpcConnector: async () => {
        const s = new FakeStream();
        streams.push(s);
        return s as unknown as GrpcStream;
      },
      recovery: false,
      reconnectMaxMs: 50,
      decode: (_logs, sig, slot, t) => ({ items: [{ key: String(sig), slot, chainTs: t - 5_000 }], rejected: 0 }), // 5 s de retard
      onLive: () => {},
      onRecovered: () => {},
    },
    new Logger('silent', ''),
  );
  try {
    feed.start();
    await new Promise((r) => setTimeout(r, 20));
    const s1 = streams[0]!;
    let n = 0;
    const tick = setInterval(() => s1.emit('data', txUpdate(++n % 250, 1000 + n)), 100);
    await new Promise((r) => setTimeout(r, 3500));
    clearInterval(tick);
    assert.equal(s1.closed, true, 'flux en retard fermé');
    assert.ok(streams.length >= 2, 'nouveau flux ouvert');
    assert.equal(feed.lagWatch.reconnects, 1);
  } finally {
    feed.stop();
    process.env = saved;
  }
});
