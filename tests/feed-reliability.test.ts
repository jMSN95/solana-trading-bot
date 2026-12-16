import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVENT } from '../config/programs';
import { loadRiskConfig } from '../config/risk';
import { FeedHealth } from '../src/1-data/feed-health';
import { recoverGap, RpcLimited, type RpcCall } from '../src/1-data/gap-recovery';
import { AsyncQueue } from '../src/1-data/source';
import { MintSlots, WebSocketSource } from '../src/1-data/websocket';
import { freshCurve, price } from '../src/2-parser/curve';
import { RiskManager } from '../src/4-decision/risk-manager';
import { Logger } from '../src/6-monitoring/logger';
import type { MarketEvent, TokenView } from '../src/types';

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
/** Ligne de log d'un trade pump.fun, à l'heure actuelle (sinon jugé invraisemblable). */
const tradeLog = (mintByte: number, sol = 250_000_000n): string =>
  'Program data: ' +
  Buffer.concat([
    EVENT.trade, Buffer.alloc(32, mintByte), u64(sol), u64(8_000_000_000_000n), Buffer.from([1]), Buffer.alloc(32, 9),
    u64(BigInt(Math.floor(Date.now() / 1000))), u64(31_000_000_000n), u64(1_038_000_000_000_000n), u64(1_000_000_000n), u64(758_100_000_000_000n),
  ]).toString('base64');
const notif = (sig: string, slot: number, mintByte = 7) => ({
  jsonrpc: '2.0', method: 'logsNotification',
  params: { result: { context: { slot }, value: { signature: sig, err: null, logs: ['Program log: Instruction: Buy', tradeLog(mintByte)] } }, subscription: 1 },
});
const silent = () => new Logger('silent', '');

test('AsyncQueue : une perte de file est signalée, pas silencieuse', () => {
  const lost: number[] = [];
  const q = new AsyncQueue<number>(2, (v, total) => lost.push(v * 100 + total));
  q.push(1);
  q.push(2);
  q.push(3);
  assert.equal(q.dropped, 1);
  assert.deepEqual(lost, [101]);
  assert.equal(q.size, 2);
});

test('FeedHealth : coupure → achats suspendus, rattrapage, attente, puis reprise', () => {
  const h = new FeedHealth({ gapMs: 3000, cooldownMs: 60_000 });
  assert.equal(h.checkSilence(10_000, 0), false, 'rien reçu encore : pas de coupure au démarrage');
  h.received(1000);
  assert.equal(h.blockReason(2000), null);
  assert.equal(h.checkSilence(3500, 1000), false);
  assert.equal(h.checkSilence(4000, 1000), true);
  assert.match(h.blockReason(5000) ?? '', /flux coupé/);
  assert.equal(h.transition(5000)?.kind, 'blocked');
  assert.equal(h.received(9000), 8000);
  h.recoveryStarted();
  assert.match(h.blockReason(9500) ?? '', /rattrapage/);
  h.recoveryEnded(12_000, { signatures: 5, recovered: 4, alreadySeen: 1, missed: 0, stale: 0, complete: true });
  assert.match(h.blockReason(30_000) ?? '', /reprise du flux/);
  assert.equal(h.blockReason(72_001), null);
  assert.equal(h.transition(72_001)?.kind, 'resumed');
  h.dropped(80_000);
  assert.match(h.blockReason(80_001) ?? '', /file saturée/);
  assert.match(h.summary(), /1 coupure/);
});

test('MintSlots : un événement rattrapé plus ancien que l’état connu du token est écarté', () => {
  const m = new MintSlots();
  m.note('A', 100);
  assert.equal(m.fresh('A', 99), false);
  assert.equal(m.fresh('A', 100), true);
  assert.equal(m.fresh('A', 101), true);
  assert.equal(m.fresh('B', 1), true);
  m.note('A', 50); // jamais de recul
  assert.equal(m.fresh('A', 99), false);
});

test('recoverGap : trou borné par les slots, réussies seulement, doublons écartés, de la plus ancienne à la plus récente', async () => {
  const calls: string[] = [];
  const rpc: RpcCall = async (method, params) => {
    calls.push(method);
    if (method === 'getSignaturesForAddress') {
      if ((params[1] as { before?: string }).before) return [];
      return [
        { signature: 'APRES', slot: 130, err: null },
        { signature: 'D', slot: 120, err: null },
        { signature: 'ECHEC', slot: 115, err: { x: 1 } },
        { signature: 'C', slot: 110, err: null },
        { signature: 'DEJA', slot: 105, err: null },
        { signature: 'B', slot: 100, err: null },
        { signature: 'AVANT', slot: 90, err: null },
      ];
    }
    const sig = params[0] as string;
    return { slot: Number({ B: 100, C: 110, D: 120 }[sig]), meta: { err: null, logMessages: [`log ${sig}`] } };
  };
  const r = await recoverGap(rpc, 'PROG', { fromSlot: 100, toSlot: 120 }, (s) => s === 'DEJA', { minIntervalMs: 0 });
  assert.deepEqual(r.notifications.map((n) => n.params.result.value.signature), ['B', 'C', 'D']);
  assert.equal(r.signatures, 4);
  assert.equal(r.alreadySeen, 1);
  assert.equal(r.missed, 0);
  assert.equal(r.complete, true);
  assert.equal(calls.filter((c) => c === 'getTransaction').length, 3);
});

test('recoverGap : limite de transactions et RPC qui refuse ⇒ rattrapage déclaré incomplet', async () => {
  const many = Array.from({ length: 10 }, (_, i) => ({ signature: `S${i}`, slot: 200 - i, err: null }));
  const rpc: RpcCall = async (method) => (method === 'getSignaturesForAddress' ? [...many, { signature: 'OLD', slot: 1, err: null }] : { slot: 1, meta: { logMessages: [] } });
  const r = await recoverGap(rpc, 'P', { fromSlot: 150, toSlot: 300 }, () => false, { maxTx: 4, minIntervalMs: 0 });
  assert.equal(r.complete, false);
  assert.equal(r.missed, 6);
  assert.match(r.reason ?? '', /limite 4/);

  const refuse: RpcCall = async () => {
    throw new RpcLimited();
  };
  const r2 = await recoverGap(refuse, 'P', { fromSlot: 1, toSlot: 2 }, () => false, { minIntervalMs: 0, timeoutMs: 1 });
  assert.equal(r2.complete, false);
});

test('RiskManager : flux non garanti à jour ⇒ achat refusé (aucune autre règle touchée)', () => {
  const r = new RiskManager({ ...loadRiskConfig(), lossBudget: false });
  const curve = freshCurve();
  const token = {
    mint: 'M', symbol: 'T', creator: 'C', seenCreation: true, ageSec: 20, price: price(curve), multiple: 1, progressPct: 0, curve, buys: 10, sells: 2,
    uniqueBuyers: 10, solPerBuyer: 0.5, netSol: 5, volumeSol: 6, creatorSold: false, migrated: false, solQuoted: true, mayhemMode: false,
  } as TokenView;
  const base = { token, balanceSol: 10, openPositions: 0, alreadyTraded: false, inFlight: false, now: 0 };
  const ok = r.approve(base);
  const blocked = r.approve({ ...base, feedBlockReason: 'flux coupé depuis 4 s' });
  assert.equal(blocked.ok, false);
  assert.match(!blocked.ok ? blocked.reason : '', /flux coupé/);
  assert.equal(r.approve({ ...base, feedBlockReason: null }).ok, ok.ok);
});

/** Faux WebSocket : le test pilote ce que « le réseau » envoie. */
class FakeWS extends EventTarget {
  static all: FakeWS[] = [];
  closed = false;
  constructor(readonly url: string) {
    super();
    FakeWS.all.push(this);
    setTimeout(() => this.dispatchEvent(new Event('open')), 5);
  }
  send(d: string): void {
    const m = JSON.parse(d) as { method: string };
    if (m.method === 'logsSubscribe') setTimeout(() => this.emit({ jsonrpc: '2.0', id: 1, result: 7 }), 5);
  }
  emit(o: object): void {
    if (!this.closed) this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(o) }));
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dispatchEvent(Object.assign(new Event('close'), { code: 1000 }));
  }
}

test('WebSocketSource : coupure détectée, achats suspendus, trou rattrapé sans doublon, reprise', async () => {
  const real = globalThis.WebSocket;
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWS;
  FakeWS.all = [];
  const rpc: RpcCall = async (method, params) => {
    if (method === 'getSignaturesForAddress') {
      return (params[1] as { before?: string }).before
        ? []
        : [
            { signature: 'APRES', slot: 106, err: null },
            { signature: 'MANQUE', slot: 103, err: null },
            { signature: 'AVANT', slot: 100, err: null },
          ];
    }
    const sig = params[0] as string;
    return { slot: sig === 'MANQUE' ? 103 : 0, meta: { err: null, logMessages: ['Program log: Instruction: Buy', tradeLog(sig === 'MANQUE' ? 8 : 7)] } };
  };
  const src = new WebSocketSource(
    { endpoints: ['wss://faux'], gapMs: 300, resumeCooldownMs: 400, silenceTimeoutMs: 60_000, recovery: { rpc, minIntervalMs: 0 } },
    silent(),
  );
  const got: MarketEvent[] = [];
  const loop = (async () => {
    for await (const e of src.events()) if (e.kind !== 'tick') got.push(e);
  })();
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let live: NodeJS.Timeout | undefined;
  try {
    await wait(50);
    const ws = FakeWS.all[0];
    assert.ok(ws);
    ws.emit(notif('AVANT', 100));
    await wait(1300); // le superviseur (1/s) constate le silence
    assert.match(src.health.blockReason(Date.now()) ?? '', /flux coupé/);
    ws.emit(notif('APRES', 106));
    ws.emit(notif('APRES', 106)); // doublon (même signature) : écarté
    let i = 0;
    live = setInterval(() => ws.emit(notif(`LIVE${i++}`, 107)), 100); // le flux continue normalement
    await wait(2300); // 2 s de recalage puis rattrapage
    assert.equal(src.health.recoveries, 1);
    const sigs = got.filter((e) => e.kind !== 'tick' && !e.signature?.startsWith('LIVE')).map((e) => (e.kind !== 'tick' ? `${e.signature}${e.recovered ? '*' : ''}` : ''));
    assert.deepEqual(sigs, ['AVANT', 'APRES', 'MANQUE*'], 'seule la transaction manquée est réinjectée, marquée « rattrapée »');
    assert.match(src.health.blockReason(Date.now()) ?? '', /reprise/);
    await wait(500);
    assert.equal(src.health.blockReason(Date.now()), null, 'achats réautorisés après l’attente');
  } finally {
    clearInterval(live);
    src.stop();
    await loop;
    (globalThis as { WebSocket: unknown }).WebSocket = real;
  }
});

test('recoverGap : une transaction refusée est sautée, les autres sont relues (version 1 demandée)', async () => {
  const { RpcError, TX_VERSION } = await import('../src/1-data/gap-recovery');
  const versions: unknown[] = [];
  const rpc: RpcCall = async (method, params) => {
    if (method === 'getSignaturesForAddress')
      return [{ signature: 'C', slot: 12, err: null }, { signature: 'B', slot: 11, err: null }, { signature: 'A', slot: 10, err: null }, { signature: 'Z', slot: 1, err: null }];
    versions.push((params[1] as { maxSupportedTransactionVersion: unknown }).maxSupportedTransactionVersion);
    if (params[0] === 'B') throw new RpcError('Transaction version (2) is not supported');
    return { slot: 10, meta: { err: null, logMessages: ['x'] } };
  };
  const r = await recoverGap(rpc, 'P', { fromSlot: 10, toSlot: 12 }, () => false, { minIntervalMs: 0 });
  assert.deepEqual(r.notifications.map((n) => n.params.result.value.signature), ['A', 'C']);
  assert.equal(r.missed, 1);
  assert.equal(r.complete, false);
  assert.ok(versions.every((v) => v === TX_VERSION) && TX_VERSION >= 1);
});


test('FeedHealth : rattrapage incomplet ⇒ achats suspendus 10 min ; retard anormal et données incohérentes', () => {
  const h = new FeedHealth({ gapMs: 3000, cooldownMs: 60_000, incompleteHoldMs: 600_000, maxLagMs: 5000, lagRecoverMs: 10_000 });
  h.received(0);
  h.recoveryStarted();
  h.recoveryEnded(1000, { signatures: 500, recovered: 400, alreadySeen: 50, missed: 50, stale: 0, complete: false });
  assert.match(h.blockReason(300_000) ?? '', /rattrapage incomplet/);
  assert.equal(h.blockReason(601_001), null);
  // retard : > 5 s pendant 3 s ⇒ suspendu ; reprise après 10 s sous le seuil
  let t = 700_000;
  for (; t < 704_000; t += 500) h.lag(t, 8000), h.blockReason(t); // le superviseur vérifie chaque seconde
  assert.match(h.blockReason(t) ?? '', /retard anormal/);
  for (; t < 722_000; t += 500) h.lag(t, 200), h.blockReason(t); // médiane 10 s redevenue normale, puis 10 s sous le seuil
  assert.equal(h.blockReason(t), null);
  // données : 30 % d'invraisemblables sur 10 s
  h.decoded(t, 14, 6);
  assert.match(h.blockReason(t) ?? '', /incohérentes/);
  assert.match(h.summary(), /p50/);
});

test('recoverGap : repères exacts before/until, pagination complète, ordre de la chaîne dans un slot', async () => {
  // 2 500 signatures dans le trou (3 pages), plus récentes d'abord ; dans un même slot, la liste est en ordre inverse
  const all = Array.from({ length: 2500 }, (_, i) => ({ signature: `S${2499 - i}`, slot: 1000 + Math.floor((2499 - i) / 10), err: null }));
  const seenOpts: Array<Record<string, unknown>> = [];
  const rpc: RpcCall = async (method, params) => {
    if (method === 'getSignaturesForAddress') {
      const o = params[1] as { before?: string; until?: string };
      seenOpts.push(o);
      const start = o.before ? all.findIndex((s) => s.signature === o.before) + 1 : 0;
      return all.slice(start, start + 1000);
    }
    return { slot: 1, meta: { err: null, logMessages: [String(params[0])] } };
  };
  const r = await recoverGap(rpc, 'P', { fromSlot: 1000, toSlot: 2000, untilSig: 'AVANT', beforeSig: 'APRES' }, (s) => s === 'S5', { minIntervalMs: 0, concurrency: 4 });
  assert.equal(r.complete, true);
  assert.equal(r.signatures, 2500);
  assert.equal(r.alreadySeen, 1);
  assert.equal(r.notifications.length, 2499);
  const order = r.notifications.map((n) => Number(n.params.result.value.signature.slice(1)));
  assert.deepEqual(order.slice(0, 6), [0, 1, 2, 3, 4, 6], 'ordre d’exécution, S5 déjà reçue écartée');
  assert.ok(order.every((v, i) => i === 0 || v > order[i - 1]!));
  assert.equal(seenOpts[0]?.until, 'AVANT');
  assert.equal(seenOpts[0]?.before, 'APRES', 'reprise exacte à la première signature reçue après la coupure');
  assert.equal(seenOpts[1]?.before, 'S1500', 'pagination : curseur = dernière signature de la page');
});

test('RecoveryJob : interrompu au milieu, il reprend au curseur sans relire ce qui a été livré ; budget refusé ⇒ incomplet', async () => {
  const { RecoveryJob } = await import('../src/1-data/gap-recovery');
  const sigs = Array.from({ length: 450 }, (_, i) => ({ signature: `T${449 - i}`, slot: 500 + (449 - i), err: null }));
  let fails = true;
  let tx = 0;
  const rpc: RpcCall = async (method, params) => {
    if (method === 'getSignaturesForAddress') return [...sigs, { signature: 'OLD', slot: 1, err: null }];
    tx++;
    if (fails && params[0] === 'T300') throw new Error('réseau coupé');
    return { slot: 1, meta: { err: null, logMessages: ['x'] } };
  };
  const delivered: string[] = [];
  const job = new RecoveryJob('P', { fromSlot: 500, toSlot: 2000 }, () => false, { minIntervalMs: 0, batchSize: 200, timeoutMs: 60_000 });
  await assert.rejects(job.run(rpc, (b) => delivered.push(...b.map((n) => n.params.result.value.signature))));
  assert.equal(delivered.length, 200, 'le lot interrompu n’est pas livré');
  fails = false;
  const before = tx;
  await job.run(rpc, (b) => delivered.push(...b.map((n) => n.params.result.value.signature)));
  assert.equal(job.complete, true);
  assert.equal(new Set(delivered).size, 450);
  assert.equal(delivered.length, 450, 'aucun doublon livré');
  assert.ok(tx - before <= 250, 'reprise au curseur : le premier lot n’est pas relu');

  let credits = 0;
  const job2 = new RecoveryJob('P', { fromSlot: 500, toSlot: 2000 }, () => false, { minIntervalMs: 0 }, () => ++credits <= 100);
  await assert.rejects(job2.run(rpc, () => {}));
  assert.equal(job2.complete, false);
  assert.ok(job2.missed > 0);
});

test('garde centrale : aucune entrée PumpSwap tant que le flux n’est pas sain ; rien ne change sans garde', async () => {
  const { entryGuard } = await import('../src/shared/entry-guard');
  const { PumpSwapTrader, PoolBook, ECO_EXEC } = await import('../src/3-strategy/pumpswap-momentum');
  const book = new PoolBook();
  const t = new PumpSwapTrader('t', book, undefined as never, { ...ECO_EXEC }, 1, () => {});
  Object.assign(t, { rule: { cooldownMs: 0 } });
  assert.equal(t.canEnter('P', 0), true);
  let reason: string | null = 'flux coupé depuis 4 s';
  entryGuard.set(() => reason);
  try {
    assert.equal(t.canEnter('P', 0), false);
    reason = null;
    assert.equal(entryGuard.reason(Date.now() + 1000), null);
    assert.equal(t.canEnter('P', 0), true);
  } finally {
    entryGuard.set(undefined);
  }
});

test('rattrapage (04/12) : durée plafonnée par RECOVERY_MAX_MS ⇒ déclaré incomplet, achats suspendus la durée prévue', async () => {
  const real = globalThis.WebSocket;
  const before = process.env.RECOVERY_MAX_MS;
  process.env.RECOVERY_MAX_MS = '400';
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWS;
  FakeWS.all = [];
  const rpc: RpcCall = async (method, params) => {
    if (method === 'getSignaturesForAddress') {
      return (params[1] as { before?: string }).before
        ? []
        : [
            { signature: 'APRES', slot: 106, err: null },
            ...Array.from({ length: 50 }, (_, k) => ({ signature: `MANQUE${k}`, slot: 103, err: null })),
            { signature: 'AVANT', slot: 100, err: null },
          ];
    }
    await new Promise((r) => setTimeout(r, 200)); // RPC lent : 50 relectures ≫ 400 ms
    return { slot: 103, meta: { err: null, logMessages: ['Program log: Instruction: Buy', tradeLog(8)] } };
  };
  const src = new WebSocketSource(
    { endpoints: ['wss://faux'], gapMs: 300, resumeCooldownMs: 400, silenceTimeoutMs: 60_000, recovery: { rpc, minIntervalMs: 0, concurrency: 1 } },
    silent(),
  );
  const loop = (async () => {
    for await (const _ of src.events()) void _;
  })();
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let live: NodeJS.Timeout | undefined;
  try {
    await wait(50);
    const ws = FakeWS.all[0];
    assert.ok(ws);
    ws.emit(notif('AVANT', 100));
    await wait(1300);
    ws.emit(notif('APRES', 106));
    let i = 0;
    live = setInterval(() => ws.emit(notif(`LIVE${i++}`, 107)), 100);
    await wait(3500); // 2 s de recalage + 400 ms de plafond (+ fin de la relecture en cours)
    assert.equal(src.health.recoveries, 1);
    assert.equal(src.health.incompleteRecoveries, 1, 'rattrapage arrêté au plafond, déclaré incomplet');
    assert.match(src.health.blockReason(Date.now()) ?? '', /rattrapage incomplet/);
  } finally {
    clearInterval(live);
    src.stop();
    await loop;
    (globalThis as { WebSocket: unknown }).WebSocket = real;
    if (before === undefined) delete process.env.RECOVERY_MAX_MS;
    else process.env.RECOVERY_MAX_MS = before;
  }
});
