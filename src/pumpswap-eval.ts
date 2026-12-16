/**
 * Évaluation de fin de journée PumpSwap (protocole pré-enregistré, JOURNAL.md 24/11 20h40). ARGENT FICTIF.
 *
 *   npm run pumpswap:eval                                   → swaps bruts du jour (EVAL_DAY=2026-11-25)
 *   EVAL_FILES=logs/pumpswap-a.jsonl,logs/pumpswap-b.jsonl npm run pumpswap:eval
 *
 * Rejoue les swaps enregistrés, dans l'ordre d'arrivée, avec le même moteur que le live :
 *   - Règle A (seule règle décisionnelle) ;
 *   - V1 (SL −6 % / TP +12 %) et V2 (A + ≥ 8 acheteurs uniques en 60 s), en ombre, jamais décisionnelles ;
 *   - EVAL_RANDOM (1 000) témoins aléatoires : même instant que chaque signal de A, pool éligible tiré au hasard.
 * Critères (fixés avant) : ≥ 100 trades, moyenne nette > 0, p < 0,05 contre le hasard, moyenne sans le meilleur
 * trade > 0, ≥ 60 % des heures positives. Drawdown max rapporté.
 */
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { logStream } from './shared/log-files';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { swapOrienter } from './shared/oriented-swaps';
import type { Swap } from './2-parser/pumpswap';
import { ECO_EXEC, PoolBook, PumpSwapTrader, RULE_A, type PumpSwapRule, type PumpSwapTrade } from './3-strategy/pumpswap-momentum';
import { dayFiles, tradingDay } from './shared/day-files';
import { env } from './shared/env';
import { Rng } from './shared/rng';

env.load();
const LOG_DIR = env.str('LOG_DIR', 'logs');
const DAY = env.str('EVAL_DAY', '2026-11-25');
const N_RANDOM = env.num('EVAL_RANDOM', 1000);
const exec = { ...ECO_EXEC, feedLagMs: env.num('FEED_SIM_LAG_MS', 400) };

export const RULE_V1: PumpSwapRule = { ...RULE_A, stopLossPct: 6, takeProfitPct: 12 };
export const V2_MIN_BUYERS = 8;

function files(): string[] {
  const list = env.list('EVAL_FILES');
  if (list.length) return list;
  if (DAY !== '2026-11-25' && env.str('DAY_FROM') === '') {
    // ancien mode : préfixe de nom (tests sur des fichiers précis)
    return readdirSync(LOG_DIR).filter((f) => f.startsWith(`pumpswap-${DAY}`) && f.endsWith('.jsonl')).sort().map((f) => join(LOG_DIR, f));
  }
  const d = tradingDay((k, v) => env.str(k, v));
  return dayFiles(LOG_DIR, 'pumpswap-20', d.from, d.to); // « pumpswap-20… » : swaps bruts, pas les journaux de trades
}

/** Acheteurs uniques sur la fenêtre, par pool (pour V2). */
class Buyers {
  private readonly byPool = new Map<string, Array<{ tc: number; user: string }>>();
  add(pool: string, tc: number, user: string, isBuy: boolean): void {
    if (!isBuy) return;
    const l = this.byPool.get(pool) ?? [];
    l.push({ tc, user });
    while (l.length && (l[0]?.tc ?? tc) < tc - RULE_A.windowMs) l.shift();
    this.byPool.set(pool, l);
  }
  unique(pool: string, now: number): number {
    return new Set((this.byPool.get(pool) ?? []).filter((b) => b.tc >= now - RULE_A.windowMs).map((b) => b.user)).size;
  }
}

/** Distribue les swaps aux seuls traders concernés (pool détenu ou ordre en attente) : 1 000 témoins restent rapides. */
class Dispatch {
  private readonly byPool = new Map<string, Set<PumpSwapTrader>>();
  private readonly busy = new Set<PumpSwapTrader>();
  private readonly pools = new Map<PumpSwapTrader, Set<string>>();
  refresh(t: PumpSwapTrader): void {
    for (const p of this.pools.get(t) ?? []) this.byPool.get(p)?.delete(t);
    const h = t.holding();
    this.pools.set(t, h);
    if (h.size === 0) this.busy.delete(t);
    else this.busy.add(t);
    for (const p of h) {
      const s = this.byPool.get(p) ?? new Set();
      s.add(t);
      this.byPool.set(p, s);
    }
  }
  onSwap(s: Swap): void {
    for (const t of [...(this.byPool.get(s.pool) ?? [])]) {
      t.onSwap(s);
      this.refresh(t);
    }
  }
  /** Horloge : ordres sur pools silencieux, durées max. */
  tick(): void {
    for (const t of [...this.busy]) {
      t.onSwap(undefined);
      this.refresh(t);
    }
  }
}

interface Stats {
  name: string;
  trades: number;
  meanPct: number;
  netSol: number;
  netPerTradePct: number;
  withoutBestPct: number;
  hoursPositive: number;
  hours: number;
  maxDrawdownSol: number;
  failedTx: number;
}

/** Correspondance temps « slot » (slot × 400 ms) → heure réelle du bloc, échantillonnée chaque minute. */
const anchors: Array<{ tc: number; chainTs: number }> = [];
function realTime(tc: number): number {
  let lo = 0;
  let hi = anchors.length - 1;
  if (hi < 0) return tc;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((anchors[mid]?.tc ?? 0) <= tc) lo = mid;
    else hi = mid - 1;
  }
  const a = anchors[lo] ?? { tc, chainTs: tc };
  return a.chainTs + (tc - a.tc);
}

function stats(t: PumpSwapTrader): Stats {
  const tr = t.trades;
  const n = tr.length;
  const pct = tr.map((x) => x.pnlPct);
  const best = n ? Math.max(...pct) : 0;
  const hours = new Map<number, number>();
  for (const x of tr) {
    const h = Math.floor(realTime(x.entryTc) / 3_600_000);
    hours.set(h, (hours.get(h) ?? 0) + x.pnlSol);
  }
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const x of [...tr].sort((a, b) => a.exitTc - b.exitTc)) {
    cum += x.pnlSol;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  const netSol = t.balance - exec.startBalanceSol; // transactions ratées comprises
  return {
    name: t.name,
    trades: n,
    meanPct: n ? pct.reduce((a, x) => a + x, 0) / n : 0,
    netSol,
    netPerTradePct: n ? (netSol / n / exec.positionSol) * 100 : 0,
    withoutBestPct: n > 1 ? (pct.reduce((a, x) => a + x, 0) - best) / (n - 1) : 0,
    hoursPositive: [...hours.values()].filter((v) => v > 0).length,
    hours: hours.size,
    maxDrawdownSol: dd,
    failedTx: t.failedTx,
  };
}

async function main(): Promise<void> {
  const list = files();
  if (list.length === 0) throw new Error(`aucun fichier logs/pumpswap-${DAY}*.jsonl (ou EVAL_FILES vide)`);
  const book = new PoolBook();
  const buyers = new Buyers();
  const A = new PumpSwapTrader('Règle A', book, RULE_A, exec, 7);
  const V1 = new PumpSwapTrader('V1 SL6/TP12 (ombre)', book, RULE_V1, exec, 7);
  const V2 = new PumpSwapTrader('V2 A + 8 acheteurs (ombre)', book, RULE_A, exec, 7);
  const randoms = Array.from({ length: N_RANDOM }, (_, i) => new PumpSwapTrader(`hasard ${i}`, book, RULE_A, exec, 1000 + i));
  const rng = new Rng(2026);
  const dispatch = new Dispatch();
  const all = [A, V1, V2];
  let swaps = 0;
  let signals = 0;
  let lastTick = 0;
  let lastPrune = 0;

  const orientSwap = await swapOrienter(list, RULE_A.minSwaps);
  for (const f of list) {
    const rl = createInterface({ input: logStream(f) });
    for await (const line of rl) {
      let s: Swap;
      try {
        const e = JSON.parse(line) as Swap & { ts: number };
        if (typeof e.slot !== 'number' || typeof e.pool !== 'string') continue;
        const o = orientSwap({ ...e, receivedAt: e.ts });
        if (!o) continue;
        s = o;
      } catch {
        continue; // ligne tronquée
      }
      if (!book.apply(s)) continue;
      swaps++;
      const now = book.now;
      buyers.add(s.pool, now, s.user, s.isBuy);
      if (s.chainTs > 0 && (anchors.length === 0 || now - (anchors.at(-1)?.tc ?? 0) >= 60_000)) anchors.push({ tc: now, chainTs: s.chainTs });
      const sig = book.eligible(s.pool, RULE_A) && book.netBuySol(s.pool, RULE_A.windowMs) > RULE_A.netBuySol;
      if (sig && A.canEnter(s.pool, now)) {
        signals++;
        A.enter(s.pool, now);
        const pools = [...book.pools.keys()].filter((k) => book.eligible(k, RULE_A));
        for (const r of randoms) {
          const free = pools.filter((k) => r.canEnter(k, now));
          if (free.length) {
            r.enter(rng.pick(free), now);
            dispatch.refresh(r);
          }
        }
      }
      if (sig && V1.canEnter(s.pool, now)) V1.enter(s.pool, now);
      if (sig && V2.canEnter(s.pool, now) && buyers.unique(s.pool, now) >= V2_MIN_BUYERS) V2.enter(s.pool, now);
      for (const t of all) t.onSwap(s);
      dispatch.onSwap(s);
      if (now - lastTick >= 1000) {
        lastTick = now;
        dispatch.tick();
      }
      if (now - lastPrune > 60_000) {
        lastPrune = now;
        const keep = new Set<string>();
        for (const t of [...all, ...randoms]) for (const p of t.holding()) keep.add(p);
        book.prune(keep);
      }
    }
    console.error(`  ${f} : ${swaps} swaps, ${signals} signaux`);
  }
  for (const t of [...all, ...randoms]) t.closeAll();

  const sA = stats(A);
  const randomMeans = randoms.map((r) => stats(r)).filter((r) => r.trades > 0).map((r) => r.meanPct);
  const p = randomMeans.length ? randomMeans.filter((m) => m >= sA.meanPct).length / randomMeans.length : Number.NaN;
  const randomAvg = randomMeans.length ? randomMeans.reduce((a, x) => a + x, 0) / randomMeans.length : Number.NaN;
  const checks = {
    'au moins 100 trades': sA.trades >= 100,
    'moyenne nette par trade > 0': sA.meanPct > 0 && sA.netSol > 0,
    'p < 0,05 contre le hasard': p < 0.05,
    'moyenne sans le meilleur trade > 0': sA.withoutBestPct > 0,
    '≥ 60 % des heures positives': sA.hours > 0 && sA.hoursPositive >= Math.ceil(0.6 * sA.hours),
  };
  const adopted = Object.values(checks).every(Boolean);

  const f2 = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;
  const lines: string[] = [];
  lines.push(`# Évaluation PumpSwap — ${DAY} — argent fictif`, '');
  lines.push(`Fichiers : ${list.length}, swaps retenus : ${swaps}, signaux de la Règle A : ${signals}, témoins aléatoires : ${randomMeans.length}`, '');
  lines.push('| Règle | Trades | Moy./trade | Net (tx ratées incl.) | Sans le meilleur | Heures + | Drawdown max |', '|---|---|---|---|---|---|---|');
  for (const s of [sA, stats(V1), stats(V2)]) {
    lines.push(`| ${s.name} | ${s.trades} | ${f2(s.meanPct)} % | ${f2(s.netSol)} SOL (${f2(s.netPerTradePct)} %/trade) | ${f2(s.withoutBestPct)} % | ${s.hoursPositive}/${s.hours} | −${s.maxDrawdownSol.toFixed(3)} SOL |`);
  }
  lines.push(`| hasard (moyenne de ${randomMeans.length}) | — | ${f2(randomAvg)} % | — | — | — | — |`, '');
  lines.push(`p (part des témoins aléatoires au moins aussi bons que A) = ${Number.isFinite(p) ? p.toFixed(3) : 'n/a'}`, '');
  lines.push('## Critères de la Règle A (fixés le 24/11)', '');
  for (const [k, v] of Object.entries(checks)) lines.push(`- ${v ? '✅' : '❌'} ${k}`);
  lines.push('', `## Verdict : **${adopted ? 'ADOPTÉ — refaire une 2ᵉ journée identique en argent fictif avant toute autre décision' : 'REJETÉ — aucun argent réel ; analyser les pertes, les variantes ne sont que des pistes pour une nouvelle journée'}**`);
  lines.push('', 'V1 et V2 sont calculées en ombre : elles ne décident rien (choisir la meilleure de 3 sur la même journée = risque de chance).');
  const text = lines.join('\n');
  console.log(text);

  mkdirSync(LOG_DIR, { recursive: true });
  const out = join(LOG_DIR, `pumpswap-eval-${DAY}.json`);
  writeFileSync(out, JSON.stringify({ day: DAY, files: list, swaps, signals, A: sA, V1: stats(V1), V2: stats(V2), random: { n: randomMeans.length, meanPct: randomAvg, p }, checks, adopted }, null, 2));
  appendFileSync(join(LOG_DIR, `pumpswap-eval-${DAY}.md`), text + '\n');
  console.log(`\nDétails : ${out}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});

export type { PumpSwapTrade };
