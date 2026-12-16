/**
 * Sonde anti-rug — JOURNAL SEULEMENT (ARGENT FICTIF). Audit du 30/11, étape 1.
 *
 * Constat de l'audit : sur les 29 et 30/11, 100 % des rugs des stratégies v4 sont des retraits de liquidité dans des
 * pools créés par un portefeuille, et aucun signe n'était visible dans lp-watch avant l'entrée. Avant de chercher un
 * filtre, on enregistre ce qui manque, à chaque ENTRÉE d'un compte non-témoin :
 *
 *  1. LiquidityWatch (calcul pur, aucun appel réseau) : retraits et dépôts de liquidité déduits du flux de swaps.
 *     Un swap ne fait jamais baisser le produit constant k = réserve base × réserve cotation (les frais le font
 *     monter). Entre deux swaps observés d'un même pool, une BAISSE de √k au-delà du seuil est donc forcément un
 *     retrait de liquidité, et une hausse au-delà du seuil un dépôt. Ça marche même si le flux public manque ~90 %
 *     des swaps (les swaps manqués ne font qu'augmenter k), et √k est indépendant du sens du pool.
 *     Remplace le décodage des événements Deposit/Withdraw (dont l'IDL n'est pas dans le projet).
 *  2. RugProbe (RPC en lecture seule, file d'attente, 1 requête à la fois) : créateur du pool (programme = pool
 *     canonique, ou portefeuille), jetons LP (offre, 3 plus gros détenteurs, part du créateur, part brûlée),
 *     token (programme SPL ou Token-2022, extensions, autorités de création et de gel).
 *
 * Rien ici ne lit ni ne modifie une décision, un compte ou un prix : les trades sont identiques avec ou sans sonde.
 * Activation : V4_RUGPROBE=on (défaut off). Jamais en rejeu pour la partie RPC (l'état on-chain d'aujourd'hui ne dit
 * rien d'hier). Sorties : V4_DIR/liquidite-JOUR.jsonl et V4_DIR/rug-probe-JOUR.jsonl.
 */
import { after, base58, type Swap } from '../2-parser/pumpswap';

/**
 * Champs utiles du compte Pool PumpSwap (mêmes offsets que decodePool de src/lp-watch.ts, vérifiés on-chain le 25/11).
 * Copié plutôt qu'importé : lp-watch.ts est un script (await de premier niveau) qu'on ne veut pas charger dans le bot.
 */
export function decodePool(d: Buffer): { creator: string; baseMint: string; quoteMint: string; lpMint: string; lpSupply: number } | null {
  if (d.length < 211) return null;
  return {
    creator: base58(d.subarray(11, 43)),
    baseMint: base58(d.subarray(43, 75)),
    quoteMint: base58(d.subarray(75, 107)),
    lpMint: base58(d.subarray(107, 139)),
    lpSupply: Number(d.readBigUInt64LE(203)),
  };
}

export const WSOL = 'So11111111111111111111111111111111111111112';
export const INCINERATOR = '1nc1nerator11111111111111111111111111111111';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PeBvj6TJxDV5bL';

// ─────────────────────────── 1. retraits / dépôts déduits du flux ───────────────────────────
export interface LiqEvent {
  pool: string;
  kind: 'retrait' | 'dépôt';
  /** √k après / √k avant (≈ part de la liquidité restante pour un retrait). */
  ratio: number;
  slot: number;
  chainTs: number;
  /** Réserves brutes (non orientées) juste avant et juste après le changement. */
  before: { base: number; quote: number };
  now: { base: number; quote: number };
}

export class LiquidityWatch {
  private readonly last = new Map<string, { base: number; quote: number; slot: number }>();
  /** Derniers événements par pool (gardés 2 h), pour les joindre à la sonde au moment de l'entrée. */
  private readonly recent = new Map<string, LiqEvent[]>();
  events = 0;

  constructor(
    /** Seuil relatif sur √k (0,03 = 3 %) : bien au-dessus des frais de quelques swaps manqués. */
    readonly threshold = 0.03,
    private readonly sink: (e: LiqEvent) => void = () => {},
  ) {}

  /** Swap brut tel que décodé (non orienté : √k ne dépend pas du sens). */
  add(s: Swap): LiqEvent | null {
    const prev = this.last.get(s.pool);
    const a = after(s);
    // swap plus ancien que le dernier vu (flux qui arrive dans le désordre) : ni comparaison ni mise à jour
    if (prev && s.slot < prev.slot) return null;
    this.last.set(s.pool, { base: a.base, quote: a.quote, slot: s.slot });
    if (!prev || !(prev.base > 0 && prev.quote > 0 && s.poolBase > 0 && s.poolQuote > 0)) return null;
    const ratio = Math.sqrt((s.poolBase / prev.base) * (s.poolQuote / prev.quote));
    if (Math.abs(ratio - 1) < this.threshold) return null;
    const e: LiqEvent = { pool: s.pool, kind: ratio < 1 ? 'retrait' : 'dépôt', ratio, slot: s.slot, chainTs: s.chainTs, before: { base: prev.base, quote: prev.quote }, now: { base: s.poolBase, quote: s.poolQuote } };
    const l = (this.recent.get(s.pool) ?? []).filter((x) => x.chainTs >= s.chainTs - 2 * 3600_000);
    l.push(e);
    this.recent.set(s.pool, l);
    this.events++;
    this.sink(e);
    return e;
  }

  /** Résumé des événements du pool sur `windowMs` avant `chainNow`. */
  summary(pool: string, chainNow: number, windowMs = 30 * 60_000): { withdrawals: number; deposits: number; minRatio: number | null } {
    const l = (this.recent.get(pool) ?? []).filter((x) => x.chainTs >= chainNow - windowMs && x.chainTs <= chainNow);
    const w = l.filter((x) => x.kind === 'retrait');
    return { withdrawals: w.length, deposits: l.length - w.length, minRatio: w.length ? Math.min(...w.map((x) => x.ratio)) : null };
  }
}

// ─────────────────────────── 2. clé hors courbe (PDA) ───────────────────────────
const P = 2n ** 255n - 19n;
const D = (((-121665n % P) + P) % P) * modpow(121666n, P - 2n) % P;
function modpow(b: bigint, e: bigint): bigint {
  let r = 1n;
  b %= P;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return r;
}
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function decodeBase58(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error('base58 invalide');
    n = n * 58n + BigInt(i);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.unshift(Number(n & 255n));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== '1') break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}
/** true si la clé de 32 octets est un point de la courbe ed25519 (portefeuille) ; false = adresse de programme (PDA). */
export function onCurve(key: Uint8Array): boolean {
  if (key.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(key[i] ?? 0);
  y &= (1n << 255n) - 1n;
  if (y >= P) return false;
  const u = (y * y - 1n + P) % P;
  const v = (D * y * y + 1n) % P;
  const x2 = (u * modpow(v, P - 2n)) % P;
  if (x2 === 0n) return true;
  return modpow(x2, (P - 1n) / 2n) === 1n;
}

// ─────────────────────────── 3. sonde RPC ───────────────────────────
export interface ProbeRow {
  at: string;
  pool: string;
  accounts: string[];
  entryTc: number;
  entryReserveSol: number;
  ok: boolean;
  error?: string;
  /** Nombre d'essais (sonde refusée). */
  attempts?: number;
  creator?: string;
  /** true = pool créé par un programme (canonique, liquidité non retirable par un portefeuille). */
  creatorIsProgram?: boolean;
  lpMint?: string;
  lpSupplyPool?: number;
  lpMintSupply?: number;
  /** 3 plus gros détenteurs de jetons LP (propriétaire du compte, part de l'offre du mint). */
  lpTop?: Array<{ owner: string; share: number }>;
  lpCreatorShare?: number;
  lpBurnedShare?: number;
  tokenMint?: string;
  tokenProgram?: 'spl' | 'token-2022' | string;
  tokenExtensions?: string[];
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  /** Retraits / dépôts de liquidité vus dans le flux sur les 30 min avant l'entrée. */
  liq30m?: { withdrawals: number; deposits: number; minRatio: number | null };
}

type Rpc = (method: string, params: unknown[]) => Promise<unknown>;

export function makeRpc(url: string, timeoutMs = 10_000, fetchImpl: typeof fetch = fetch): Rpc {
  return async (method, params) => {
    const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 429) throw new Error('429');
    const j = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (j.error) throw new Error(j.error.message ?? 'erreur RPC');
    return j.result;
  };
}

interface ParsedAccount {
  owner?: string;
  data?: { parsed?: { info?: Record<string, unknown> } } | [string, string];
}
const info = (a: ParsedAccount | null | undefined): Record<string, unknown> | undefined => (a && !Array.isArray(a.data) ? a.data?.parsed?.info : undefined);

/** Lit l'état anti-rug d'un pool (4 requêtes). Lève une erreur si le RPC refuse. */
export async function probePool(rpc: Rpc, pool: string): Promise<Omit<ProbeRow, 'at' | 'pool' | 'accounts' | 'entryTc' | 'entryReserveSol' | 'ok'>> {
  const acc = (await rpc('getAccountInfo', [pool, { encoding: 'base64' }])) as { value?: { data?: [string, string] } | null };
  const raw = acc?.value?.data?.[0];
  const p = raw ? decodePool(Buffer.from(raw, 'base64')) : null;
  if (!p) throw new Error('compte Pool illisible');
  const tokenMint = p.quoteMint === WSOL ? p.baseMint : p.baseMint === WSOL ? p.quoteMint : p.baseMint;
  const out: Awaited<ReturnType<typeof probePool>> = {
    creator: p.creator,
    creatorIsProgram: !onCurve(decodeBase58(p.creator)),
    lpMint: p.lpMint,
    lpSupplyPool: p.lpSupply,
    tokenMint,
  };
  const mints = (await rpc('getMultipleAccounts', [[p.lpMint, tokenMint], { encoding: 'jsonParsed' }])) as { value?: Array<ParsedAccount | null> };
  const lpInfo = info(mints?.value?.[0]);
  const tk = mints?.value?.[1];
  const tkInfo = info(tk);
  const lpSupply = Number(lpInfo?.supply ?? Number.NaN);
  out.lpMintSupply = lpSupply;
  out.tokenProgram = tk?.owner === TOKEN_PROGRAM ? 'spl' : tk?.owner === TOKEN_2022 ? 'token-2022' : (tk?.owner ?? 'inconnu');
  out.mintAuthority = (tkInfo?.mintAuthority as string | null | undefined) ?? null;
  out.freezeAuthority = (tkInfo?.freezeAuthority as string | null | undefined) ?? null;
  const ext = tkInfo?.extensions as Array<{ extension?: string }> | undefined;
  if (ext) out.tokenExtensions = ext.map((e) => e.extension ?? '?');
  const largest = (await rpc('getTokenLargestAccounts', [p.lpMint])) as { value?: Array<{ address: string; amount: string }> };
  const top = (largest?.value ?? []).slice(0, 3);
  if (top.length && lpSupply > 0) {
    const owners = (await rpc('getMultipleAccounts', [top.map((t) => t.address), { encoding: 'jsonParsed' }])) as { value?: Array<ParsedAccount | null> };
    out.lpTop = top.map((t, i) => ({ owner: String(info(owners?.value?.[i])?.owner ?? '?'), share: Number(t.amount) / lpSupply }));
    out.lpCreatorShare = out.lpTop.filter((h) => h.owner === p.creator).reduce((a, h) => a + h.share, 0);
    out.lpBurnedShare = out.lpTop.filter((h) => h.owner === INCINERATOR).reduce((a, h) => a + h.share, 0);
  }
  return out;
}

/**
 * File d'attente de sondes : une requête RPC à la fois, espacées de `spacingMs`, pause doublée sur refus (429),
 * file plafonnée (les sondes en trop sont comptées, pas mises en attente), un pool n'est sondé qu'une fois par
 * `reprobeMs`. Ne bloque jamais l'appelant.
 */
export class RugProbe {
  private readonly queue: Array<{ pool: string; accounts: Set<string>; entryTc: number; entryReserveSol: number; chainNow: number; attempts: number }> = [];
  private readonly lastProbe = new Map<string, number>();
  private running = false;
  private backoffMs = 0;
  probes = 0;
  errors = 0;
  dropped = 0;

  constructor(
    private readonly rpc: Rpc,
    private readonly sink: (r: ProbeRow) => void,
    private readonly liq?: LiquidityWatch,
    /**
     * Le 30/11 (essai en direct), le RPC public a refusé (429) toutes les sondes faites au démarrage, quand la
     * résolution du sens des pools l'interroge aussi : une sonde refusée est remise en file (3 essais au plus),
     * avec une pause qui double à partir de `minBackoffMs`. L'heure de chaque essai est dans la ligne (`at`).
     */
    private readonly o = { spacingMs: 1000, maxQueue: 200, reprobeMs: 30 * 60_000, maxAttempts: 3, minBackoffMs: 2000 },
  ) {}

  /** Appelé à l'ouverture d'une position (compte non-témoin). `chainNow` = temps chaîne du carnet. */
  request(pool: string, account: string, entryTc: number, entryReserveSol: number, chainNow: number): void {
    const q = this.queue.find((x) => x.pool === pool);
    if (q) {
      q.accounts.add(account);
      return;
    }
    if (Date.now() - (this.lastProbe.get(pool) ?? -Infinity) < this.o.reprobeMs) return;
    if (this.queue.length >= this.o.maxQueue) {
      this.dropped++;
      return;
    }
    this.lastProbe.set(pool, Date.now());
    this.queue.push({ pool, accounts: new Set([account]), entryTc, entryReserveSol, chainNow, attempts: 0 });
    void this.pump();
  }

  get backlog(): number {
    return this.queue.length;
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        if (!job) break;
        const base = { at: new Date().toISOString(), pool: job.pool, accounts: [...job.accounts], entryTc: job.entryTc, entryReserveSol: job.entryReserveSol, ...(this.liq ? { liq30m: this.liq.summary(job.pool, job.chainNow) } : {}) };
        try {
          const r = await probePool(this.rpc, job.pool);
          this.probes++;
          this.backoffMs = 0;
          this.sink({ ...base, ok: true, ...r });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          job.attempts++;
          if (msg === '429') this.backoffMs = Math.min(60_000, Math.max(this.o.minBackoffMs, this.backoffMs * 2));
          if (job.attempts < this.o.maxAttempts) this.queue.push(job);
          else {
            this.errors++;
            this.sink({ ...base, ok: false, error: msg, attempts: job.attempts });
          }
        }
        await new Promise((r) => setTimeout(r, this.o.spacingMs + this.backoffMs));
      }
    } finally {
      this.running = false;
    }
  }

  /** Attend la fin des sondes en cours (au plus `maxMs`), pour la fin de session. */
  async drain(maxMs = 5000): Promise<void> {
    const end = Date.now() + maxMs;
    while ((this.running || this.queue.length) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  }
}

/** Ligne de journal d'un événement de liquidité (réserves en SOL quand le sens du pool est connu). */
export function liqRow(e: LiqEvent, solSide?: 'quote' | 'base'): Record<string, unknown> {
  const sol = (r: { base: number; quote: number }) => (solSide === 'quote' ? r.quote / 1e9 : solSide === 'base' ? r.base / 1e9 : undefined);
  return { pool: e.pool, kind: e.kind, ratio: Number(e.ratio.toFixed(5)), slot: e.slot, chainTs: e.chainTs, reserveSolBefore: sol(e.before), reserveSolAfter: sol(e.now) };
}

