/**
 * Enregistreur de liquidité PumpSwap (LECTURE SEULE, RPC public, argent fictif — ajouté le 25/11 au soir).
 * Indépendant des bots : il ne lit que le fichier de swaps bruts qu'écrit pumpswap-main.ts et interroge le RPC.
 *
 * Pourquoi : le 25/11, les 18 pertes à −99 % de la Règle A sont des retraits de liquidité (réserve SOL → 0 en une
 * transaction), tous dans des pools créés par un portefeuille. Les événements Deposit/Withdraw ne sont pas décodés
 * et l'état des jetons LP au moment de l'entrée ne peut pas être reconstruit après coup. On l'enregistre donc :
 * toutes les 60 s, pour les pools les plus actifs (≥ 50 swaps sur 10 min), `lp_supply` (compte Pool, octet 203)
 * et les VRAIES réserves des deux coffres du pool (comptes SPL, montant à l'octet 64). Une baisse des coffres sans
 * swap correspondant = retrait de liquidité.
 *
 * Ménage le RPC public partagé avec les bots : ≤ 9 requêtes par minute, une seule à la fois, pause qui double
 * (jusqu'à 60 s) en cas de refus 429. Sortie : logs/lp-watch-AAAAMMJJ.jsonl (une ligne par changement).
 *   LPW_END="2026-11-26 16:00:00"  LPW_POOLS=300  LPW_PERIOD_SEC=60
 */
import { appendFileSync, closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { base58 } from './2-parser/pumpswap';
import { env } from './shared/env';

/** Champs utiles du compte Pool PumpSwap (vérifiés on-chain le 25/11 : 301 octets). */
export function decodePool(d: Buffer): { creator: string; baseMint: string; quoteMint: string; lpMint: string; baseVault: string; quoteVault: string; lpSupply: number } | null {
  if (d.length < 211) return null;
  return {
    creator: base58(d.subarray(11, 43)),
    baseMint: base58(d.subarray(43, 75)),
    quoteMint: base58(d.subarray(75, 107)),
    lpMint: base58(d.subarray(107, 139)),
    baseVault: base58(d.subarray(139, 171)),
    quoteVault: base58(d.subarray(171, 203)),
    lpSupply: Number(d.readBigUInt64LE(203)),
  };
}

/** Montant d'un compte de jetons SPL (dataSlice offset 64, longueur 8). */
export function decodeAmount(d: Buffer): number | null {
  return d.length >= 8 ? Number(d.readBigUInt64LE(0)) : null;
}

/** Pools les plus actifs sur la fenêtre (comptage glissant des swaps lus dans le fichier brut). */
export class Activity {
  private readonly hits = new Map<string, number[]>();
  add(pool: string, t: number): void {
    const l = this.hits.get(pool) ?? [];
    l.push(t);
    this.hits.set(pool, l);
  }
  top(now: number, windowMs: number, minSwaps: number, n: number): string[] {
    const out: Array<[string, number]> = [];
    for (const [p, l] of this.hits) {
      while (l.length && (l[0] ?? now) < now - windowMs) l.shift();
      if (!l.length) this.hits.delete(p);
      else if (l.length >= minSwaps) out.push([p, l.length]);
    }
    return out.sort((a, b) => b[1] - a[1]).slice(0, n).map(([p]) => p);
  }
}

async function main(): Promise<void> {
  env.load();
  if (!env.bool('DRY_RUN', true)) {
    console.error('DRY_RUN=false refusé : ce projet ne contient aucune exécution réelle.');
    process.exit(1);
  }
  const rpcUrl = env.str('RPC_URL', 'https://api.mainnet-beta.solana.com');
  const end = new Date(env.str('LPW_END', '2026-11-26 16:00:00').replace(' ', 'T')).getTime();
  const nPools = env.num('LPW_POOLS', 300);
  const period = env.num('LPW_PERIOD_SEC', 60) * 1000;
  const logDir = env.str('LOG_DIR', 'logs');
  const d0 = new Date(); // date LOCALE (Paris) : à 00h01 le 26/11, l'heure UTC est encore le 25/11
  const stamp = `${d0.getFullYear()}${String(d0.getMonth() + 1).padStart(2, '0')}${String(d0.getDate()).padStart(2, '0')}`;
  const outFile = join(logDir, `lp-watch-${stamp}.jsonl`);
  const act = new Activity();
  const meta = new Map<string, { baseVault: string; quoteVault: string; creator: string; baseMint: string; quoteMint: string }>();
  const last = new Map<string, string>();
  let file = '';
  let offset = 0;
  let rest = '';
  let backoff = 0;
  let calls = 0;
  let refused = 0;

  const rpc = async (accounts: string[], slice: { offset: number; length: number } | null): Promise<(Buffer | null)[] | null> => {
    if (backoff) await new Promise((r) => setTimeout(r, backoff));
    calls++;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 15_000);
      const res = await fetch(rpcUrl, {
        method: 'POST',
        signal: ctl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [accounts, { encoding: 'base64', ...(slice ? { dataSlice: slice } : {}) }] }),
      });
      clearTimeout(t);
      if (res.status === 429) {
        refused++;
        backoff = Math.min(60_000, Math.max(2_000, backoff * 2));
        return null;
      }
      const j = (await res.json()) as { result?: { value?: ({ data: [string, string] } | null)[] } };
      backoff = Math.max(0, Math.floor(backoff / 2));
      return (j.result?.value ?? []).map((v) => (v ? Buffer.from(v.data[0], 'base64') : null));
    } catch {
      refused++;
      backoff = Math.min(60_000, Math.max(2_000, backoff * 2));
      return null;
    }
  };

  /** Lit la suite du fichier de swaps bruts le plus récent (celui que pumpswap-main.ts écrit en ce moment). */
  const readNew = (): void => {
    const latest = readdirSync(logDir)
      .filter((f) => /^pumpswap-20\d\d-.*Z\.jsonl$/.test(f))
      .sort()
      .at(-1);
    if (!latest) return;
    if (latest !== file) {
      file = latest;
      offset = 0;
      rest = '';
    }
    const p = join(logDir, file);
    const size = statSync(p).size;
    if (size <= offset) return;
    const fd = openSync(p, 'r');
    const buf = Buffer.alloc(Math.min(size - offset, 64 * 1024 * 1024));
    readSync(fd, buf, 0, buf.length, offset);
    closeSync(fd);
    offset += buf.length;
    const lines = (rest + buf.toString('utf8')).split('\n');
    rest = lines.pop() ?? '';
    const now = Date.now();
    for (const l of lines) {
      const m = /"pool":"([^"]+)"/.exec(l);
      if (m?.[1]) act.add(m[1], now);
    }
  };

  console.log(`${new Date().toISOString()} lp-watch : jusqu'à ${new Date(end).toISOString()}, ${nPools} pools max, toutes les ${period / 1000} s → ${outFile}`);
  while (Date.now() < end) {
    const t0 = Date.now();
    readNew();
    const pools = act.top(Date.now(), 600_000, 50, nPools);
    // 1. comptes Pool (lp_supply ; coffres et créateur mémorisés)
    const lp = new Map<string, number>();
    for (let i = 0; i < pools.length; i += 100) {
      const batch = pools.slice(i, i + 100);
      const r = await rpc(batch, null);
      if (!r) continue;
      batch.forEach((pool, k) => {
        const d = r[k];
        const dec = d ? decodePool(d) : null;
        if (!dec) return;
        lp.set(pool, dec.lpSupply);
        if (!meta.has(pool)) meta.set(pool, dec);
      });
    }
    // 2. vraies réserves des coffres
    const vaults = pools.flatMap((p) => {
      const m = meta.get(p);
      return m ? [m.baseVault, m.quoteVault] : [];
    });
    const amount = new Map<string, number>();
    for (let i = 0; i < vaults.length; i += 100) {
      const batch = vaults.slice(i, i + 100);
      const r = await rpc(batch, { offset: 64, length: 8 });
      if (!r) continue;
      batch.forEach((v, k) => {
        const d = r[k];
        const a = d ? decodeAmount(d) : null;
        if (a !== null) amount.set(v, a);
      });
    }
    const ts = Date.now();
    for (const pool of pools) {
      const m = meta.get(pool);
      if (!m || !lp.has(pool)) continue;
      const row = { lpSupply: lp.get(pool), baseVault: amount.get(m.baseVault), quoteVault: amount.get(m.quoteVault) };
      const key = JSON.stringify(row);
      if (last.get(pool) === key) continue;
      const first = !last.has(pool);
      last.set(pool, key);
      appendFileSync(outFile, JSON.stringify({ ts, pool, ...row, ...(first ? { creator: m.creator, baseMint: m.baseMint, quoteMint: m.quoteMint } : {}) }) + '\n');
    }
    if (Math.floor(ts / 600_000) !== Math.floor(t0 / 600_000) || calls <= 10)
      console.log(`${new Date().toISOString()} pools suivis ${pools.length}, connus ${meta.size}, requêtes ${calls}, refus ${refused}, pause ${backoff} ms, fichier ${file}`);
    await new Promise((r) => setTimeout(r, Math.max(1000, period - (Date.now() - t0))));
  }
  console.log(`${new Date().toISOString()} lp-watch terminé : ${meta.size} pools, ${calls} requêtes, ${refused} refus`);
}

if (process.argv[1]?.endsWith('lp-watch.ts')) await main();
