/**
 * Source pump.fun temps réel : `logsSubscribe` sur le programme pump.fun, via le flux fiable commun (cf. logs-feed :
 * course entre flux, reconnexion, secours Helius, coupures, rattrapage, garde des achats).
 *
 * Ce fichier ne fait que : décoder les logs en événements de marché, les mettre dans une file pour la boucle
 * principale (perte de file détectée), et ajouter un tick d'horloge par seconde.
 *
 * Mesuré le 24/11/2026 : le flux public officiel varie de ~1 s à ~8 s de retard ; Helius ~0,1 s (27/11).
 */
import { PROGRAMS } from '../../config/programs';
import { decodeLogLine, isPlausible, toMarketEvent } from '../2-parser/events';
import type { Logger } from '../6-monitoring/logger';
import type { MarketEvent } from '../types';
import type { BackupGovernor } from './backup-governor';
import type { FeedHealth } from './feed-health';
import { endpointLabel, type FeedRecoveryOptions, LogsFeed, MintSlots, SeenSet } from './logs-feed';
import { AsyncQueue, type MarketSource } from './source';

export { endpointLabel, MintSlots, SeenSet };

export const PUBLIC_WS_ENDPOINT = 'wss://api.mainnet-beta.solana.com';

export interface WsOptions {
  /** Un ou plusieurs wss://… — peuvent contenir une clé API (jamais loggée). */
  endpoints: string[];
  silenceTimeoutMs?: number;
  /** Flux de secours (Helius) : cf. BackupGovernor. */
  backupEndpoints?: string[];
  backupAfterSilenceMs?: number;
  backupHoldMs?: number;
  backupLagMs?: number;
  connectTimeoutMs?: number;
  reconnectMaxMs?: number;
  gapMs?: number;
  resumeCooldownMs?: number;
  incompleteHoldMs?: number;
  maxLagMs?: number;
  recovery?: FeedRecoveryOptions | false;
}

interface LogsNotification {
  method?: string;
  params?: { result?: { context?: { slot?: number }; value?: { signature?: string; err?: unknown; logs?: string[] } } };
  id?: number;
  error?: { message?: string };
}

/** Décode les logs d'une transaction pump.fun : événements vraisemblables + nombre d'invraisemblables écartés. */
export function decodePumpLogs(logs: string[], signature: string | undefined, slot: number | undefined, receivedAt: number): { events: MarketEvent[]; rejected: number } {
  const events: MarketEvent[] = [];
  let rejected = 0;
  for (const line of logs) {
    const ev = decodeLogLine(line);
    if (!ev) continue;
    const me = toMarketEvent(ev, receivedAt, signature, slot);
    if (isPlausible(me, receivedAt)) events.push(me);
    else rejected++;
  }
  return { events, rejected };
}

/** Transforme une notification en événements de marché (exporté pour les tests). */
export function eventsFromNotification(msg: LogsNotification, receivedAt: number): MarketEvent[] {
  if (msg.method !== 'logsNotification') return [];
  const value = msg.params?.result?.value;
  if (!value || value.err) return []; // transaction échouée : ignorée
  return decodePumpLogs(value.logs ?? [], value.signature, msg.params?.result?.context?.slot, receivedAt).events;
}

type Item = { key: string; slot?: number; chainTs?: number; ev: MarketEvent };

export class WebSocketSource implements MarketSource {
  readonly name: string;
  readonly feed: LogsFeed<Item>;
  private readonly queue = new AsyncQueue<MarketEvent>(100_000, (_lost, total) => this.onQueueDrop(total));
  private clock?: NodeJS.Timeout;
  private lastDropLog = 0;
  private dropsSinceLog = 0;

  constructor(
    o: WsOptions,
    private readonly log: Logger,
  ) {
    // 0 WebSocket accepté si un gRPC est configuré (LogsFeed refuse s'il n'y a ni l'un ni l'autre)
    const toItems = (events: MarketEvent[]): Item[] =>
      events.flatMap((ev) => (ev.kind === 'tick' ? [] : [{ key: ev.mint, slot: ev.slot, chainTs: ev.chainTs, ev }]));
    this.feed = new LogsFeed<Item>(
      {
        ...o,
        label: 'pump.fun',
        program: PROGRAMS.pumpFun,
        decode: (logs, sig, slot, t) => {
          const r = decodePumpLogs(logs, sig, slot, t);
          return { items: toItems(r.events), rejected: r.rejected };
        },
        onLive: (items) => {
          for (const i of items) this.queue.push(i.ev);
        },
        // rattrapés : marqués ; plus anciens que l'état connu ⇒ MarketState les compte sans faire reculer la courbe
        onRecovered: (items) => {
          for (const i of items) this.queue.push({ ...i.ev, recovered: true } as MarketEvent);
        },
      },
      log,
    );
    this.name = `websocket (${this.feed.name})`;
  }

  get stats(): LogsFeed<Item>['stats'] {
    return this.feed.stats;
  }
  /** Santé du flux : `blockReason()` dit si les achats doivent être suspendus. */
  get health(): FeedHealth {
    return this.feed.health;
  }
  get governor(): BackupGovernor {
    return this.feed.governor;
  }
  get backup(): { active: boolean; activations: number; activeMs: number; summary: string } {
    const g = this.feed.governor;
    return { active: g.active, activations: g.activations, activeMs: g.activeMs, summary: g.summary() };
  }

  stop(): void {
    if (this.clock) clearInterval(this.clock);
    this.feed.stop();
    this.queue.close();
  }

  async *events(): AsyncGenerator<MarketEvent> {
    this.feed.start();
    this.clock = setInterval(() => this.queue.push({ kind: 'tick', ts: Date.now() }), 1000);
    for (;;) {
      const r = await this.queue.next();
      if (r.done) return;
      yield r.value;
    }
  }

  private onQueueDrop(total: number): void {
    const t = Date.now();
    this.feed.health.dropped(t);
    this.dropsSinceLog++;
    if (t - this.lastDropLog >= 10_000) {
      this.log.error(`FILE SATURÉE : ${this.dropsSinceLog} événement(s) perdu(s) (total ${total}) — le bot ne suit plus le flux, achats suspendus`);
      this.lastDropLog = t;
      this.dropsSinceLog = 0;
    }
  }
}
