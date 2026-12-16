/**
 * Tournoi PumpSwap (pré-enregistré le 24/11, 21h45, JOURNAL.md). ARGENT FICTIF.
 *
 *   npm run tournoi                    → journée du 25/11 : sélection 00h-08h, confirmation 08h-16h (heure de Paris)
 *   TOURNOI_FILES=a.jsonl TOURNOI_SPLIT=2026-11-24T14:20:00+01:00 DAY_FROM=… DAY_TO=… npm run tournoi
 *
 * 33 stratégies (27 momentum, 6 rebond) jouent les mêmes swaps enregistrés, avec la même exécution que le live.
 * La gagnante de la matinée est jugée sur l'après-midi contre TOURNOI_RANDOM témoins aléatoires.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { logStream } from './shared/log-files';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { swapOrienter } from './shared/oriented-swaps';
import type { Swap } from './2-parser/pumpswap';
import { ECO_EXEC, PoolBook, PumpSwapTrader, RULE_A, type PumpSwapRule } from './3-strategy/pumpswap-momentum';
import { BuyerWindow } from './3-strategy/pumpswap-v3';
import { dayFiles, tradingDay } from './shared/day-files';
import { env } from './shared/env';
import { Rng } from './shared/rng';

env.load();
const DIR = env.str('LOG_DIR', 'logs');
const DAY = tradingDay((k, v) => env.str(k, v));
const SPLIT = Date.parse(env.str('TOURNOI_SPLIT', '2026-11-25T08:00:00+01:00'));
const N_RANDOM = env.num('TOURNOI_RANDOM', 1000);
const MIN_SELECT = env.num('TOURNOI_MIN_SELECT_TRADES', 40);
const MIN_CONFIRM = env.num('TOURNOI_MIN_CONFIRM_TRADES', 50);
const OUT = env.str('TOURNOI_OUT', join(DIR, 'tournoi-2026-11-25.md'));
const exec = { ...ECO_EXEC, feedLagMs: env.num('FEED_SIM_LAG_MS', 400) };
const START = exec.startBalanceSol;

export interface Candidate {
  key: string;
  family: 'momentum' | 'rebond';
  threshold: number;
  minBuyers: number;
  rule: PumpSwapRule;
}

const EXITS = [
  { tag: 'E1 SL5/TP10/10min', stopLossPct: 5, takeProfitPct: 10, maxHoldMs: 600_000 },
  { tag: 'E2 SL4/TP8/5min', stopLossPct: 4, takeProfitPct: 8, maxHoldMs: 300_000 },
  { tag: 'E3 SL8/TP16/15min', stopLossPct: 8, takeProfitPct: 16, maxHoldMs: 900_000 },
];

export function candidates(): Candidate[] {
  const out: Candidate[] = [];
  for (const e of EXITS) {
    const rule: PumpSwapRule = { ...RULE_A, stopLossPct: e.stopLossPct, takeProfitPct: e.takeProfitPct, maxHoldMs: e.maxHoldMs };
    for (const t of [3, 5, 8]) for (const u of [0, 8, 15]) out.push({ key: `momentum T${t} U${u} ${e.tag}`, family: 'momentum', threshold: t, minBuyers: u, rule });
    for (const t of [5, 10]) out.push({ key: `rebond T${t} ${e.tag}`, family: 'rebond', threshold: t, minBuyers: 0, rule });
  }
  return out;
}

function files(): string[] {
  const list = env.list('TOURNOI_FILES');
  return list.length ? list : dayFiles(DIR, 'pumpswap-20', DAY.from, DAY.to);
}

interface Result {
  key: string;
  trades: number;
  pnlSol: number;
  meanPct: number;
  withoutBestPct: number;
  hoursPositive: number;
  hours: number;
  p?: number;
}

/** Une passe sur les swaps dont l'heure de bloc est dans [from, to[. `randomFor` : la stratégie dont on imite les instants. */
async function pass(list: string[], from: number, to: number, cands: Candidate[], randomFor?: Candidate): Promise<Result[]> {
  const book = new PoolBook();
  const buyers = new BuyerWindow(RULE_A.windowMs);
  const traders = cands.map((c, i) => new PumpSwapTrader(c.key, book, c.rule, exec, 7 + i));
  const randoms = randomFor ? Array.from({ length: N_RANDOM }, (_, i) => new PumpSwapTrader(`h${i}`, book, randomFor.rule, exec, 9000 + i)) : [];
  const rng = new Rng(2026);
  const anchors: Array<{ tc: number; chainTs: number }> = [];
  const byPool = new Map<string, Set<PumpSwapTrader>>();
  const held = new Map<PumpSwapTrader, Set<string>>();
  const busy = new Set<PumpSwapTrader>();
  const refresh = (t: PumpSwapTrader) => {
    for (const p of held.get(t) ?? []) byPool.get(p)?.delete(t);
    const h = t.holding();
    held.set(t, h);
    if (h.size) busy.add(t);
    else busy.delete(t);
    for (const p of h) (byPool.get(p) ?? byPool.set(p, new Set()).get(p))?.add(t);
  };
  const signal = (c: Candidate, pool: string, now: number): boolean => {
    if (!book.eligible(pool, c.rule)) return false;
    const net = book.netBuySol(pool, c.rule.windowMs);
    if (c.family === 'rebond') return net < -c.threshold;
    return net > c.threshold && (c.minBuyers === 0 || buyers.unique(pool, now) >= c.minBuyers);
  };
  let lastTick = 0;
  let lastPrune = 0;
  const orientSwap = await swapOrienter(list, RULE_A.minSwaps);
  for (const f of list) {
    for await (const line of createInterface({ input: logStream(f) })) {
      let s: Swap;
      try {
        const e = JSON.parse(line) as Swap & { ts: number };
        if (typeof e.slot !== 'number' || typeof e.pool !== 'string' || !(e.chainTs >= from && e.chainTs < to)) continue;
        const o = orientSwap({ ...e, receivedAt: e.ts });
        if (!o) continue;
        s = o;
      } catch {
        continue;
      }
      if (!book.apply(s)) continue;
      const now = book.now;
      buyers.add(s.pool, now, s.user, s.isBuy);
      if (anchors.length === 0 || now - (anchors.at(-1)?.tc ?? 0) >= 60_000) anchors.push({ tc: now, chainTs: s.chainTs });
      cands.forEach((c, i) => {
        const t = traders[i];
        if (!t || !t.canEnter(s.pool, now) || !signal(c, s.pool, now)) return;
        t.enter(s.pool, now);
        if (c === randomFor) {
          const pools = [...book.pools.keys()].filter((k) => book.eligible(k, c.rule));
          for (const r of randoms) {
            const free = pools.filter((k) => r.canEnter(k, now));
            if (free.length) {
              r.enter(rng.pick(free), now);
              refresh(r);
            }
          }
        }
      });
      for (const t of traders) t.onSwap(s);
      for (const t of [...(byPool.get(s.pool) ?? [])]) {
        t.onSwap(s);
        refresh(t);
      }
      if (now - lastTick >= 1000) {
        lastTick = now;
        for (const t of [...busy]) {
          t.onSwap(undefined);
          refresh(t);
        }
      }
      if (now - lastPrune > 60_000) {
        lastPrune = now;
        const keep = new Set<string>();
        for (const t of traders) for (const p of t.holding()) keep.add(p);
        for (const h of held.values()) for (const p of h) keep.add(p);
        book.prune(keep);
        buyers.forget((k) => book.pools.has(k));
      }
    }
  }
  for (const t of [...traders, ...randoms]) t.closeAll();
  const real = (tc: number) => {
    let a = anchors[0];
    for (const x of anchors) if (x.tc <= tc) a = x;
    return a ? a.chainTs + (tc - a.tc) : tc;
  };
  const randomMeans = randoms.filter((r) => r.trades.length).map((r) => r.trades.reduce((a, x) => a + x.pnlPct, 0) / r.trades.length);
  return traders.map((t, i) => {
    const pct = t.trades.map((x) => x.pnlPct);
    const n = pct.length;
    const sum = pct.reduce((a, x) => a + x, 0);
    const hours = new Map<number, number>();
    for (const x of t.trades) {
      const h = Math.floor(real(x.entryTc) / 3_600_000);
      hours.set(h, (hours.get(h) ?? 0) + x.pnlSol);
    }
    const r: Result = {
      key: cands[i]?.key ?? t.name,
      trades: n,
      pnlSol: t.balance - START,
      meanPct: n ? sum / n : 0,
      withoutBestPct: n > 1 ? (sum - Math.max(...pct)) / (n - 1) : 0,
      hoursPositive: [...hours.values()].filter((v) => v > 0).length,
      hours: hours.size,
    };
    if (cands[i] === randomFor) r.p = randomMeans.length ? randomMeans.filter((m) => m >= r.meanPct).length / randomMeans.length : Number.NaN;
    return r;
  });
}

const f2 = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;
const pctCap = (sol: number) => `${f2((sol / START) * 100)} %`;

async function main(): Promise<void> {
  const list = files();
  if (!list.length) throw new Error('aucun fichier de swaps PumpSwap pour la journée');
  const cands = candidates();
  const t0 = Date.now();
  const morning = await pass(list, DAY.from, SPLIT, cands);
  const pool = morning.filter((r) => r.trades >= MIN_SELECT);
  const best = (pool.length ? pool : morning).reduce((a, b) => (b.pnlSol > a.pnlSol ? b : a));
  const winner = cands.find((c) => c.key === best.key);
  if (!winner) throw new Error('aucune stratégie');
  const afternoon = await pass(list, SPLIT, DAY.to, cands, winner);
  const conf = afternoon.find((r) => r.key === winner.key);
  if (!conf) throw new Error('confirmation introuvable');
  const checks: Record<string, boolean> = {
    [`au moins ${MIN_CONFIRM} trades`]: conf.trades >= MIN_CONFIRM,
    'moyenne nette par trade > 0': conf.meanPct > 0 && conf.pnlSol > 0,
    'positive sans le meilleur trade': conf.withoutBestPct > 0,
    'p < 0,05 contre le hasard': (conf.p ?? 1) < 0.05,
    '≥ 60 % des heures positives': conf.hours > 0 && conf.hoursPositive >= Math.ceil(0.6 * conf.hours),
  };
  const confirmed = Object.values(checks).every(Boolean);
  const halfHours = (DAY.to - SPLIT) / 3_600_000;
  const target = (2.5 * halfHours) / 8; // 5 %/jour de 16 h, au prorata
  const reached = (conf.pnlSol / START) * 100 >= target;

  const byKey = new Map(afternoon.map((r) => [r.key, r]));
  const both = morning.filter((m) => m.pnlSol > 0 && (byKey.get(m.key)?.pnlSol ?? 0) > 0).length;
  const lines = [
    `# Tournoi PumpSwap — argent fictif`,
    '',
    `Fichiers : ${list.length} — sélection jusqu'à ${new Date(SPLIT).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}, confirmation ensuite — ${N_RANDOM} témoins — calcul ${((Date.now() - t0) / 1000).toFixed(0)} s`,
    '',
    `## Gagnante de la sélection : **${winner.key}** (${best.trades} trades, ${f2(best.meanPct)} %/trade, ${pctCap(best.pnlSol)} du capital)`,
    '',
    `## Confirmation sur des données qu'elle n'a pas servi à choisir`,
    '',
    `${conf.trades} trades, ${f2(conf.meanPct)} %/trade, **${pctCap(conf.pnlSol)} du capital**, sans le meilleur ${f2(conf.withoutBestPct)} %, heures + ${conf.hoursPositive}/${conf.hours}, p = ${Number.isFinite(conf.p ?? NaN) ? (conf.p ?? 0).toFixed(3) : 'n/a'}`,
    '',
    ...Object.entries(checks).map(([k, v]) => `- ${v ? '✅' : '❌'} ${k}`),
    `- ${reached ? '✅' : '❌'} objectif 5 %/jour : ≥ ${target.toFixed(2)} % sur cette période`,
    '',
    `## Verdict : **${confirmed ? (reached ? 'CONFIRMÉE et objectif atteint' : 'CONFIRMÉE mais sous l’objectif de 5 %/jour') : 'NON CONFIRMÉE — le résultat du matin était probablement de la chance'}**`,
    confirmed ? 'Prochaine étape : une 2ᵉ journée identique en argent fictif. Rien en réel avant.' : 'Aucun argent réel.',
    '',
    `Stratégies positives le matin ET l'après-midi : ${both}/${cands.length} (sur 33, quelques-unes le sont par hasard).`,
    '',
    '| Stratégie | Matin : trades | Matin : % capital | Après-midi : trades | Après-midi : % capital | Après-midi : moy./trade |',
    '|---|---|---|---|---|---|',
    ...[...morning]
      .sort((a, b) => b.pnlSol - a.pnlSol)
      .map((m) => {
        const a = byKey.get(m.key);
        return `| ${m.key === winner.key ? '**' + m.key + '**' : m.key} | ${m.trades} | ${pctCap(m.pnlSol)} | ${a?.trades ?? 0} | ${pctCap(a?.pnlSol ?? 0)} | ${f2(a?.meanPct ?? 0)} % |`;
      }),
    '',
  ];
  const text = lines.join('\n');
  console.log(text);
  mkdirSync(DIR, { recursive: true });
  appendFileSync(OUT, text + '\n');
  writeFileSync(OUT.replace(/\.md$/, '.json'), JSON.stringify({ files: list, split: SPLIT, winner: winner.key, morning, afternoon, checks, confirmed, target, reached }, null, 2));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
