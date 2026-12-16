/**
 * Duel V2 contre V3 (pré-enregistré le 24/11, 21h20). ARGENT FICTIF.
 * Les deux versions tradent EXACTEMENT le même marché : les données enregistrées en live par le V2.
 *
 *   DUEL_EVENTS=logs/events-a.jsonl,…  DUEL_SWAPS=logs/pumpswap-a.jsonl,…  DUEL_LABEL="journée"  npx tsx src/duel.ts
 *   (sans fichiers : tous ceux du jour DUEL_DAY=2026-11-25)
 *
 * pump.fun : V2 = early + SL 25 / TP 80 / trailing / 60 s ;
 *            V3 = moteur src/v3/engine.ts (pré-enregistré le 25/11 ~00h30 : score /100, sorties sur cotation de vente,
 *            SL 12 / TP 15-30 partiels / trailing 8 / 90 s, 0,10 SOL, 2 positions). L'ancien V3 est supprimé.
 * PumpSwap : V2 = Règle A ; V3 = Règle B (A + ≥ 8 acheteurs uniques en 60 s). p contre DUEL_RANDOM témoins aléatoires chacun.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { logStream } from './shared/log-files';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { swapOrienter } from './shared/oriented-swaps';
import { loadRiskConfig, type RiskConfig } from '../config/risk';
import { V3Engine, type V3Trade } from './v3/engine';
import { V3 } from './v3/params';
import { makeChainClock } from './1-data/chain-clock';
import { ReplaySource } from './1-data/replay';
import type { Swap } from './2-parser/pumpswap';
import { makeStrategy } from './3-strategy/registry';
import { ECO_EXEC, PoolBook, PumpSwapTrader, RULE_A, type PumpSwapTrade } from './3-strategy/pumpswap-momentum';
import { BuyerWindow, RULE_B, RULE_B_MIN_BUYERS } from './3-strategy/pumpswap-v3';
import { RiskManager } from './4-decision/risk-manager';
import { loadPaperConfig, PaperExecutor } from './5-execution/paper-executor';
import { Logger } from './6-monitoring/logger';
import { Bot } from './bot';
import { dayFiles, tradingDay } from './shared/day-files';
import { env } from './shared/env';
import { Rng } from './shared/rng';
import type { MarketEvent } from './types';

env.load();
const DIR = env.str('DUEL_DIR', 'logs');
const DAY = env.str('DUEL_DAY', '2026-11-25');
const N_RANDOM = env.num('DUEL_RANDOM', 1000);
const LABEL = env.str('DUEL_LABEL', `journée du ${DAY}`);
const OUT = env.str('DUEL_OUT', join(DIR, `duel-${DAY}.md`));
const START = loadPaperConfig().startBalanceSol;
const quiet = new Logger('silent');

const FINAL = N_RANDOM >= 1000;

const pick = (env_: string, prefix: string, minBytes: number): string[] => {
  const list = env.list(env_);
  if (list.length) return list.filter((f) => f !== 'none'); // « none » = aucun fichier pour ce marché
  const d = tradingDay((k, v) => env.str(k, v));
  return dayFiles(DIR, prefix, d.from, d.to, minBytes);
};

interface Side {
  trades: number;
  pnlSol: number;
  meanPct: number;
  withoutBestPct: number;
  hourly: Map<number, number>;
  p?: number;
}

function side(trades: ReadonlyArray<{ pnlSol: number; pnlPct: number; at: number }>, pnlSol: number): Side {
  const pct = trades.map((t) => t.pnlPct);
  const n = pct.length;
  const sum = pct.reduce((a, x) => a + x, 0);
  const hourly = new Map<number, number>();
  for (const t of trades) hourly.set(Math.floor(t.at / 3_600_000), (hourly.get(Math.floor(t.at / 3_600_000)) ?? 0) + t.pnlSol);
  return { trades: n, pnlSol, meanPct: n ? sum / n : 0, withoutBestPct: n > 1 ? (sum - Math.max(...pct)) / (n - 1) : 0, hourly };
}

// ── pump.fun ────────────────────────────────────────────────────────────────
async function loadEvents(file: string): Promise<MarketEvent[]> {
  const out: MarketEvent[] = [];
  const clock = makeChainClock();
  for await (const raw of new ReplaySource(file).events()) for (const e of clock ? clock.process(raw) : [raw]) out.push(e);
  for (const e of clock?.flush() ?? []) out.push(e);
  return out;
}

async function pumpfun(files: string[]): Promise<{ v2: Side; v3: Side; v3trades: V3Trade[]; v3info: string[] } | null> {
  if (!files.length) return null;
  const base = loadRiskConfig();
  const v2cfg: RiskConfig = { ...base, exitMode: 'fixed', maxEarlyTop3Share: 1 };
  const acc = { v2: { t: [] as Array<{ pnlSol: number; pnlPct: number; at: number }>, pnl: 0 }, v3: { t: [] as Array<{ pnlSol: number; pnlPct: number; at: number }>, pnl: 0 } };
  const v3trades: V3Trade[] = [];
  const vetoes: Record<string, number> = {};
  const alerts: string[] = [];
  let signals = 0;
  let failed = 0;
  // sensibilité au délai (plan §1.4) : seulement pour le verdict final, sur les mêmes données
  const delays = FINAL ? [500, 1000, 2000, 3000] : [];
  const byDelay = new Map<number, { pnl: number; n: number; sum: number }>(delays.map((d) => [d, { pnl: 0, n: 0, sum: 0 }]));
  for (const f of files) {
    const events = await loadEvents(f);
    const v2 = new Bot({ strategy: makeStrategy('early'), risk: new RiskManager(v2cfg), executor: new PaperExecutor({ ...loadPaperConfig(), seed: 1 }), log: quiet });
    const v3 = new V3Engine({ paper: { ...loadPaperConfig(), seed: 1 } });
    const sens = delays.map((d) => ({ d, e: new V3Engine({ paper: { ...loadPaperConfig(), seed: 1 }, fixedDelayMs: d }) }));
    for (const e of events) {
      await v2.handle(e);
      await v3.handle(e);
      for (const x of sens) await x.e.handle(e);
    }
    const r2 = await v2.finish();
    acc.v2.pnl += r2.pnlSol;
    acc.v2.t.push(...v2.trades.map((t) => ({ pnlSol: t.pnlSol, pnlPct: t.pnlPct, at: t.openedAt })));
    const r3 = await v3.finish();
    acc.v3.pnl += r3.pnlSol;
    // comparaison heure par heure à mise égale (V3 mise 0,10 SOL, V2 0,25) : sinon V3 « perdrait moins » par sa seule taille
    const scale = v2cfg.positionSol / V3.positionSol;
    acc.v3.t.push(...r3.trades.map((t) => ({ pnlSol: t.pnlSol * scale, pnlPct: t.pnlPct, at: t.openedAt })));
    v3trades.push(...r3.trades);
    signals += v3.signals;
    failed += v3.failedTx;
    alerts.push(...v3.alerts);
    for (const [k, n] of Object.entries(v3.vetoes)) vetoes[k] = (vetoes[k] ?? 0) + n;
    for (const x of sens) {
      const r = await x.e.finish();
      const b = byDelay.get(x.d);
      if (b) {
        b.pnl += r.pnlSol;
        b.n += r.trades.length;
        b.sum += r.trades.reduce((a, t) => a + t.pnlPct, 0);
      }
    }
  }
  const info = [
    `Signaux V3 (filtres de base passés) : ${signals} — achats : ${v3trades.length} — transactions échouées : ${failed}`,
    `Refus V3 : ${Object.entries(vetoes).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'aucun'}`,
    ...(alerts.length ? [`Alertes de perte V3 : ${alerts.join(' ; ')}`] : []),
    ...(delays.length ? ['', '| Délai V3 fixe | Trades | Moy./trade | PnL |', '|---|---|---|---|', ...delays.map((d) => { const b = byDelay.get(d) ?? { pnl: 0, n: 0, sum: 0 }; return `| ${d} ms | ${b.n} | ${f2(b.n ? b.sum / b.n : 0)} % | ${f2(b.pnl)} SOL |`; })] : []),
  ];
  return { v2: side(acc.v2.t, acc.v2.pnl), v3: side(acc.v3.t, acc.v3.pnl), v3trades, v3info: info };
}

/** Indicateurs du plan §11 pour V3. */
function v3Details(ts: V3Trade[]): string[] {
  if (!ts.length) return ['_V3 : aucun trade sur cette période._', ''];
  const wins = ts.filter((t) => t.pnlSol > 0);
  const losses = ts.filter((t) => t.pnlSol <= 0);
  const gw = wins.reduce((a, t) => a + t.pnlSol, 0);
  const gl = -losses.reduce((a, t) => a + t.pnlSol, 0);
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const t of [...ts].sort((a, b) => a.closedAt - b.closedAt)) {
    eq += t.pnlSol;
    peak = Math.max(peak, eq);
    dd = Math.min(dd, eq - peak);
  }
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : 0);
  const group = (key: (t: V3Trade) => string) => {
    const m = new Map<string, V3Trade[]>();
    for (const t of ts) (m.get(key(t)) ?? m.set(key(t), []).get(key(t)))?.push(t);
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length).map(([k, l]) => `| ${k} | ${l.length} | ${f2(mean(l.map((t) => t.pnlPct)))} % | ${f2(l.reduce((a, t) => a + t.pnlSol, 0))} SOL |`);
  };
  const ageBand = (t: V3Trade) => (t.metrics.ageSec < 20 ? '10-20 s' : t.metrics.ageSec < 40 ? '20-40 s' : '40-60 s');
  const scoreBand = (t: V3Trade) => (t.score >= 90 ? '90-100' : t.score >= 80 ? '80-89' : '75-79');
  return [
    '**Détail V3 (plan §11)**',
    '',
    `Win rate ${((wins.length / ts.length) * 100).toFixed(1)} % — profit factor ${gl > 0 ? (gw / gl).toFixed(2) : '∞'} — gain moyen ${f2(mean(wins.map((t) => t.pnlPct)))} % — perte moyenne ${f2(mean(losses.map((t) => t.pnlPct)))} % — drawdown max ${f2(dd)} SOL — slippage d'achat moyen ${f2(mean(ts.map((t) => t.entrySlippagePct)))} % — durée moyenne ${mean(ts.map((t) => t.holdSec)).toFixed(0)} s`,
    `PnL théorique (prix du flux, sans frais) ${f2(mean(ts.map((t) => t.theoreticalPnlPct)))} %/trade contre simulé ${f2(mean(ts.map((t) => t.pnlPct)))} %/trade`,
    '',
    '| Raison de sortie (finale) | Trades | Moy. | PnL |',
    '|---|---|---|---|',
    ...group((t) => t.exitReason.replace(/ — .*/, '')),
    '',
    '| Âge à l\'entrée | Trades | Moy. | PnL |',
    '|---|---|---|---|',
    ...group(ageBand),
    '',
    '| Score | Trades | Moy. | PnL |',
    '|---|---|---|---|',
    ...group(scoreBand),
    '',
  ];
}

// ── PumpSwap ────────────────────────────────────────────────────────────────
const anchors: Array<{ tc: number; chainTs: number }> = [];
function realTime(tc: number): number {
  let best = anchors[0];
  for (const a of anchors) if (a.tc <= tc) best = a;
  return best ? best.chainTs + (tc - best.tc) : tc;
}

async function pumpswap(files: string[]): Promise<{ v2: Side; v3: Side } | null> {
  if (!files.length) return null;
  const exec = { ...ECO_EXEC, feedLagMs: env.num('FEED_SIM_LAG_MS', 400) };
  const book = new PoolBook();
  const buyers = new BuyerWindow(RULE_A.windowMs);
  const A = new PumpSwapTrader('V2 Règle A', book, RULE_A, exec, 7);
  const B = new PumpSwapTrader('V3 Règle B', book, RULE_B, exec, 7);
  const rA = Array.from({ length: N_RANDOM }, (_, i) => new PumpSwapTrader(`hA${i}`, book, RULE_A, exec, 1000 + i));
  const rB = Array.from({ length: N_RANDOM }, (_, i) => new PumpSwapTrader(`hB${i}`, book, RULE_B, exec, 5000 + i));
  const rng = new Rng(2026);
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
  const randomEntries = (rs: PumpSwapTrader[], now: number) => {
    const pools = [...book.pools.keys()].filter((k) => book.eligible(k, RULE_A));
    for (const r of rs) {
      const free = pools.filter((k) => r.canEnter(k, now));
      if (free.length) {
        r.enter(rng.pick(free), now);
        refresh(r);
      }
    }
  };
  let lastTick = 0;
  let lastPrune = 0;
  const orientSwap = await swapOrienter(files, RULE_A.minSwaps);
  for (const f of files) {
    for await (const line of createInterface({ input: logStream(f) })) {
      let s: Swap;
      try {
        const e = JSON.parse(line) as Swap & { ts: number };
        if (typeof e.slot !== 'number' || typeof e.pool !== 'string') continue;
        const o = orientSwap({ ...e, receivedAt: e.ts });
        if (!o) continue;
        s = o;
      } catch {
        continue;
      }
      if (!book.apply(s)) continue;
      const now = book.now;
      buyers.add(s.pool, now, s.user, s.isBuy);
      if (s.chainTs > 0 && (anchors.length === 0 || now - (anchors.at(-1)?.tc ?? 0) >= 60_000)) anchors.push({ tc: now, chainTs: s.chainTs });
      const sig = book.eligible(s.pool, RULE_A) && book.netBuySol(s.pool, RULE_A.windowMs) > RULE_A.netBuySol;
      if (sig && A.canEnter(s.pool, now)) {
        A.enter(s.pool, now);
        randomEntries(rA, now);
      }
      if (sig && buyers.unique(s.pool, now) >= RULE_B_MIN_BUYERS && B.canEnter(s.pool, now)) {
        B.enter(s.pool, now);
        randomEntries(rB, now);
      }
      A.onSwap(s);
      B.onSwap(s);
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
        const keep = new Set<string>([...A.holding(), ...B.holding(), ...[...held.values()].flatMap((h) => [...h])]);
        book.prune(keep);
        buyers.forget((k) => book.pools.has(k));
      }
    }
  }
  for (const t of [A, B, ...rA, ...rB]) t.closeAll();
  const toSide = (t: PumpSwapTrader, rs: PumpSwapTrader[]): Side => {
    const s = side(t.trades.map((x: PumpSwapTrade) => ({ pnlSol: x.pnlSol, pnlPct: x.pnlPct, at: realTime(x.entryTc) })), t.balance - exec.startBalanceSol);
    const means = rs.filter((r) => r.trades.length).map((r) => r.trades.reduce((a, x) => a + x.pnlPct, 0) / r.trades.length);
    s.p = means.length ? means.filter((m) => m >= s.meanPct).length / means.length : Number.NaN;
    return s;
  };
  return { v2: toSide(A, rA), v3: toSide(B, rB) };
}

// ── rapport ─────────────────────────────────────────────────────────────────
const f2 = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;

function table(name: string, d: { v2: Side; v3: Side } | null, withP: boolean): string[] {
  if (!d) return [`### ${name}`, '', '_pas de données_', ''];
  const hours = [...new Set([...d.v2.hourly.keys(), ...d.v3.hourly.keys()])];
  const v3hours = hours.filter((h) => (d.v3.hourly.get(h) ?? 0) > (d.v2.hourly.get(h) ?? 0)).length;
  const rentable = (s: Side) => s.trades > 0 && s.meanPct > 0 && s.pnlSol > 0 && s.withoutBestPct > 0 && (!withP || (s.p ?? 1) < 0.05);
  const row = (n: string, s: Side) =>
    `| ${n} | ${s.trades} | ${f2(s.meanPct)} % | ${f2(s.pnlSol)} SOL (${f2((s.pnlSol / START) * 100)} % du capital) | ${f2(s.withoutBestPct)} % | ${[...s.hourly.values()].filter((v) => v > 0).length}/${s.hourly.size} |${withP ? ` ${Number.isFinite(s.p ?? NaN) ? (s.p ?? 0).toFixed(3) : 'n/a'} |` : ''} ${rentable(s) ? '✅' : '❌'} |`;
  const v3wins = d.v3.trades > 0 && d.v3.meanPct > d.v2.meanPct && v3hours >= Math.ceil(0.6 * hours.length);
  const v2wins = d.v2.trades > 0 && d.v2.meanPct > d.v3.meanPct && hours.length - v3hours >= Math.ceil(0.6 * hours.length);
  return [
    `### ${name}`,
    '',
    `| Version | Trades | Moy./trade | PnL | Sans le meilleur | Heures + |${withP ? ' p vs hasard |' : ''} Rentable |`,
    `|---|---|---|---|---|---|${withP ? '---|' : ''}---|`,
    row('V2', d.v2),
    row('V3', d.v3),
    '',
    `V3 meilleure que V2 sur ${v3hours}/${hours.length} heures → **${v3wins ? 'V3 gagne' : v2wins ? 'V2 gagne' : 'égalité / pas de vainqueur net'}**`,
    '',
  ];
}

async function main(): Promise<void> {
  const ev = pick('DUEL_EVENTS', 'events-', 1_000_000);
  const sw = pick('DUEL_SWAPS', 'pumpswap-20', 100_000).filter((f) => !f.includes('pumpswap-trades') && !f.includes('pumpswap-eval'));
  const t0 = Date.now();
  const [pf, ps] = [await pumpfun(ev), await pumpswap(sw)];
  if (pf?.v3trades.length) {
    mkdirSync(join(DIR, 'v3'), { recursive: true });
    const jf = join(DIR, 'v3', `trades-${LABEL.replace(/[^\p{L}\p{N}]+/gu, '-')}.jsonl`);
    appendFileSync(jf, pf.v3trades.map((t) => JSON.stringify({ ...t, openedAtIso: new Date(t.openedAt).toISOString() })).join('\n') + '\n');
  }
  const lines = [
    `## Duel V2 contre V3 — ${LABEL} (même marché pour les deux, argent fictif)`,
    '',
    `Fichiers : ${ev.length} pump.fun, ${sw.length} PumpSwap — témoins aléatoires : ${N_RANDOM} par version — calcul ${((Date.now() - t0) / 1000).toFixed(0)} s`,
    '',
    ...table('pump.fun (bonding curve)', pf, false),
    ...(pf ? [...pf.v3info, '', ...v3Details(pf.v3trades)] : []),
    `V3 pump.fun : ${V3.positionSol} SOL par trade (V2 : 0,25). Colonne PnL = SOL réels ; « Heures + » et le vainqueur horaire sont calculés à mise égale.`,
    '',
    ...table('PumpSwap', ps, true),
    '« Rentable » = moyenne > 0, PnL > 0, positive sans le meilleur trade' + ' (et p < 0,05 contre le hasard sur PumpSwap). Une seule journée ne suffit pas : il en faut deux.',
    '',
  ];
  const text = lines.join('\n');
  console.log(text);
  appendFileSync(OUT, text + '\n');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
