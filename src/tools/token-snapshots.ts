/**
 * Enregistreur des données de chaîne des tokens — ARGENT FICTIF, LECTURE SEULE (PARAMETRES §32, 09/12/2026 au soir).
 *
 * Pourquoi : l'étude du 09/12 (27 M de swaps, 04→09/12) montre qu'aucune règle tirée du SEUL flux de swaps ne bat les
 * frais sur les pools token/SOL (hasard −2,9 %/trade, meilleure règle +0,6 % au test). La seule famille jamais testée est
 * le choix du token sur ses données de chaîne : détenteurs, part du créateur, autorités, réseaux sociaux. Il n'en existe
 * aucun historique (l'état d'aujourd'hui ne dit rien d'hier) : on l'enregistre ici, au fil de l'eau, pour l'analyser
 * plus tard contre les swaps enregistrés par le bot.
 *
 * Processus SÉPARÉ du bot : il lit les fichiers de swaps bruts que la prod écrit déjà (logs/pumpswap-*.jsonl) et le cache
 * des sens de pools (logs/pool-mints.jsonl), sans rien modifier. Aucune transaction, aucun wallet, aucune clé.
 * RPC : RPC_URL (Chainstack, forfait existant), une requête à la fois, espacement et plafond journalier (contrainte :
 * aucune dépense en plus sans accord).
 *
 * Lancement (dossier du projet) :
 *   node --env-file=<.env de la prod> --import tsx src/tools/token-snapshots.ts
 * Variables : SNAP_SRC_DIR (logs de la prod), SNAP_OUT_DIR, SNAP_SPACING_MS (700), SNAP_MAX_CALLS_DAY (80000),
 * SNAP_RESNAP_MIN (30), SNAP_MIN_RESERVE_SOL (20), SNAP_MIN_SWAPS_60S (5).
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PublicKey } from '@solana/web3.js';
import { base58 } from '../2-parser/pumpswap';
import { makeRpc, TOKEN_2022, TOKEN_PROGRAM, WSOL } from '../v4/rug-probe';

type Rpc = ReturnType<typeof makeRpc>;
const METAPLEX = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';

// ─────────────────────────── parties pures (testées) ───────────────────────────

/** Compte Pool PumpSwap (offsets vérifiés on-chain le 09/12 : coin_creator à 211). */
export function decodePoolFull(d: Buffer): { creator: string; baseMint: string; quoteMint: string; lpMint: string; baseVault: string; quoteVault: string; coinCreator?: string } | null {
  if (d.length < 211) return null;
  const k = (o: number) => base58(d.subarray(o, o + 32));
  return { creator: k(11), baseMint: k(43), quoteMint: k(75), lpMint: k(107), baseVault: k(139), quoteVault: k(171), ...(d.length >= 243 ? { coinCreator: k(211) } : {}) };
}

/** URI du compte de métadonnées Metaplex (clé u8, autorité 32, mint 32, nom, symbole, uri : chaînes u32 + octets). */
export function decodeMetaplexUri(d: Buffer): { name: string; symbol: string; uri: string } | null {
  let o = 1 + 32 + 32;
  const str = (): string | null => {
    if (o + 4 > d.length) return null;
    const n = d.readUInt32LE(o);
    o += 4;
    if (n > 1000 || o + n > d.length) return null;
    const s = d.subarray(o, o + n).toString('utf8').replace(/\0+$/, '').trim();
    o += n;
    return s;
  };
  const name = str();
  const symbol = str();
  const uri = str();
  return name === null || symbol === null || uri === null ? null : { name, symbol, uri };
}

/** Réseaux sociaux déclarés dans le JSON de métadonnées (clés de pump.fun, et variantes courantes). */
export function socialsOf(j: unknown): { twitter: boolean; telegram: boolean; website: boolean } {
  const o = (j && typeof j === 'object' ? j : {}) as Record<string, unknown>;
  const ext = (o.extensions && typeof o.extensions === 'object' ? o.extensions : {}) as Record<string, unknown>;
  const has = (...keys: string[]) => keys.some((k) => typeof o[k] === 'string' && (o[k] as string).trim().length > 3) || keys.some((k) => typeof ext[k] === 'string' && (ext[k] as string).trim().length > 3);
  return { twitter: has('twitter', 'x'), telegram: has('telegram'), website: has('website', 'web') };
}

/** Seules les URI https vers un nom d'hôte public sont lues (jamais une IP, localhost ou un réseau local). */
export function safeHttpsUri(uri: string): URL | null {
  try {
    const u = new URL(uri.startsWith('ipfs://') ? `https://ipfs.io/ipfs/${uri.slice(7)}` : uri);
    if (u.protocol !== 'https:') return null;
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || /^[\d.]+$/.test(h) || h.includes(':')) return null;
    return u;
  } catch {
    return null;
  }
}

export interface Holder {
  owner: string;
  amount: number;
}

/** Répartition des plus gros détenteurs, coffre du pool mis à part. Parts de l'offre totale. */
export function holderStats(holders: Holder[], supply: number, pool: string, coinCreator?: string): { poolShare: number; top1: number; top5: number; top10: number; top20: number; creatorShare: number; nTop: number } {
  const sh = (a: number) => (supply > 0 ? a / supply : 0);
  const poolShare = holders.filter((h) => h.owner === pool).reduce((a, h) => a + sh(h.amount), 0);
  const others = holders.filter((h) => h.owner !== pool).sort((a, b) => b.amount - a.amount);
  const top = (n: number) => others.slice(0, n).reduce((a, h) => a + sh(h.amount), 0);
  const creatorShare = coinCreator ? others.filter((h) => h.owner === coinCreator).reduce((a, h) => a + sh(h.amount), 0) : 0;
  return { poolShare, top1: top(1), top5: top(5), top10: top(10), top20: top(20), creatorShare, nTop: others.length };
}

/**
 * Choix des moments de photo : pool coté en SOL (cotation), réserve ≥ minReserve, au moins minSwaps swaps dans les
 * 60 dernières secondes (temps chaîne), et pas de photo du même pool depuis resnapMs. Pure (testée).
 */
export class Selector {
  private readonly recent = new Map<string, number[]>();
  private readonly last = new Map<string, number>();
  constructor(private readonly o: { minReserveSol: number; minSwaps60s: number; resnapMs: number }) {}
  feed(pool: string, chainTs: number, reserveSol: number): boolean {
    const arr = (this.recent.get(pool) ?? []).filter((t) => t > chainTs - 60_000);
    arr.push(chainTs);
    this.recent.set(pool, arr);
    if (reserveSol < this.o.minReserveSol || arr.length < this.o.minSwaps60s) return false;
    if (chainTs - (this.last.get(pool) ?? Number.NEGATIVE_INFINITY) < this.o.resnapMs) return false;
    this.last.set(pool, chainTs);
    return true;
  }
  /** Ménage : pools sans swap depuis 10 min. */
  prune(chainTs: number): void {
    for (const [p, a] of this.recent) if ((a[a.length - 1] ?? Number.NEGATIVE_INFINITY) < chainTs - 600_000) this.recent.delete(p);
  }
}

// ─────────────────────────── réseau ───────────────────────────

interface Parsed {
  owner?: string;
  data?: { parsed?: { info?: Record<string, unknown> } } | [string, string];
}
const pinfo = (a: Parsed | null | undefined) => (a && !Array.isArray(a.data) ? (a.data?.parsed?.info as Record<string, unknown> | undefined) : undefined);

export interface MintStatic {
  mint: string;
  coinCreator?: string;
  poolCreator: string;
  tokenProgram: string;
  decimals?: number;
  supply: number;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  extensions?: string[];
  name?: string;
  symbol?: string;
  uri?: string;
  creatorSol?: number;
}

/** ipfs.io refuse vite (429, essai du 09/12) : les URI IPFS passent tour à tour par plusieurs passerelles publiques. */
const IPFS_GATEWAYS = ['https://ipfs.io/ipfs/', 'https://dweb.link/ipfs/', 'https://gateway.pinata.cloud/ipfs/'];
let gw = 0;
export function ipfsAlternates(u: URL): URL[] {
  const m = /^\/ipfs\/(.+)$/.exec(u.pathname);
  if (!m) return [u];
  const order = IPFS_GATEWAYS.map((_, i) => IPFS_GATEWAYS[(gw + i) % IPFS_GATEWAYS.length]);
  gw++;
  return order.map((g) => new URL(`${g}${m[1]}`));
}

async function fetchJson(u0: URL): Promise<unknown> {
  let last: unknown;
  for (const u of ipfsAlternates(u0))
    try {
      return await fetchOne(u);
    } catch (e) {
      last = e;
    }
  throw last;
}

async function fetchOne(u: URL): Promise<unknown> {
  const res = await fetch(u, { signal: AbortSignal.timeout(4000), redirect: 'error' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const txt = await res.text();
  if (txt.length > 65_536) throw new Error('métadonnées trop grosses');
  return JSON.parse(txt);
}

/** Partie fixe d'un token (lue une fois par mint). */
export async function mintStatic(rpc: Rpc, pool: string, call: () => Promise<void>): Promise<{ s: MintStatic; quoteVault: string } | null> {
  await call();
  const acc = (await rpc('getAccountInfo', [pool, { encoding: 'base64' }])) as { value?: { data?: [string, string] } | null };
  const raw = acc?.value?.data?.[0];
  const p = raw ? decodePoolFull(Buffer.from(raw, 'base64')) : null;
  if (!p || p.quoteMint !== WSOL) return null;
  const mint = p.baseMint;
  await call();
  const m = (await rpc('getMultipleAccounts', [[mint, ...(p.coinCreator ? [p.coinCreator] : [])], { encoding: 'jsonParsed' }])) as { value?: Array<(Parsed & { lamports?: number }) | null> };
  const tk = m?.value?.[0];
  const ti = pinfo(tk);
  const ext = ti?.extensions as Array<{ extension?: string; state?: Record<string, unknown> }> | undefined;
  const s: MintStatic = {
    mint,
    poolCreator: p.creator,
    ...(p.coinCreator ? { coinCreator: p.coinCreator } : {}),
    tokenProgram: tk?.owner === TOKEN_PROGRAM ? 'spl' : tk?.owner === TOKEN_2022 ? 'token-2022' : (tk?.owner ?? 'inconnu'),
    decimals: ti?.decimals as number | undefined,
    supply: Number(ti?.supply ?? Number.NaN),
    mintAuthority: (ti?.mintAuthority as string | null | undefined) ?? null,
    freezeAuthority: (ti?.freezeAuthority as string | null | undefined) ?? null,
    ...(ext ? { extensions: ext.map((e) => e.extension ?? '?') } : {}),
    ...(p.coinCreator && m?.value?.[1] ? { creatorSol: (m.value[1].lamports ?? 0) / 1e9 } : p.coinCreator ? { creatorSol: 0 } : {}),
  };
  // métadonnées : extension Token-2022, sinon compte Metaplex
  let meta: { name: string; symbol: string; uri: string } | null = null;
  const tm = ext?.find((e) => e.extension === 'tokenMetadata')?.state;
  if (tm) meta = { name: String(tm.name ?? ''), symbol: String(tm.symbol ?? ''), uri: String(tm.uri ?? '') };
  else {
    const [pda] = PublicKey.findProgramAddressSync([Buffer.from('metadata'), new PublicKey(METAPLEX).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(METAPLEX));
    await call();
    const ma = (await rpc('getAccountInfo', [pda.toBase58(), { encoding: 'base64' }])) as { value?: { data?: [string, string] } | null };
    const md = ma?.value?.data?.[0];
    meta = md ? decodeMetaplexUri(Buffer.from(md, 'base64')) : null;
  }
  if (meta) {
    s.name = meta.name.slice(0, 40);
    s.symbol = meta.symbol.slice(0, 16);
    s.uri = meta.uri.slice(0, 200);
  }
  return { s, quoteVault: p.quoteVault };
}

/** Réseaux sociaux d'un token, lus À PART des photos (IPFS lent : 97 s de retard à l'essai du 09/12 quand c'était en ligne). */
export async function readSocials(uri: string): Promise<{ socials?: ReturnType<typeof socialsOf>; metaError?: string }> {
  const u = safeHttpsUri(uri);
  if (!u) return { metaError: 'uri non https' };
  try {
    return { socials: socialsOf(await fetchJson(u)) };
  } catch (e) {
    return { metaError: e instanceof Error ? e.message.slice(0, 80) : 'erreur' };
  }
}

/** Partie variable : plus gros détenteurs (2 requêtes). */
export async function holdersNow(rpc: Rpc, s: MintStatic, pool: string, call: () => Promise<void>): Promise<ReturnType<typeof holderStats>> {
  await call();
  const largest = (await rpc('getTokenLargestAccounts', [s.mint])) as { value?: Array<{ address: string; amount: string }> };
  const top = largest?.value ?? [];
  if (!top.length) return holderStats([], s.supply, pool, s.coinCreator);
  await call();
  const owners = (await rpc('getMultipleAccounts', [top.map((t) => t.address), { encoding: 'jsonParsed' }])) as { value?: Array<Parsed | null> };
  const hs: Holder[] = top.map((t, i) => ({ owner: String(pinfo(owners?.value?.[i])?.owner ?? '?'), amount: Number(t.amount) }));
  return holderStats(hs, s.supply, pool, s.coinCreator);
}

// ─────────────────────────── boucle ───────────────────────────

function parisDay(ms: number): string {
  return new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
}

async function main(): Promise<void> {
  const rpcUrl = process.env.RPC_URL ?? '';
  if (!/^https:\/\//.test(rpcUrl)) throw new Error('RPC_URL manquant (https)');
  const src = process.env.SNAP_SRC_DIR ?? 'logs';
  const out = process.env.SNAP_OUT_DIR ?? join(src, 'token-snapshots');
  mkdirSync(out, { recursive: true });
  const spacing = Number(process.env.SNAP_SPACING_MS ?? 700);
  const maxCalls = Number(process.env.SNAP_MAX_CALLS_DAY ?? 80_000);
  const sel = new Selector({ minReserveSol: Number(process.env.SNAP_MIN_RESERVE_SOL ?? 20), minSwaps60s: Number(process.env.SNAP_MIN_SWAPS_60S ?? 5), resnapMs: Number(process.env.SNAP_RESNAP_MIN ?? 30) * 60_000 });
  const rpc = makeRpc(rpcUrl, 10_000);

  // sens des pools : cache de la prod, relu en continu
  const quoteSol = new Set<string>();
  let mintsOff = 0;
  const readMints = () => {
    const f = join(src, 'pool-mints.jsonl');
    if (!existsSync(f)) return;
    const size = statSync(f).size;
    if (size <= mintsOff) return;
    const fd = openSync(f, 'r');
    const buf = Buffer.alloc(size - mintsOff);
    readSync(fd, buf, 0, buf.length, mintsOff);
    closeSync(fd);
    const txt = buf.toString('utf8');
    const lastNl = txt.lastIndexOf('\n');
    mintsOff += Buffer.byteLength(txt.slice(0, lastNl + 1));
    for (const l of txt.slice(0, lastNl + 1).split('\n'))
      if (l.includes('quote-sol'))
        try {
          quoteSol.add((JSON.parse(l) as { pool: string }).pool);
        } catch {}
  };

  // compteur d'appels et plafond journalier
  let day = parisDay(Date.now());
  let calls = 0;
  let lastCall = 0;
  const call = async () => {
    const d = parisDay(Date.now());
    if (d !== day) {
      day = d;
      calls = 0;
    }
    if (calls >= maxCalls) throw new Error('plafond journalier atteint');
    const wait = lastCall + spacing - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    calls++;
  };

  const statics = new Map<string, MintStatic | null>();
  const queue: Array<{ pool: string; chainTs: number; reserveSol: number; price: number; at: number }> = [];
  let snaps = 0;
  let errors = 0;

  // réseaux sociaux : file à part, 3 essais espacés de 10 min, résultat dans meta-JOUR.jsonl (jointure par mint)
  const metaQ: Array<{ mint: string; uri: string; tries: number; notBefore: number }> = [];
  void (async () => {
    for (;;) {
      const i = metaQ.findIndex((m) => m.notBefore <= Date.now());
      if (i < 0) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      const m = metaQ.splice(i, 1)[0];
      if (!m) continue;
      const r = await readSocials(m.uri);
      if (r.socials || m.tries >= 2) appendFileSync(join(out, `meta-${parisDay(Date.now())}.jsonl`), `${JSON.stringify({ at: new Date().toISOString(), mint: m.mint, tries: m.tries + 1, ...r })}\n`);
      else metaQ.push({ ...m, tries: m.tries + 1, notBefore: Date.now() + 600_000 });
      if (metaQ.length > 2000) metaQ.shift();
    }
  })();

  const worker = async () => {
    for (;;) {
      // la plus récente d'abord : une photo doit coller au moment choisi
      const job = queue.pop();
      if (!job) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      // une photo trop vieille ne correspond plus au moment choisi : on la saute
      if (Date.now() - job.at > 30_000) continue;
      try {
        let st = statics.get(job.pool);
        if (st === undefined) {
          const r = await mintStatic(rpc, job.pool, call);
          st = r ? r.s : null;
          statics.set(job.pool, st);
          if (st?.uri) metaQ.push({ mint: st.mint, uri: st.uri, tries: 0, notBefore: 0 });
        }
        if (!st) continue;
        const h = await holdersNow(rpc, st, job.pool, call);
        appendFileSync(join(out, `snap-${parisDay(Date.now())}.jsonl`), `${JSON.stringify({ at: new Date().toISOString(), lagMs: Date.now() - job.at, pool: job.pool, chainTs: job.chainTs, reserveSol: job.reserveSol, price: job.price, ...st, holders: h })}\n`);
        snaps++;
      } catch (e) {
        errors++;
        const msg = e instanceof Error ? e.message : String(e);
        if (msg === 'plafond journalier atteint') await new Promise((r) => setTimeout(r, 60_000));
        else if (msg === '429') await new Promise((r) => setTimeout(r, 5000));
      }
    }
  };
  void worker();

  // lecture en continu du fichier de swaps le plus récent de la prod
  let file = '';
  let off = 0;
  let rest = '';
  const newest = () =>
    readdirSync(src)
      .filter((f) => /^pumpswap-\d{4}-\d{2}-\d{2}T.*\.jsonl$/.test(f))
      .sort()
      .pop();
  setInterval(() => console.log(`${new Date().toISOString()} photos ${snaps} erreurs ${errors} file ${queue.length} appels du jour ${calls}/${maxCalls} tokens ${statics.size}`), 600_000);
  for (;;) {
    readMints();
    const n = newest();
    if (n && n !== file) {
      file = n;
      off = statSync(join(src, n)).size; // on part de maintenant (pas de photos du passé)
      rest = '';
    }
    if (file) {
      const size = statSync(join(src, file)).size;
      if (size > off) {
        const fd = openSync(join(src, file), 'r');
        const buf = Buffer.alloc(Math.min(size - off, 32 * 1024 * 1024));
        readSync(fd, buf, 0, buf.length, off);
        closeSync(fd);
        off += buf.length;
        const lines = (rest + buf.toString('utf8')).split('\n');
        rest = lines.pop() ?? '';
        let lastTs = 0;
        for (const l of lines) {
          if (!l) continue;
          let s: { pool: string; chainTs: number; poolBase: number; poolQuote: number };
          try {
            s = JSON.parse(l);
          } catch {
            continue;
          }
          if (!quoteSol.has(s.pool)) continue;
          lastTs = s.chainTs;
          const reserveSol = s.poolQuote / 1e9;
          if (sel.feed(s.pool, s.chainTs, reserveSol)) {
            queue.push({ pool: s.pool, chainTs: s.chainTs, reserveSol, price: s.poolQuote / s.poolBase, at: Date.now() });
            if (queue.length > 300) queue.shift();
          }
        }
        if (lastTs) sel.prune(lastTs);
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

if (process.argv[1]?.endsWith('token-snapshots.ts')) void main();
