/**
 * Sens des pools PumpSwap (lecture seule, RPC public) : quel côté est le SOL ?
 *
 * Découvert le 25/11 à 09h : beaucoup de pools PumpSwap ont le WSOL en BASE et le memecoin en COTATION
 * (l'inverse des pools migrés depuis pump.fun). Les traiter comme « cotation = SOL » comptait des tokens
 * comme des SOL (faux pools « de 100 000 SOL ») et inversait le prix. On lit donc base_mint / quote_mint
 * dans le compte Pool (offsets 43 et 75 : discriminant 8 + bump 1 + index 2 + creator 32), une fois par pool,
 * par lots de 100 (getMultipleAccounts), avec un cache disque logs/pool-mints.jsonl.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { base58, type Swap } from '../2-parser/pumpswap';

export const WSOL = 'So11111111111111111111111111111111111111112';
export type Orientation = 'quote-sol' | 'base-sol' | 'other';

export interface OrientationLookup {
  get(pool: string): Orientation | undefined;
}

/** Remet un swap dans le sens « base = token, cotation = SOL ». null si le pool n'est pas coté en SOL. */
export function orient(s: Swap, o: Orientation): Swap | null {
  if (o === 'quote-sol') return s;
  if (o === 'other') return null;
  return { ...s, isBuy: !s.isBuy, base: s.quote, quote: s.base, poolBase: s.poolQuote, poolQuote: s.poolBase, vq: undefined };
}

export function orientationFromMints(baseMint: string, quoteMint: string): Orientation {
  if (quoteMint === WSOL) return 'quote-sol';
  if (baseMint === WSOL) return 'base-sol';
  return 'other';
}

export class PoolMints implements OrientationLookup {
  readonly map = new Map<string, Orientation>();
  /** Pools en attente → nombre de swaps vus pendant l'attente (les plus actifs sont résolus en premier). */
  private readonly queued = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Pools en cours de résolution (lots en vol) : jamais demandés deux fois en même temps. */
  private readonly inFlight = new Set<string>();
  private running = 0;
  errors = 0;
  timeouts = 0;

  constructor(
    private readonly rpcUrl = 'https://api.mainnet-beta.solana.com',
    private readonly cacheFile?: string,
    private readonly fetchImpl: typeof fetch = fetch,
    /**
     * Délai max d'une requête. Le 25/11 à 12h, sans délai max, une requête restée bloquée empêchait toutes les
     * suivantes : plus de la moitié des swaps de l'heure ont été ignorés (sens du pool jamais résolu).
     */
    private readonly timeoutMs = 10_000,
    private readonly maxParallel = 3,
  ) {
    if (cacheFile && existsSync(cacheFile)) {
      for (const line of readFileSync(cacheFile, 'utf8').split('\n')) {
        try {
          const r = JSON.parse(line) as { pool: string; o: Orientation };
          this.map.set(r.pool, r.o);
        } catch {
          /* ligne vide */
        }
      }
    }
  }

  /** Sens connu, ou undefined (et demande mise en file). */
  get(pool: string): Orientation | undefined {
    const o = this.map.get(pool);
    if (o === undefined) this.queued.set(pool, (this.queued.get(pool) ?? 0) + 1);
    return o;
  }

  private setAll(rows: Array<[string, Orientation]>): void {
    for (const [pool, o] of rows) this.map.set(pool, o);
    if (this.cacheFile && rows.length) appendFileSync(this.cacheFile, rows.map(([pool, o]) => JSON.stringify({ pool, o }) + '\n').join(''));
  }

  /**
   * Prochains lots de 100 pools, les plus actifs d'abord. 09/12 vers 20h50 : une vague de swaps sur ~210 000 pools jamais
   * vus a fait monter la file à 130 000 pools ; à un lot par seconde, elle a mis ~30 min à se vider et un vrai nouveau
   * pool attendait derrière (40 % des swaps de la séance de 21h ignorés). Les pools qui ont plusieurs swaps passent
   * devant ceux qui n'en ont qu'un (balayages, poussière).
   */
  private nextBatches(k: number): string[][] {
    // un seul passage par cycle, sans tri (la file peut compter 100 000 pools et ce code tourne dans la boucle du flux)
    const max = 100 * k;
    const active: string[] = [];
    const rest: string[] = [];
    for (const [p, n] of this.queued) {
      if (this.inFlight.has(p)) continue;
      if (n >= 2) {
        active.push(p);
        if (active.length >= max) break;
      } else if (rest.length < max) rest.push(p);
    }
    const all = [...active, ...rest].slice(0, max);
    const out: string[][] = [];
    for (let i = 0; i < all.length; i += 100) out.push(all.slice(i, i + 100));
    return out;
  }

  /** Résout les pools en attente : jusqu'à `maxParallel` lots de 100 envoyés en même temps. */
  async flush(): Promise<void> {
    const free = this.maxParallel - this.running;
    if (free <= 0 || this.queued.size <= this.inFlight.size) return;
    await Promise.all(this.nextBatches(free).map((b) => this.resolveBatch(b)));
  }

  private async resolveBatch(batch: string[]): Promise<void> {
    this.running++;
    for (const p of batch) this.inFlight.add(p);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.rpcUrl, {
        signal: ctl.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [batch, { encoding: 'base64', dataSlice: { offset: 43, length: 64 } }] }),
      });
      const j = (await res.json()) as { result?: { value?: ({ data: [string, string] } | null)[] } };
      const vals = j.result?.value;
      if (!vals || vals.length !== batch.length) throw new Error('réponse RPC invalide');
      const rows: Array<[string, Orientation]> = batch.map((pool, i) => {
        this.queued.delete(pool);
        const v = vals[i];
        if (!v) return [pool, 'other'];
        const d = Buffer.from(v.data[0], 'base64');
        if (d.length < 64) return [pool, 'other'];
        return [pool, orientationFromMints(base58(d.subarray(0, 32)), base58(d.subarray(32, 64)))];
      });
      this.setAll(rows);
    } catch {
      if (ctl.signal.aborted) this.timeouts++;
      else this.errors++;
    } finally {
      clearTimeout(timer);
      for (const p of batch) this.inFlight.delete(p);
      this.running--;
    }
  }

  /** En attente de résolution (supervision). */
  get backlog(): number {
    return this.queued.size;
  }

  start(intervalMs = 500): void {
    this.timer = setInterval(() => void this.flush(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Rejeu : résout tous les pools d'une liste (avec pauses pour ménager le RPC public). */
  async resolveAll(pools: Iterable<string>): Promise<void> {
    for (const p of pools) this.get(p);
    let guard = 0;
    while (this.queued.size > 0 && guard++ < 10_000) {
      const before = this.queued.size;
      await this.flush();
      await new Promise((r) => setTimeout(r, this.queued.size < before ? 150 : 2000));
    }
  }
}
