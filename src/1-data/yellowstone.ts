/**
 * Flux temps réel Yellowstone gRPC (Geyser), prêt à brancher.
 *
 *  - filtre serveur : transactions touchant pump.fun, failed=false, vote=false
 *  - engagement PROCESSED
 *  - keep-alive : ping toutes les 10 s + keepalive HTTP/2 du canal
 *  - reconnexion avec backoff exponentiel (remis à zéro après 60 s de connexion stable)
 *
 * Le client est chargé à la demande :  npm i @triton-one/yellowstone-grpc
 * (le mode simulation n'en a pas besoin).
 */
import { PROGRAMS } from '../../config/programs';
import { decodeLogLine, isPlausible, toMarketEvent } from '../2-parser/events';
import type { Logger } from '../6-monitoring/logger';
import { base58 } from '../shared/base58';
import type { MarketEvent } from '../types';
import { AsyncQueue, type MarketSource, sleep } from './source';

export interface GrpcOptions {
  endpoint: string;
  /** x-token : jamais loggé. */
  token?: string;
  pingEveryMs?: number;
}

/* Frontière non typée : le paquet est optionnel. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export class YellowstoneSource implements MarketSource {
  readonly name = 'yellowstone-grpc';
  readonly stats = { updates: 0, decoded: 0, reconnects: 0 };
  private readonly queue = new AsyncQueue<MarketEvent>();
  private stopped = false;
  private stream: Any;
  private clock?: NodeJS.Timeout;

  constructor(
    private readonly o: GrpcOptions,
    private readonly log: Logger,
  ) {}

  stop(): void {
    this.stopped = true;
    if (this.clock) clearInterval(this.clock);
    try {
      this.stream?.end?.();
      this.stream?.cancel?.();
    } catch {
      /* déjà fermé */
    }
    this.queue.close();
  }

  async *events(): AsyncGenerator<MarketEvent> {
    if (!this.o.endpoint) throw new Error('GRPC_ENDPOINT vide : renseigne-le dans .env (voir .env.example)');
    void this.connectLoop();
    this.clock = setInterval(() => this.queue.push({ kind: 'tick', ts: Date.now() }), 1000);
    for (;;) {
      const r = await this.queue.next();
      if (r.done) return;
      yield r.value;
    }
  }

  private async connectLoop(): Promise<void> {
    let attempt = 0;
    while (!this.stopped) {
      const since = Date.now();
      try {
        await this.subscribeOnce();
      } catch (err) {
        this.log.warn('flux gRPC interrompu', { err: err instanceof Error ? err.message : String(err) });
      }
      if (this.stopped) return;
      if (Date.now() - since > 60_000) attempt = 0;
      const delay = Math.min(30_000, 500 * 2 ** attempt++);
      this.stats.reconnects++;
      this.log.info(`reconnexion dans ${delay} ms`);
      await sleep(delay);
    }
  }

  private request(commitment: number) {
    return {
      accounts: {},
      slots: {},
      transactions: {
        pumpfun: { vote: false, failed: false, accountInclude: [PROGRAMS.pumpFun], accountExclude: [], accountRequired: [] },
      },
      transactionsStatus: {},
      blocks: {},
      blocksMeta: {},
      entry: {},
      accountsDataSlice: [],
      commitment,
    };
  }

  private async subscribeOnce(): Promise<void> {
    const pkg = '@triton-one/yellowstone-grpc';
    let mod: Any;
    try {
      mod = await import(pkg);
    } catch {
      this.stop();
      throw new Error('client gRPC absent : lance `npm i @triton-one/yellowstone-grpc`');
    }
    const Client = mod.default?.default ?? mod.default;
    const req = this.request(mod.CommitmentLevel?.PROCESSED ?? 0);
    const client = new Client(this.o.endpoint, this.o.token, {
      'grpc.max_receive_message_length': 64 * 1024 * 1024,
      'grpc.keepalive_time_ms': 15_000,
      'grpc.keepalive_timeout_ms': 5_000,
      'grpc.keepalive_permit_without_calls': 1,
    });
    if (typeof client.connect === 'function') await client.connect();
    const stream = await client.subscribe();
    this.stream = stream;

    await new Promise<void>((resolve, reject) => {
      let id = 1;
      // on renvoie la requête complète avec le ping : les filtres restent identiques
      const ping = setInterval(() => stream.write({ ...req, ping: { id: id++ } }, () => undefined), this.o.pingEveryMs ?? 10_000);
      const finish = (err?: unknown) => {
        clearInterval(ping);
        if (err) reject(err);
        else resolve();
      };
      stream.on('data', (u: Any) => this.onUpdate(u));
      stream.on('error', finish);
      stream.on('end', () => finish());
      stream.on('close', () => finish());
      stream.write(req, (err: unknown) => {
        if (err) finish(err);
        else this.log.info('abonné à pump.fun (PROCESSED, failed=false)');
      });
    });
  }

  private onUpdate(u: Any): void {
    this.stats.updates++;
    const tx = u?.transaction?.transaction;
    if (!tx) return; // pong, slot…
    const ts = Date.now();
    const sig: string | undefined = tx.signature ? base58(tx.signature as Uint8Array) : undefined;
    for (const line of (tx.meta?.logMessages ?? []) as string[]) {
      const ev = decodeLogLine(line);
      if (!ev) continue;
      const me = toMarketEvent(ev, ts, sig);
      if (!isPlausible(me, ts)) continue;
      this.stats.decoded++;
      this.queue.push(me);
    }
  }
}
