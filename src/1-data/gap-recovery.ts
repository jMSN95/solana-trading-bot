/**
 * Rattrapage des transactions manquées pendant une coupure du flux WebSocket — complet, progressif, reprenable.
 *
 * `logsSubscribe` ne rejoue rien : ce qui passe pendant une coupure est perdu. Après la reprise, on relit le trou par
 * le RPC HTTP (Helius si disponible, sinon RPC public) :
 *
 *  1. ÉNUMÉRATION — `getSignaturesForAddress(programme)` par pages de 1 000, du plus récent au plus ancien, entre deux
 *     repères EXACTS : `before` = première signature reçue après la reprise, `until` = dernière signature reçue avant
 *     la coupure. Si un repère est inconnu du RPC (transaction pas encore confirmée ou abandonnée), on se rabat sur les
 *     slots [`fromSlot`, `toSlot`]. Le curseur de pagination est conservé : une interruption reprend à la page suivante.
 *  2. TRI — signatures réussies, uniques, qu'AUCUN flux n'a livrées (déduplication stricte par signature), remises dans
 *     l'ordre de la chaîne (slot croissant ; dans un slot, l'inverse de la liste du RPC = ordre d'exécution).
 *  3. RELECTURE PAR LOTS — `getTransaction` (legacy, versions 0 et 1), `concurrency` requêtes en parallèle et `rps`
 *     requêtes/s au plus ; chaque lot (200) est livré dans l'ordre de la chaîne dès qu'il est complet.
 *     429 / réseau : nouvel essai avec attente croissante ; transaction pas encore visible (null) : redemandée ;
 *     erreur propre à une transaction : notée, les autres continuent.
 *  4. BUDGET — chaque requête est soumise à `budget(1)` (plafonds Helius du jour et du mois, plafond par rattrapage) :
 *     refus ⇒ arrêt propre, rattrapage déclaré INCOMPLET (et les achats restent suspendus, cf. FeedHealth).
 *
 * Le travail (`RecoveryJob`) garde son curseur : s'il est interrompu (RPC injoignable…), `run()` peut être rappelé et
 * reprend exactement où il s'était arrêté, sans relire ce qui a déjà été livré.
 */
import { sleep } from './source';

export type RpcCall = (method: string, params: unknown[]) => Promise<unknown>;

export interface GapWindow {
  /** Dernier slot reçu avant la coupure (inclus). */
  fromSlot: number;
  /** Dernier slot à relire (inclus) : reprise du flux. */
  toSlot: number;
  /** Dernière signature reçue avant la coupure (repère exact `until`). */
  untilSig?: string;
  /** Première signature reçue après la reprise (repère exact `before`). */
  beforeSig?: string;
}

export interface RecoveryLimits {
  /** Requêtes en parallèle. */
  concurrency?: number;
  /** Requêtes par seconde au plus. */
  rps?: number;
  /** Durée maximale d'un passage de `run()` (ms). */
  timeoutMs?: number;
  /** Transactions relues par lot livré. */
  batchSize?: number;
  /** Compat : écart minimal entre deux requêtes (ms) ⇒ rps = 1000 / minIntervalMs. */
  minIntervalMs?: number;
  /** Plus de transactions que cela ⇒ incomplet (défaut : aucune limite, seul le budget de crédits compte). */
  maxTx?: number;
  maxPages?: number;
}

/** Forme d'une notification `logsSubscribe`, reconstruite à partir d'une transaction relue. */
export interface RecoveredNotification {
  method: 'logsNotification';
  params: { result: { context: { slot: number }; value: { signature: string; err: unknown; logs: string[] } } };
}

export interface GapRecoveryResult {
  notifications: RecoveredNotification[];
  signatures: number;
  alreadySeen: number;
  missed: number;
  complete: boolean;
  requests: number;
  /** Raison d'un rattrapage incomplet. */
  reason?: string;
}

interface SigInfo {
  signature: string;
  slot: number;
  err: unknown;
}
interface TxInfo {
  slot?: number;
  meta?: { err?: unknown; logMessages?: string[] | null } | null;
}

/** Le RPC a répondu, mais avec une erreur pour CETTE requête (ex. transaction introuvable ou format refusé). */
export class RpcError extends Error {}
export class RpcLimited extends Error {
  constructor() {
    super('RPC : trop de requêtes (429)');
  }
}
/** Budget de crédits refusé : arrêt propre. */
export class BudgetExhausted extends Error {}

/** Versions de transaction acceptées (legacy, 0 et 1 : la version 1 est apparue sur mainnet, mesuré le 27/11). */
export const TX_VERSION = 1;

/** Appel JSON-RPC HTTP minimal (fetch natif de Node). L'URL n'est jamais loggée (elle peut contenir une clé). */
export function httpRpc(url: string, timeoutMs = 10_000, fetchImpl: typeof fetch = fetch): RpcCall {
  let id = 0;
  return async (method, params) => {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) throw new RpcLimited();
    if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string } };
    if (body.error) {
      if (body.error.code === 429 || /rate|too many/i.test(body.error.message ?? '')) throw new RpcLimited();
      throw new RpcError(`RPC : ${body.error.message ?? 'erreur'}`);
    }
    return body.result;
  };
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Un rattrapage en cours, avec son curseur : `run()` peut être rappelé après une interruption. */
export class RecoveryJob {
  phase: 'list' | 'fetch' | 'done' = 'list';
  /** Curseur de pagination (`before`) de l'énumération. */
  cursor?: string;
  pages = 0;
  requests = 0;
  /** Signatures du trou à relire, dans l'ordre de la chaîne. */
  todo: SigInfo[] = [];
  /** Index du prochain lot à relire (tout ce qui précède a été livré). */
  next = 0;
  signatures = 0;
  alreadySeen = 0;
  failed = 0;
  passes = 0;
  reason?: string;
  private readonly found = new Map<string, SigInfo>();
  private useBefore: boolean;
  private useUntil: boolean;
  private reachedStart = false;
  private lastCall = 0;
  private end = 0;

  constructor(
    readonly program: string,
    readonly gap: GapWindow,
    private readonly seen: (signature: string) => boolean,
    private readonly limits: RecoveryLimits = {},
    private readonly budget: (credits: number) => boolean = () => true,
    private readonly now: () => number = Date.now,
  ) {
    this.useBefore = !!gap.beforeSig;
    this.useUntil = !!gap.untilSig;
  }

  /** Transactions relues (livrées ou sans événement). */
  get fetched(): number {
    return this.next - this.failed;
  }
  get missed(): number {
    return this.phase === 'list' ? this.todo.length : this.todo.length - this.fetched;
  }
  get complete(): boolean {
    return this.phase === 'done' && this.reachedStart && this.failed === 0 && this.next === this.todo.length;
  }

  private get rps(): number {
    if (this.limits.rps) return this.limits.rps;
    if (this.limits.minIntervalMs !== undefined) return this.limits.minIntervalMs <= 0 ? 1e9 : 1000 / this.limits.minIntervalMs;
    return 3;
  }

  /** Une requête : budget, cadence, nouvels essais (429 / réseau) avec attente croissante. */
  private async call(rpc: RpcCall, method: string, params: unknown[], deadline: number): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      if (!this.budget(1)) throw new BudgetExhausted('budget de crédits Helius atteint');
      // cadence globale : créneaux réservés à l'avance (sûr avec des requêtes en parallèle)
      const slot = Math.max(this.now(), this.lastCall + 1000 / this.rps);
      this.lastCall = slot;
      const wait = slot - this.now();
      if (wait > 0) await sleep(wait);
      this.requests++;
      try {
        return await rpc(method, params);
      } catch (err) {
        if (err instanceof RpcError) throw err;
        const backoff = Math.min(8000, 500 * 2 ** attempt);
        if (attempt >= 5 || this.now() + backoff > deadline) throw err;
        await sleep(backoff);
      }
    }
  }

  /** Avance le rattrapage ; livre les transactions relues par lots, dans l'ordre de la chaîne. Lève si interrompu. */
  async run(rpc: RpcCall, onBatch: (n: RecoveredNotification[]) => void): Promise<void> {
    this.passes++;
    const deadline = this.now() + (this.limits.timeoutMs ?? 600_000);
    try {
      if (this.phase === 'list') await this.list(rpc, deadline);
      if (this.phase === 'fetch') await this.fetchAll(rpc, deadline, onBatch);
    } catch (err) {
      this.reason = msg(err);
      throw err;
    }
  }

  private async list(rpc: RpcCall, deadline: number): Promise<void> {
    const maxPages = this.limits.maxPages ?? 1000;
    while (!this.reachedStart) {
      if (this.pages >= maxPages) {
        this.reason = `début du trou non atteint après ${this.pages} page(s)`;
        break;
      }
      if (this.now() > deadline) throw new Error('délai de rattrapage dépassé (énumération)');
      const opts: Record<string, unknown> = { limit: 1000, commitment: 'confirmed' };
      const before = this.cursor ?? (this.useBefore ? this.gap.beforeSig : undefined);
      if (before) opts.before = before;
      if (this.useUntil) opts.until = this.gap.untilSig;
      let sigs: SigInfo[];
      try {
        sigs = ((await this.call(rpc, 'getSignaturesForAddress', [this.program, opts], deadline)) ?? []) as SigInfo[];
      } catch (err) {
        // repère inconnu du RPC : on se rabat sur les slots
        if (err instanceof RpcError && !this.cursor && (this.useBefore || this.useUntil)) {
          this.useBefore = false;
          this.useUntil = false;
          continue;
        }
        throw err;
      }
      this.pages++;
      if (sigs.length === 0 && !this.cursor && this.useBefore) {
        this.useBefore = false; // `before` pas (encore) connu du RPC : énumération par slots depuis le plus récent
        continue;
      }
      for (const s of sigs) {
        if (s.slot < this.gap.fromSlot) this.reachedStart = true;
        else if (s.slot <= this.gap.toSlot && !s.err && !this.found.has(s.signature)) this.found.set(s.signature, s);
      }
      if (sigs.length < 1000) this.reachedStart = true; // fin de liste : `until` atteint, ou plus rien
      this.cursor = sigs[sigs.length - 1]?.signature ?? this.cursor;
    }
    // ordre de la chaîne : la liste va du plus récent au plus ancien ⇒ inversée, puis tri stable par slot
    const all = [...this.found.values()].reverse().sort((a, b) => a.slot - b.slot);
    this.signatures = all.length;
    this.todo = all.filter((s) => !this.seen(s.signature));
    this.alreadySeen = all.length - this.todo.length;
    this.end = this.todo.length;
    if (this.limits.maxTx !== undefined && this.todo.length > this.limits.maxTx) {
      this.end = this.limits.maxTx;
      this.reason = `${this.todo.length} transactions manquées, limite ${this.limits.maxTx}`;
    }
    this.phase = 'fetch';
  }

  private async fetchAll(rpc: RpcCall, deadline: number, onBatch: (n: RecoveredNotification[]) => void): Promise<void> {
    const size = this.limits.batchSize ?? 200;
    const conc = Math.max(1, this.limits.concurrency ?? 1);
    while (this.next < this.end) {
      if (this.now() > deadline) throw new Error('délai de rattrapage dépassé');
      const batch = this.todo.slice(this.next, Math.min(this.end, this.next + size));
      const out: Array<RecoveredNotification | null> = new Array(batch.length).fill(null);
      let i = 0;
      let batchFailed = 0;
      let fatal: unknown;
      const worker = async () => {
        while (i < batch.length && fatal === undefined) {
          // délai vérifié aussi DANS le lot (04/12) : un lot lent au RPC de repli (3/s) dépassait le plafond de dizaines de s
          if (this.now() > deadline) {
            fatal = new Error('délai de rattrapage dépassé');
            break;
          }
          const k = i++;
          const s = batch[k]!;
          try {
            let tx: TxInfo | null = null;
            for (let tries = 0; tries < 4 && !tx; tries++) {
              if (tries) await sleep(1000); // pas encore visible en « confirmed » : redemandée
              tx = (await this.call(rpc, 'getTransaction', [s.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: TX_VERSION, encoding: 'json' }], deadline)) as TxInfo | null;
            }
            if (!tx) throw new RpcError('transaction introuvable après 4 essais');
            const logs = tx.meta?.logMessages;
            if (logs && !tx.meta?.err)
              out[k] = { method: 'logsNotification', params: { result: { context: { slot: tx.slot ?? s.slot }, value: { signature: s.signature, err: null, logs } } } };
          } catch (err) {
            if (err instanceof RpcError) {
              batchFailed++;
              this.reason = msg(err);
            } else fatal = err;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(conc, batch.length) }, worker));
      // interrompu : rien de ce lot n'est livré, il sera relu en entier à la reprise (curseur = this.next)
      if (fatal !== undefined) throw fatal;
      this.failed += batchFailed;
      this.next += batch.length;
      onBatch(out.filter((x): x is RecoveredNotification => x !== null));
    }
    this.phase = 'done';
  }
}

/** Rattrapage en un appel (avec le budget et les limites donnés) : utilisé par les tests et les outils. */
export async function recoverGap(
  rpc: RpcCall,
  program: string,
  gap: GapWindow,
  alreadySeen: (signature: string) => boolean,
  limits: RecoveryLimits = {},
  now: () => number = Date.now,
  budget?: (credits: number) => boolean,
): Promise<GapRecoveryResult> {
  const job = new RecoveryJob(program, gap, alreadySeen, limits, budget, now);
  const notifications: RecoveredNotification[] = [];
  try {
    await job.run(rpc, (b) => notifications.push(...b));
  } catch {
    /* raison gardée dans job.reason */
  }
  return { notifications, signatures: job.signatures, alreadySeen: job.alreadySeen, missed: job.missed, complete: job.complete, requests: job.requests, reason: job.complete ? undefined : job.reason };
}
