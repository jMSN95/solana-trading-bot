import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVENT } from '../config/programs';
import { eventsFromNotification } from '../src/1-data/websocket';

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};

const tradeLog = (): string => {
  const data = Buffer.concat([
    EVENT.trade, Buffer.alloc(32, 7), u64(250_000_000n), u64(8_000_000_000_000n), Buffer.from([0]), Buffer.alloc(32, 9),
    u64(1_760_000_000n), u64(31_000_000_000n), u64(1_038_000_000_000_000n), u64(1_000_000_000n), u64(758_100_000_000_000n),
  ]);
  return 'Program data: ' + data.toString('base64');
};

const notification = (err: unknown, logs: string[]) => ({
  jsonrpc: '2.0',
  method: 'logsNotification',
  params: { result: { context: { slot: 1 }, value: { signature: 'SIG123', err, logs } }, subscription: 42 },
});

test('notification logsSubscribe → événement trade avec signature', () => {
  const evs = eventsFromNotification(notification(null, ['Program log: Instruction: Sell', tradeLog()]), 1_760_000_001_000);
  assert.equal(evs.length, 1);
  const e = evs[0];
  assert.ok(e?.kind === 'trade');
  assert.equal(e.isBuy, false);
  assert.equal(e.sol, 0.25);
  assert.equal(e.signature, 'SIG123');
  assert.equal(e.ts, 1_760_000_001_000);
});

test('transaction échouée et messages étrangers ignorés', () => {
  assert.deepEqual(eventsFromNotification(notification({ InstructionError: [0, 'Custom'] }, [tradeLog()]), 0), []);
  assert.deepEqual(eventsFromNotification({ jsonrpc: '2.0', result: 42, id: 1 } as never, 0), []);
});

test('course entre flux : la même signature n’est gardée qu’une fois', async () => {
  const { SeenSet } = await import('../src/1-data/websocket');
  const seen = new SeenSet(3);
  assert.equal(seen.first('A'), true);
  assert.equal(seen.first('A'), false); // copie arrivée par le 2e flux : ignorée
  seen.first('B');
  seen.first('C');
  seen.first('D'); // borne : 'A' est oublié
  assert.equal(seen.first('A'), true);
});

test('l’heure du bloc est conservée pour mesurer le retard', () => {
  const evs = eventsFromNotification(notification(null, [tradeLog()]), 1_760_000_002_000);
  const e = evs[0];
  assert.ok(e?.kind === 'trade');
  assert.equal(e.chainTs, 1_760_000_000_000);
});

test('la clé d’API n’apparaît jamais dans le libellé d’un flux', async () => {
  const { endpointLabel } = await import('../src/1-data/websocket');
  const label = endpointLabel('wss://mainnet.helius-rpc.com/?api-key=SECRET-1234');
  assert.ok(!label.includes('SECRET'), label);
  assert.equal(label, 'mainnet.helius-rpc.com?api-key=***');
  assert.equal(endpointLabel('wss://api.mainnet.solana.com/?c=2'), 'api.mainnet.solana.com?c=2');
});
