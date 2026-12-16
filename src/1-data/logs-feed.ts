/**
 * Flux `logsSubscribe` FIABLE, commun aux deux bots (pump.fun et PumpSwap) — même code, mêmes protections.
 *
 *  - COURSE ENTRE FLUX : plusieurs points d'accès en même temps ; chaque transaction est gardée à la première copie
 *    reçue (déduplication stricte par signature), le bot avance à la vitesse du flux le plus rapide.
 *  - CONNEXIONS : connexion + abonnement confirmé en WS_CONNECT_TIMEOUT_MS (10 s) au plus ; chien de garde
 *    WS_SILENCE_TIMEOUT_MS (15 s) vérifié chaque seconde ; reconnexion 0,5 s, 1 s, 2 s… plafonnée à
 *    WS_RECONNECT_MAX_MS (10 s), ±20 % d'aléa, remise à zéro après 30 s de connexion saine ; UNE boucle par point
 *    d'accès (jamais deux connexions Helius de secours en même temps).
 *  - SECOURS HELIUS INTELLIGENT (cf. BackupGovernor) : branché si les flux gratuits se taisent, traînent, décrochent
 *    souvent ou sont tous déconnectés ; débranché quand ils vont bien ; jamais au-delà des plafonds jour / mois.
 *    Tout octet reçu d'Helius (principal ou secours) est compté.
 *  - COUPURE de TOUS les flux (FEED_GAP_MS, 3 s) ⇒ achats suspendus (FeedHealth), puis RATTRAPAGE complet du trou
 *    (cf. gap-recovery) entre la dernière signature reçue avant et la première reçue après, par lots, reprenable,
 *    sous budget ; RPC Helius de préférence, RPC public en repli.
 *  - Événements rattrapés plus anciens que l'état déjà connu de leur clé (token / pool) : signalés `stale` au
 *    consommateur, qui les compte sans laisser reculer l'état (chaque événement porte l'état APRÈS lui).
 *  - QUALITÉ : retards (statistiques p50 / p90 / p99), doublons, événements invraisemblables, alertes budget.
 */
import { BackupGovernor } from './backup-governor';
import { FeedHealth } from './feed-health';
import { LagWatch } from './lag-watch';
import { BudgetExhausted, type GapWindow, httpRpc, RecoveryJob, type RpcCall } from './gap-recovery';
import { type GrpcConnector, type GrpcEndpoint, type GrpcStream, grpcEndpoints, grpcLabel, pingRequest, subscribeRequest, toLogsNotification, yellowstoneConnector } from './grpc-source';
import { sleep } from './source';
import { rpcFetch } from '../shared/rpc-failover';
import { env } from '../shared/env';
import type { Logger } from '../6-monitoring/logger';

export interface DecodedItem {
  /** Clé d'état : mint (pump.fun) ou pool (PumpSwap). */
  key: string;
  slot?: number;
  /** Heure du bloc (ms, précision 1 s). */
  chainTs?: number;
}

export interface FeedRecoveryOptions {
  /** Adresse du RPC (peut contenir une clé, jamais loggée). `url` est accepté comme synonyme. */
  rpcUrl?: string;
  url?: string;
  /** true : RPC Helius, 1 crédit par requête compté dans les plafonds ; repli sur `publicUrl` au-delà. */
  helius?: boolean;
  publicUrl?: string;
  rpc?: RpcCall;
  maxTx?: number;
  minIntervalMs?: number;
  rps?: number;
  concurrency?: number;
  timeoutMs?: number;
  /** Crédits Helius au plus par rattrapage. */
  maxCredits?: number;
}

export interface LogsFeedOptions<T extends DecodedItem> {
  /** Nom du flux dans les journaux et le fichier de crédits (« pump.fun », « PumpSwap »). */
  label: string;
  program: string;
  endpoints: string[];
  backupEndpoints?: string[];
  /** Flux gRPC Yellowstone en course avec les WebSockets (défaut : GRPC_ENDPOINT du .env ; [] = aucun). */
  grpcEndpoints?: GrpcEndpoint[];
  /** Ouverture d'un flux gRPC (défaut : client officiel Yellowstone ; remplacé dans les tests). */
  grpcConnector?: GrpcConnector;
  /** Décode les logs d'une transaction réussie : événements vraisemblables + nombre d'invraisemblables écartés. */
  decode: (logs: string[], signature: string | undefined, slot: number | undefined, receivedAt: number) => { items: T[]; rejected: number };
  /** Événements live (première copie reçue), dans l'ordre d'arrivée. */
  onLive: (items: T[], receivedAt: number) => void;
  /** Événements rattrapés, dans l'ordre de la chaîne ; `stale[i]` = plus ancien que l'état déjà connu de sa clé. */
  onRecovered: (items: T[], stale: boolean[], receivedAt: number) => void;
  silenceTimeoutMs?: number;
  connectTimeoutMs?: number;
  reconnectMaxMs?: number;
  gapMs?: number;
  resumeCooldownMs?: number;
  incompleteHoldMs?: number;
  maxLagMs?: number;
  backupAfterSilenceMs?: number;
  backupHoldMs?: number;
  backupLagMs?: number;
  recovery?: FeedRecoveryOptions | false;
  governor?: BackupGovernor;
}

/** Nom d'affichage d'un point d'accès, sans clé API. */
export function endpointLabel(url: string): string {
  try {
    const u = new URL(url);
    for (const k of ['api-key', 'api_key', 'apikey', 'token', 'x-token']) if (u.searchParams.has(k)) u.searchParams.set(k, '***');
    return u.host + (u.search ? decodeURIComponent(u.search) : '');
  } catch {
    return 'flux';
  }
}

const isHelius = (url: string): boolean => /helius-rpc\.com/i.test(url);

/** Pilote du secours et des crédits Helius, réglé par le .env (plafonds jour et mois communs à tous les processus). */
export function heliusGovernor(label: string, o: { silenceMs?: number; holdMs?: number; lagMs?: number } = {}): BackupGovernor {
  return new BackupGovernor({
    label,
    silenceMs: o.silenceMs ?? env.num('HELIUS_BACKUP_SILENCE_MS', 5000),
    // 04/12 : 90 s saines suffisent pour débrancher (120 s gardaient Helius ~30 min sur un gRPC sain à 23h le 03/12)
    holdMs: o.holdMs ?? env.num('HELIUS_BACKUP_HOLD_MS', 90_000),
    lagMs: o.lagMs ?? env.num('HELIUS_BACKUP_LAG_MS', 3000),
    // 04/12 : le retard doit durer 15 s (et non 5 s) : les pics isolés du gRPC (une fenêtre à 4,9 s) ne branchent plus
    // Helius ; silence, coupure et instabilité le branchent toujours tout de suite. Les achats sont de toute façon
    // suspendus par la santé du flux si le retard est anormal.
    lagForMs: env.num('HELIUS_BACKUP_LAG_FOR_MS', 15_000),
    dailyCredits: env.num('HELIUS_DAILY_CREDITS', 33_000),
    // part réservée à ce flux : HELIUS_DAILY_CREDITS_PUMPFUN, HELIUS_DAILY_CREDITS_PUMPSWAP (0 = pas de sous-plafond)
    labelDailyCredits: env.num(`HELIUS_DAILY_CREDITS_${label.toUpperCase().replace(/[^A-Z0-9]/g, '')}`, 0),
    // offre Developer (49 $/mois) : 10 M crédits ; arrêt à 95 % pour ne jamais payer de dépassement par accident
    monthlyCredits: env.num('HELIUS_MONTHLY_CREDITS', 10_000_000),
    cycleDay: env.num('HELIUS_CYCLE_DAY', 1),
    monthlyStopPct: env.num('HELIUS_MONTHLY_STOP_PCT', 95),
    // le stock du mois doit durer au moins HELIUS_MIN_DAYS jours (répartition adaptative, 0 = désactivé)
    minDays: env.num('HELIUS_MIN_DAYS', 0),
    usageDir: env.str('LOG_DIR', 'logs'),
  });
}

/** Ensemble borné « déjà vu » (les plus anciennes signatures sont oubliées). */
export class SeenSet {
  private readonly items = new Set<string>();
  constructor(private readonly max = 200_000) {}
  has(key: string): boolean {
    return this.items.has(key);
  }
  /** true si c'est la première fois qu'on voit cette clé. */
  first(key: string): boolean {
    if (this.items.has(key)) return false;
    this.items.add(key);
    if (this.items.size > this.max) {
      const oldest = this.items.values().next().value;
      if (oldest !== undefined) this.items.delete(oldest);
    }
    return true;
  }
}

/** Dernier slot livré par clé (token / pool) : un événement rattrapé plus ancien est signalé `stale`. */
export class MintSlots {
  private readonly last = new Map<string, number>();
  constructor(private readonly max = 200_000) {}
  note(key: string, slot: number | undefined): void {
    if (slot === undefined) return;
    const prev = this.last.get(key);
    if (prev !== undefined && prev >= slot) return;
    this.last.delete(key);
    this.last.set(key, slot);
    if (this.last.size > this.max) {
      const oldest = this.last.keys().next().value;
      if (oldest !== undefined) this.last.delete(oldest);
    }
  }
  fresh(key: string, slot: number | undefined): boolean {
    const prev = this.last.get(key);
    return prev === undefined || slot === undefined || slot >= prev;
  }
}

function closeStream(st: GrpcStream): void {
  try {
    st.cancel?.();
    st.end?.();
    st.destroy?.();
  } catch {
    /* déjà fermé */
  }
}

const jitter = (ms: number): number => Math.round(ms * (0.8 + Math.random() * 0.4));
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface LogsNotification {
  method?: string;
  params?: { result?: { context?: { slot?: number }; value?: { signature?: string; err?: unknown; logs?: string[] } } };
  id?: number;
  error?: { message?: string };
}

export class LogsFeed<T extends DecodedItem> {
  /** Par point d'accès : notifications reçues, arrivées premières, reconnexions. */
  readonly stats: Record<string, { received: number; first: number; reconnects: number }> = {};
  readonly health: FeedHealth;
  readonly governor: BackupGovernor;
  /** 05/12 : flux principal qui arrive mais en retard (incident du 04/12, 20h40-21h42) → reconnexion (cf. lag-watch.ts). */
  readonly lagWatch = new LagWatch({
    lagMs: env.num('GRPC_LAG_RECONNECT_MS', 15_000),
    forMs: env.num('GRPC_LAG_RECONNECT_FOR_MS', 30_000),
    hardLagMs: env.num('GRPC_LAG_HARD_MS', 60_000),
    hardForMs: env.num('GRPC_LAG_HARD_FOR_MS', 60_000),
    slotLead: env.num('GRPC_LAG_SLOT_LEAD', 25),
    backupFreshMs: 5_000,
    cooldownMs: env.num('GRPC_LAG_COOLDOWN_MS', 300_000),
  });
  private readonly seen = new SeenSet();
  private readonly keySlots = new MintSlots();
  private readonly sockets = new Set<WebSocket>();
  private readonly backupSockets = new Set<WebSocket>();
  private readonly subscribed = new Set<WebSocket>();
  private readonly grpc: GrpcEndpoint[];
  /** Flux gRPC ouverts → leur fin propre (stop() les termine tous, chiens de garde compris). */
  private readonly grpcStreams = new Map<GrpcStream, () => void>();
  /** Flux gRPC abonnés en ce moment (comptent comme flux principaux). */
  private grpcLive = 0;
  private backupLoopRunning = false;
  private stopped = false;
  private supervisor?: NodeJS.Timeout;
  private lastMessageAt = 0;
  private lastSlot = 0;
  private lastSig?: string;
  private gapFrom?: { slot: number; sig?: string };
  private readonly pendingGaps: GapWindow[] = [];
  private recoveryRunning = false;
  private readonly rpc?: RpcCall;
  private readonly publicRpc?: RpcCall;
  private readonly rpcIsHelius: boolean = false;
  private recoveryCredits = 0;
  private lastAlertCheck = 0;
  /** Événements rattrapés plus anciens que l'état connu (comptés, l'état récent est gardé). */
  staleRecovered = 0;

  constructor(
    private readonly o: LogsFeedOptions<T>,
    private readonly log: Logger,
  ) {
    this.grpc = o.grpcEndpoints ?? grpcEndpoints();
    if (o.endpoints.length === 0 && this.grpc.length === 0) throw new Error('aucun point d’accès WebSocket ni gRPC');
    for (const url of [...o.endpoints, ...(o.backupEndpoints ?? [])]) this.stats[endpointLabel(url)] = { received: 0, first: 0, reconnects: 0 };
    for (const ep of this.grpc) this.stats[grpcLabel(ep)] = { received: 0, first: 0, reconnects: 0 };
    this.governor = o.governor ?? heliusGovernor(o.label, { silenceMs: o.backupAfterSilenceMs, holdMs: o.backupHoldMs, lagMs: o.backupLagMs });
    this.health = new FeedHealth({
      gapMs: o.gapMs ?? env.num('FEED_GAP_MS', 3000),
      cooldownMs: o.resumeCooldownMs ?? env.num('FEED_RESUME_COOLDOWN_MS', 60_000),
      incompleteHoldMs: o.incompleteHoldMs ?? env.num('FEED_INCOMPLETE_HOLD_MS', 600_000),
      maxLagMs: o.maxLagMs ?? env.num('FEED_MAX_LAG_MS', 5000),
    });
    const r = o.recovery;
    if (r !== false && env.bool('RECOVERY', true)) {
      const url = r?.rpcUrl ?? r?.url;
      if (r?.rpc) this.rpc = r.rpc;
      else if (url && r?.helius) {
        this.rpcIsHelius = true;
        this.rpc = httpRpc(url);
        if (r.publicUrl) this.publicRpc = httpRpc(r.publicUrl, 10_000, rpcFetch());
      } else if (url) this.rpc = httpRpc(url, 10_000, rpcFetch());
    }
  }

  get name(): string {
    return [...this.o.endpoints.map(endpointLabel), ...this.grpc.map(grpcLabel)].join(' + ');
  }

  /** Signature déjà livrée (live ou rattrapage). */
  seenSignature(sig: string): boolean {
    return this.seen.has(sig);
  }

  start(): void {
    if (this.o.endpoints.length && typeof WebSocket === 'undefined') throw new Error('WebSocket natif absent : il faut Node.js ≥ 22');
    for (const url of this.o.endpoints) void this.connectLoop(url);
    for (const ep of this.grpc) void this.connectLoop(ep);
    this.supervisor = setInterval(() => this.supervise(), 1000);
  }

  stop(): void {
    this.stopped = true;
    if (this.supervisor) clearInterval(this.supervisor);
    this.governor.close();
    for (const ws of this.sockets) ws.close();
    for (const [st, finish] of [...this.grpcStreams]) {
      finish();
      closeStream(st);
    }
  }

  /** Chaque seconde : coupure, état des achats, budget, secours Helius. */
  private supervise(): void {
    const t = Date.now();
    const h = this.health;
    if (h.checkSilence(t, this.lastMessageAt)) {
      this.gapFrom = { slot: this.lastSlot, sig: this.lastSig };
      this.log.warn(`FLUX COUPÉ (${this.o.label}) : aucun message d'aucun flux depuis ${((t - this.lastMessageAt) / 1000).toFixed(1)} s`, { dernierSlot: this.lastSlot || null });
    }
    const tr = h.transition(t);
    if (tr?.kind === 'blocked') this.log.warn(`ACHATS SUSPENDUS (${this.o.label}) : ${tr.reason}`);
    else if (tr?.kind === 'changed') this.log.info(`achats toujours suspendus (${this.o.label}) : ${tr.reason}`);
    else if (tr?.kind === 'resumed') this.log.info(`REPRISE NORMALE (${this.o.label}) : flux à jour et complet — achats réautorisés`, { bilan: h.summary() });
    if (t - this.lastAlertCheck >= 10_000) {
      this.lastAlertCheck = t;
      for (const a of this.governor.alerts()) this.log.warn(a, { detail: this.governor.summary() });
    }
    if (this.o.backupEndpoints?.length) this.superviseBackup();
  }

  private superviseBackup(): void {
    const g = this.governor;
    g.primariesConnected([...this.subscribed].filter((ws) => !this.backupSockets.has(ws)).length + this.grpcLive);
    const r = g.tick();
    if (r === 'on') {
      this.log.warn(`SECOURS HELIUS BRANCHÉ (${this.o.label}) : ${g.lastReason}`);
      if (!this.backupLoopRunning) for (const url of this.o.backupEndpoints ?? []) void this.connectLoop(url, true);
    } else if (r === 'off') {
      this.log.info(g.budgetBlocked ? `plafond de crédits Helius atteint : secours débranché (${g.summary()})` : `flux principaux rétablis : secours débranché (${g.summary()})`);
      for (const ws of this.backupSockets) ws.close();
    }
  }

  private async connectLoop(target: string | GrpcEndpoint, isBackup = false): Promise<void> {
    const label = typeof target === 'string' ? endpointLabel(target) : grpcLabel(target);
    if (isBackup) this.backupLoopRunning = true;
    const maxDelay = this.o.reconnectMaxMs ?? env.num('WS_RECONNECT_MAX_MS', 10_000);
    let attempt = 0;
    try {
      while (!this.stopped && (!isBackup || this.governor.active)) {
        let healthyMs = 0;
        try {
          healthyMs = typeof target === 'string' ? await this.connectOnce(target, label, isBackup) : await this.connectOnceGrpc(target, label);
        } catch (err) {
          healthyMs = (err as { healthyMs?: number }).healthyMs ?? 0;
          this.log.warn(`${label} interrompu`, { err: errText(err) });
        }
        if (!isBackup) this.governor.primaryDropped();
        if (this.stopped || (isBackup && !this.governor.active)) return;
        if (healthyMs >= 30_000) attempt = 0;
        const delay = jitter(Math.min(maxDelay, 500 * 2 ** attempt++));
        const s = this.stats[label];
        if (s) s.reconnects++;
        this.log.info(`${label} : reconnexion dans ${delay} ms`);
        await sleep(delay);
      }
    } finally {
      if (isBackup) this.backupLoopRunning = false;
    }
  }

  /** Une connexion, jusqu'à sa fin. Résout avec la durée pendant laquelle elle a été abonnée (ms). */
  private connectOnce(url: string, label: string, isBackup: boolean): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(url);
      const metered = isHelius(url);
      this.sockets.add(ws);
      if (isBackup) this.backupSockets.add(ws);
      const opened = Date.now();
      let last = opened;
      let subscribedAt = 0;
      const silenceMs = this.o.silenceTimeoutMs ?? env.num('WS_SILENCE_TIMEOUT_MS', 15_000);
      const connectMs = this.o.connectTimeoutMs ?? env.num('WS_CONNECT_TIMEOUT_MS', 10_000);
      let finished = false;
      const done = (err?: Error) => {
        if (finished) return;
        finished = true;
        clearInterval(watchdog);
        this.sockets.delete(ws);
        this.backupSockets.delete(ws);
        this.subscribed.delete(ws);
        try {
          ws.close(); // sinon une connexion « fantôme » continue d'envoyer des doublons
        } catch {
          /* déjà fermée */
        }
        const healthy = subscribedAt ? Date.now() - subscribedAt : 0;
        if (err) reject(Object.assign(err, { healthyMs: healthy }));
        else resolve(healthy);
      };
      const watchdog = setInterval(() => {
        const t = Date.now();
        if (!subscribedAt && t - opened > connectMs) return done(new Error(`connexion + abonnement non obtenus en ${(connectMs / 1000).toFixed(0)} s`));
        if (t - last > silenceMs) {
          this.log.warn(`${label} : aucun message depuis ${(silenceMs / 1000).toFixed(0)} s, connexion considérée morte`);
          done(new Error('silence'));
        }
      }, 1_000);

      ws.addEventListener('open', () => {
        this.log.info(`connecté à ${label}`);
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'logsSubscribe', params: [{ mentions: [this.o.program] }, { commitment: 'processed' }] }));
      });
      ws.addEventListener('message', (m) => {
        if (finished) return;
        const raw = String(m.data);
        last = Date.now();
        if (metered) this.governor.backupBytes(raw.length); // Helius facture au volume, principal OU secours
        let msg: LogsNotification;
        try {
          msg = JSON.parse(raw) as LogsNotification;
        } catch {
          return;
        }
        if (msg.id === 1) {
          if (msg.error) return done(new Error(`abonnement refusé : ${msg.error.message ?? 'inconnu'}`));
          subscribedAt = Date.now();
          this.subscribed.add(ws);
          this.log.info(`${label} : abonné aux logs ${this.o.label} (processed)${isBackup ? ' — secours' : ''}`);
          return;
        }
        if (msg.method !== 'logsNotification') return;
        this.onMessage(msg, last, label, isBackup);
      });
      ws.addEventListener('error', () => done(new Error('erreur WebSocket')));
      ws.addEventListener('close', (ev) => done(ev.code === 1000 || this.stopped ? undefined : new Error(`fermé (code ${ev.code})`)));
    });
  }

  /** Un flux gRPC, jusqu'à sa fin (mêmes délais et chien de garde que les WebSockets). Résout avec sa durée abonnée. */
  private async connectOnceGrpc(ep: GrpcEndpoint, label: string): Promise<number> {
    const connectMs = this.o.connectTimeoutMs ?? env.num('WS_CONNECT_TIMEOUT_MS', 10_000);
    const silenceMs = this.o.silenceTimeoutMs ?? env.num('WS_SILENCE_TIMEOUT_MS', 15_000);
    const pingMs = env.num('GRPC_PING_MS', 10_000);
    const connector = this.o.grpcConnector ?? yellowstoneConnector;
    let timer: NodeJS.Timeout | undefined;
    const stream = await Promise.race([
      connector(ep),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(`connexion gRPC non obtenue en ${(connectMs / 1000).toFixed(0)} s`)), connectMs);
      }),
    ]).finally(() => clearTimeout(timer));
    this.log.info(`connecté à ${label}`);
    return new Promise<number>((resolve, reject) => {
      const opened = Date.now();
      let last = opened;
      let lastTx = 0;
      let subscribedAt = 0;
      let pingId = 0;
      let finished = false;
      const done = (err?: Error) => {
        if (finished) return;
        finished = true;
        clearInterval(watchdog);
        clearInterval(pinger);
        if (subscribedAt) this.grpcLive--;
        this.grpcStreams.delete(stream);
        closeStream(stream);
        const healthy = subscribedAt ? Date.now() - subscribedAt : 0;
        if (err) reject(Object.assign(err, { healthyMs: healthy }));
        else resolve(healthy);
      };
      const send = (req: unknown) => {
        try {
          stream.write(req, (err) => err && done(new Error(`envoi gRPC refusé : ${err.message}`)));
        } catch (err) {
          done(new Error(`envoi gRPC impossible : ${errText(err)}`));
        }
      };
      const watchdog = setInterval(() => {
        const t = Date.now();
        if (!subscribedAt && t - opened > connectMs) return done(new Error(`abonnement gRPC non confirmé en ${(connectMs / 1000).toFixed(0)} s`));
        if (t - last > silenceMs) {
          this.log.warn(`${label} : aucun message depuis ${(silenceMs / 1000).toFixed(0)} s, flux considéré mort`);
          done(new Error('silence'));
        } else if (subscribedAt && t - Math.max(lastTx, subscribedAt) > silenceMs) {
          // 03/12 : flux « zombie » — le serveur répond aux pings mais n'envoie plus aucune transaction (programmes à
          // des centaines de tx/s) : sans ce contrôle, le flux n'était jamais reconnecté (Helius restait branché).
          this.log.warn(`${label} : pings reçus mais aucune transaction depuis ${(silenceMs / 1000).toFixed(0)} s, flux reconnecté`);
          done(new Error('aucune transaction'));
        } else if (subscribedAt) {
          const why = this.lagWatch.check(t);
          if (why) {
            this.log.warn(`${label} : FLUX EN RETARD (${why}), flux reconnecté`);
            done(new Error('flux en retard'));
          }
        }
      }, 1_000);
      const pinger = setInterval(() => send(pingRequest(++pingId)), pingMs);
      this.grpcStreams.set(stream, () => done());
      stream.on('data', (u) => {
        if (finished) return;
        last = Date.now();
        if (!subscribedAt) {
          // premier message (pong ou transaction) : l'abonnement est actif
          subscribedAt = last;
          this.grpcLive++;
          this.lagWatch.reset();
          this.log.info(`${label} : abonné aux transactions ${this.o.label} (processed)`);
        }
        const n = toLogsNotification(u);
        if (n) {
          lastTx = last;
          this.onMessage(n, last, label, false);
        }
      });
      stream.on('error', (e) => done(new Error(`erreur gRPC : ${e.message}`)));
      stream.on('end', () => done(this.stopped ? undefined : new Error('flux gRPC terminé par le serveur')));
      stream.on('close', () => done(this.stopped ? undefined : new Error('flux gRPC fermé')));
      send(subscribeRequest(this.o.program));
      send(pingRequest(++pingId)); // le pong confirme l'abonnement même s'il n'y a pas encore de transaction
    });
  }

  private onMessage(msg: LogsNotification, t: number, label: string, isBackup: boolean): void {
    const s = this.stats[label];
    if (s) s.received++;
    const v = msg.params?.result?.value;
    const slot = msg.params?.result?.context?.slot;
    const sig = v?.signature;
    // fin de coupure : le trou s'étend de la dernière signature d'avant à CELLE-CI
    this.lastMessageAt = t;
    const gapMs = this.health.received(t);
    if (gapMs !== null) this.onGapEnd(gapMs, slot, sig);
    if (slot !== undefined && slot > this.lastSlot) this.lastSlot = slot;
    if (sig) this.lastSig = sig;
    if (!v || v.err || !v.logs) return; // transaction échouée : ignorée
    const { items, rejected } = this.o.decode(v.logs, sig, slot, t);
    if (!isBackup) {
      const ch = items.find((e) => e.chainTs !== undefined);
      const primaryLag = ch?.chainTs !== undefined ? t - ch.chainTs - 500 : undefined; // heure du bloc arrondie à la seconde
      this.governor.primary(primaryLag);
      this.lagWatch.primary(t, primaryLag, slot);
    } else this.lagWatch.backupSlot(t, slot);
    if (sig && !this.seen.first(sig)) {
      this.health.duplicate();
      return; // déjà reçu par un flux plus rapide
    }
    if (s) s.first++;
    this.health.decoded(t, items.length, rejected);
    for (const e of items) {
      this.keySlots.note(e.key, e.slot);
      if (e.chainTs !== undefined) this.health.lag(t, t - e.chainTs - 500); // heure du bloc arrondie à la seconde
    }
    if (items.length) this.o.onLive(items, t);
  }

  private onGapEnd(gapMs: number, slot: number | undefined, sig: string | undefined): void {
    const from = this.gapFrom;
    this.log.warn(`FLUX RÉTABLI (${this.o.label}) après ${(gapMs / 1000).toFixed(1)} s de coupure`, { slotAvant: from?.slot ?? null, slotApres: slot ?? null });
    if (!this.rpc) {
      this.log.warn('rattrapage désactivé : les événements de la coupure sont perdus (achats suspendus pendant la stabilisation)');
      return;
    }
    if (!from?.slot) return;
    // 2 s pour que la reprise soit confirmée côté RPC, puis relecture exacte : après `from.sig`, avant `sig`
    setTimeout(() => this.queueRecovery({ fromSlot: from.slot, toSlot: Math.max(slot ?? 0, from.slot), untilSig: from.sig, beforeSig: sig }), 2000).unref();
  }

  private queueRecovery(gap: GapWindow): void {
    if (this.stopped) return;
    this.pendingGaps.push(gap);
    if (!this.recoveryRunning) void this.runRecovery();
  }

  /** Budget d'une requête Helius : plafonds jour / mois + plafond par rattrapage ; compté si accepté. */
  private heliusBudget = (n: number): boolean => {
    const max = (this.o.recovery || {}).maxCredits ?? env.num('RECOVERY_MAX_CREDITS', 50_000);
    if (this.recoveryCredits + n > max || this.governor.wouldExceed(n)) return false;
    this.recoveryCredits += n;
    this.governor.rpcCredits(n);
    return true;
  };

  private async runRecovery(): Promise<void> {
    this.recoveryRunning = true;
    try {
      while (this.pendingGaps.length && !this.stopped) {
        const gap = this.pendingGaps.shift()!;
        await this.recoverOne(gap);
      }
    } finally {
      this.recoveryRunning = false;
    }
  }

  private async recoverOne(gap: GapWindow): Promise<void> {
    const r = this.o.recovery || {};
    this.health.recoveryStarted();
    this.recoveryCredits = 0;
    let useHelius = this.rpcIsHelius && !this.governor.wouldExceed(100);
    let rpc = this.rpcIsHelius && !useHelius ? this.publicRpc : this.rpc;
    const limits = () => ({
      maxTx: r.maxTx ?? (env.str('RECOVERY_MAX_TX') ? env.num('RECOVERY_MAX_TX', 0) : undefined),
      // Helius Developer : 50 requêtes/s par compte ⇒ 30/s ici (marge pour les autres usages) ; public : ~3/s
      rps: r.rps ?? (r.minIntervalMs !== undefined ? undefined : env.num('RECOVERY_RPS', useHelius ? 30 : 3)),
      minIntervalMs: r.minIntervalMs,
      concurrency: r.concurrency ?? env.num('RECOVERY_CONCURRENCY', useHelius ? 8 : 1),
      timeoutMs: r.timeoutMs ?? env.num('RECOVERY_TIMEOUT_MS', 600_000),
    });
    const t0 = Date.now();
    let recovered = 0;
    let dup = 0;
    let stale = 0;
    const deliver = (batch: Array<{ params: { result: { context: { slot: number }; value: { signature: string; logs: string[] } } } }>) => {
      const t = Date.now();
      const items: T[] = [];
      const flags: boolean[] = [];
      for (const n of batch) {
        const { signature, logs } = n.params.result.value;
        if (!this.seen.first(signature)) {
          dup++; // arrivée entre-temps par un flux
          continue;
        }
        for (const e of this.o.decode(logs, signature, n.params.result.context.slot, t).items) {
          const old = !this.keySlots.fresh(e.key, e.slot);
          if (old) stale++;
          else this.keySlots.note(e.key, e.slot);
          items.push(e);
          flags.push(old);
        }
      }
      recovered += items.length;
      if (items.length) this.o.onRecovered(items, flags, t);
    };
    const via = () => (rpc === this.publicRpc || !this.rpcIsHelius ? 'RPC de repli (public ou RPC_URL)' : 'RPC Helius');
    if (!rpc) {
      this.health.recoveryEnded(Date.now(), { signatures: 0, recovered: 0, alreadySeen: 0, missed: 0, stale: 0, complete: false });
      this.log.warn(`RATTRAPAGE INCOMPLET (${this.o.label}) : plafond de crédits Helius atteint et pas de RPC de repli`);
      return;
    }
    this.log.info(`rattrapage (${this.o.label}) : slots ${gap.fromSlot} → ${gap.toSlot} via ${via()}`);
    const job = new RecoveryJob(this.o.program, gap, (sig) => this.seen.has(sig), limits(), (n) => (rpc === this.rpc && this.rpcIsHelius ? this.heliusBudget(n) : true));
    const maxPasses = env.num('RECOVERY_RETRIES', 5) + 1;
    // 04/12 : durée plafonnée (RECOVERY_MAX_MS, 120 s). Les achats sont suspendus pendant le rattrapage : le 04/12 à 03h31,
    // une coupure réseau de 27 s (≈ 20 000 transactions à 3 requêtes/s) les a suspendus 28 min, et jusqu'à 6 essais de
    // 10 min étaient possibles. Au-delà du plafond, rattrapage déclaré INCOMPLET : achats repris après
    // FEED_INCOMPLETE_HOLD_MS (10 min) de flux complet, la fenêtre la plus longue des stratégies.
    const recoveryDeadline = t0 + env.num('RECOVERY_MAX_MS', 120_000);
    let capped = false;
    for (let pass = 1; pass <= maxPasses && !this.stopped; pass++) {
      const left = recoveryDeadline - Date.now();
      if (left <= 0) {
        capped = true;
        break;
      }
      Object.assign(job, { limits: { ...limits(), timeoutMs: Math.min(limits().timeoutMs ?? 600_000, left) } });
      try {
        await job.run(rpc, deliver);
        break;
      } catch (err) {
        if (err instanceof BudgetExhausted && this.publicRpc && rpc !== this.publicRpc) {
          // budget Helius épuisé : on continue LE MÊME rattrapage (même curseur) par le RPC public gratuit
          this.log.warn(`rattrapage (${this.o.label}) : budget Helius atteint, suite par le RPC de repli (curseur gardé)`, { budget: this.governor.summary() });
          rpc = this.publicRpc;
          useHelius = false;
          Object.assign(job, { limits: limits() });
          pass--;
          continue;
        }
        if (pass === maxPasses) break;
        const wait = Math.min(60_000, 5000 * 2 ** (pass - 1));
        if (Date.now() + wait >= recoveryDeadline) {
          capped = true;
          break;
        }
        this.log.warn(`rattrapage (${this.o.label}) interrompu (${errText(err)}) : reprise au curseur dans ${(wait / 1000).toFixed(0)} s (essai ${pass + 1}/${maxPasses})`, {
          relues: job.fetched,
          restantes: job.missed,
        });
        await sleep(wait);
      }
    }
    this.staleRecovered += stale;
    const outcome = { signatures: job.signatures, recovered, alreadySeen: job.alreadySeen + dup, missed: job.missed, stale, complete: job.complete };
    this.health.recoveryEnded(Date.now(), outcome);
    const took = `en ${((Date.now() - t0) / 1000).toFixed(1)} s via ${via()}, ${job.requests} requête(s), ${job.pages} page(s)`;
    const line = `${job.signatures} transaction(s) dans le trou : ${recovered} événement(s) réinjecté(s) (dont ${stale} plus ancien(s) que l'état connu), ${outcome.alreadySeen} déjà reçue(s), ${job.missed} non relue(s)`;
    if (job.complete) this.log.info(`RATTRAPAGE TERMINÉ (${this.o.label}) ${took} : ${line}`);
    else this.log.warn(`RATTRAPAGE INCOMPLET (${this.o.label}) ${took} : ${line} — ${capped ? `durée plafonnée à ${(env.num('RECOVERY_MAX_MS', 120_000) / 1000).toFixed(0)} s (RECOVERY_MAX_MS)` : (job.reason ?? 'raison inconnue')} ; achats suspendus ${(this.health.incompleteHoldMs / 60_000).toFixed(0)} min`);
  }
}
