/**
 * Rejeu PumpSwap avec le SENS DES POOLS (correction du 25/11, 09h : beaucoup de pools ont le WSOL en base).
 * Utilisé par les scripts hors ligne (duel, tournoi, éval de fin de journée) qui lisent PoolBook / PumpSwapTrader
 * directement et n'avaient pas la correction (seul PumpSwapEngine l'avait) : leurs chiffres PumpSwap étaient faux.
 *
 * 1. compte les swaps par pool dans les fichiers ;
 * 2. résout le sens des pools assez actifs pour devenir éligibles (≥ minSwaps), via le même cache que le live
 *    (logs/pool-mints.jsonl) et, pour ceux qui manquent, le RPC public en lecture seule ;
 * 3. renvoie une fonction qui remet chaque swap à l'endroit (null = à ignorer : pool non coté en SOL, ou trop
 *    peu actif pour être résolu — il n'aurait jamais pu être tradé).
 */
import { logStream } from './log-files';
import { createInterface } from 'node:readline';
import { orient, PoolMints } from '../1-data/pool-mints';
import type { Swap } from '../2-parser/pumpswap';

export interface Orienter {
  (s: Swap): Swap | null;
  stats: { flipped: number; notSol: number; unresolved: number; pools: number; rpcErrors: number };
}

export async function swapOrienter(files: string[], minSwaps: number, cacheFile = 'logs/pool-mints.jsonl', rpcUrl = process.env.RPC_URL ?? 'https://api.mainnet-beta.solana.com'): Promise<Orienter> {
  const mints = new PoolMints(rpcUrl, cacheFile);
  const n = new Map<string, number>();
  for (const f of files) {
    for await (const line of createInterface({ input: logStream(f) })) {
      const m = /"pool":"([^"]+)"/.exec(line);
      if (m?.[1]) n.set(m[1], (n.get(m[1]) ?? 0) + 1);
    }
  }
  const wanted = [...n].filter(([p, c]) => c >= minSwaps && !mints.map.has(p)).map(([p]) => p);
  if (wanted.length) await mints.resolveAll(wanted);
  const stats = { flipped: 0, notSol: 0, unresolved: 0, pools: [...n].filter(([, c]) => c >= minSwaps).length, rpcErrors: mints.errors + mints.timeouts };
  const fn = ((s: Swap) => {
    const o = mints.map.get(s.pool);
    if (o === undefined) {
      stats.unresolved++;
      return null;
    }
    const r = orient(s, o);
    if (!r) stats.notSol++;
    else if (o === 'base-sol') stats.flipped++;
    return r;
  }) as Orienter;
  fn.stats = stats;
  return fn;
}
