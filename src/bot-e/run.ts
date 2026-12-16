/**
 * Bot E — une session d'une heure rejouée sur les swaps PumpSwap enregistrés EN DIRECT par le bot live
 * (même marché que A, C et D, sans ouvrir de connexion de plus : au-delà de ~8 connexions, les RPC publics
 * bloquent l'adresse IP). ARGENT FICTIF. Paramètres pré-enregistrés : src/bot-e/params.ts.
 *
 *   BOTE_FILES=logs/pumpswap-….jsonl  BOTE_LABEL="heure 00h"  BOTE_OUT=logs/bot-e-2026-11-26.md  npx tsx src/bot-e/run.ts
 *
 * Pour chaque version de sortie (E-réf, E-var) : le Bot E et 10 témoins du hasard (mêmes instants, pool éligible au
 * hasard, mêmes règles de session). Tableau de bord : PnL net, trades, gain/perte moyens, profit factor, rugs,
 * slippage, latence des ventes, frais, objectif / stop de session.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { logStream } from '../shared/log-files';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ammBuy, ammSell, spot, type Swap, withOurBase } from '../2-parser/pumpswap';
import { chainMs, DATA_GAP_MS, PoolBook, RULE_A } from '../3-strategy/pumpswap-momentum';
import { env } from '../shared/env';
import { swapOrienter } from '../shared/oriented-swaps';
import { Rng } from '../shared/rng';
import { ENTRY, EXITS, N_RANDOM, SESSION } from './params';
import { type ETrade, SessionAccount } from './trader';

env.load();
if (!env.bool('DRY_RUN', true)) {
  console.error('DRY_RUN=false refusé : argent fictif uniquement.');
  process.exit(1);
}
const FILES = env.list('BOTE_FILES');
const LABEL = env.str('BOTE_LABEL', 'session');
const OUT = env.str('BOTE_OUT', 'logs/bot-e.md');
const FIRST_SEEN = env.str('BOTE_FIRST_SEEN', 'logs/pool-first-seen.jsonl');

interface Tick {
  tc: number;
  isBuy: boolean;
  sol: number;
  user: string;
  quoteSol: number;
}

/** Fenêtre de 60 s par pool (swaps déjà vus seulement). */
class Flow {
  private readonly m = new Map<string, Tick[]>();
  add(pool: string, t: Tick): void {
    const l = this.m.get(pool) ?? [];
    l.push(t);
    while (l.length && (l[0]?.tc ?? t.tc) < t.tc - 60_000) l.shift();
    this.m.set(pool, l);
  }
  get(pool: string, now: number, ms: number): Tick[] {
    return (this.m.get(pool) ?? []).filter((t) => t.tc > now - ms);
  }
  forget(keep: (p: string) => boolean): void {
    for (const k of this.m.keys()) if (!keep(k)) this.m.delete(k);
  }
}

/** Âge des pools : première apparition (lecture seule du fichier tenu par le live, horloge slot × 400 ms). */
const firstSeen = new Map<string, number>();
if (existsSync(FIRST_SEEN))
  for (const l of readFileSync(FIRST_SEEN, 'utf8').split('\n')) {
    try {
      const r = JSON.parse(l) as { pool: string; tc: number };
      firstSeen.set(r.pool, Math.min(r.tc, firstSeen.get(r.pool) ?? Infinity));
    } catch {
      /* ligne vide */
    }
  }

const book = new PoolBook();
const flow = new Flow();
const reasons: Record<string, number> = {};
const veto = (k: string): false => {
  reasons[k] = (reasons[k] ?? 0) + 1;
  return false;
};

/** Signal du Bot E sur ce pool à `now` : Règle C d'abord, puis les critères du plan. */
function signalE(pool: string, now: number, size: number): boolean {
  if (!book.eligible(pool, RULE_A)) return false;
  const p = book.get(pool);
  if (!p) return false;
  const net = book.netBuySol(pool, 60_000);
  if (net <= ENTRY.netBuySol60s) return false;
  const poolSol = p.quote / 1e9;
  const w60 = flow.get(pool, now, 60_000);
  const buys60 = w60.filter((t) => t.isBuy);
  const byUser = new Map<string, number>();
  for (const b of buys60) byUser.set(b.user, (byUser.get(b.user) ?? 0) + b.sol);
  const buySol = buys60.reduce((a, t) => a + t.sol, 0);
  const sellSol = w60.filter((t) => !t.isBuy).reduce((a, t) => a + t.sol, 0);
  const top = buySol > 0 ? Math.max(...byUser.values()) / buySol : 1;
  // ── Règle C (anti-rug), avant tout le reste ──
  if (net < (ENTRY.relNetBuyPct / 100) * poolSol) return veto('C : achats nets < 1 % de la réserve');
  if (now - Math.min(firstSeen.get(pool) ?? now, localSeen.get(pool) ?? now) < ENTRY.minPoolAgeMs) return veto('C : pool vu depuis < 15 min');
  if (byUser.size < ENTRY.cMinBuyers60s || top > ENTRY.cMaxTopBuyerShare) return veto('C : acheteurs trop peu nombreux ou concentrés');
  // ── plan ──
  if (byUser.size < ENTRY.minBuyers60s) return veto('< 8 acheteurs sur 60 s');
  if (new Set(flow.get(pool, now, 10_000).filter((t) => t.isBuy).map((t) => t.user)).size < ENTRY.minBuyers10s) return veto('< 3 acheteurs sur 10 s');
  if (buySol + sellSol <= 0 || buySol / (buySol + sellSol) < ENTRY.minBuyShare60s) return veto('volume acheteur < 65 %');
  if (top > ENTRY.maxWalletShare60s) return veto('un wallet > 30 % des achats');
  const w10 = flow.get(pool, now, 10_000);
  const maxLiq = Math.max(poolSol, ...w10.map((t) => t.quoteSol));
  if (poolSol < ENTRY.liquidityStableMinRatio * maxLiq) return veto('liquidité instable sur 10 s');
  if (w10.some((t) => !t.isBuy && t.sol >= Math.max(ENTRY.bigSellMinSol, (ENTRY.bigSellPoolPct / 100) * poolSol))) return veto('vente importante récente');
  const tokens = ammBuy(p.base, p.quote, size * 1e9, 0);
  const after = withOurBase(p.base, p.quote, tokens);
  const impact = (1 - ammSell(after.base, after.quote, tokens, 0) / tokens / spot(after.base, after.quote)) * 100;
  if (impact >= ENTRY.maxResaleImpactPct) return veto('revente estimée ≥ 1 % de slippage');
  return true;
}
const localSeen = new Map<string, number>();

async function main(): Promise<void> {
  if (!FILES.length) throw new Error('BOTE_FILES vide');
  const orient = await swapOrienter(FILES, RULE_A.minSwaps);
  const rng = new Rng(2611);
  const tradeLog = env.str('BOTE_TRADE_DIR', join('logs', 'bot-e'));
  mkdirSync(tradeLog, { recursive: true });
  const jf = join(tradeLog, `trades-${LABEL.replace(/[^\p{L}\p{N}]+/gu, '-')}.jsonl`);
  const write = (t: ETrade) => appendFileSync(jf, JSON.stringify(t) + '\n');
  const groups = EXITS.map((x, gi) => ({
    exit: x,
    bot: new SessionAccount(`E${gi}`, book, x, SESSION, 7 + gi, write),
    randoms: Array.from({ length: N_RANDOM }, (_, i) => new SessionAccount(`E${gi}-hasard-${i + 1}`, book, x, SESSION, 100 + gi * 100 + i, write)),
    signals: 0,
  }));
  const all = groups.flatMap((g) => [g.bot, ...g.randoms]);
  let swaps = 0;
  let gaps = 0;
  let lastTick = 0;
  let lastPrune = 0;
  const rows: Swap[] = [];
  for (const f of FILES)
    for await (const line of createInterface({ input: logStream(f) })) {
      try {
        const e = JSON.parse(line) as Swap & { ts: number };
        if (typeof e.slot !== 'number' || typeof e.pool !== 'string') continue;
        const o = orient({ ...e, receivedAt: e.ts });
        if (o) rows.push(o);
      } catch {
        /* ligne tronquée */
      }
    }
  rows.sort((a, b) => a.slot - b.slot || a.receivedAt - b.receivedAt);
  for (const s of rows) {
    const prev = book.now;
    if (prev > 0 && chainMs(s) - prev > DATA_GAP_MS) {
      gaps++;
      for (const a of all) a.onGap(prev);
    }
    if (!book.apply(s)) continue;
    swaps++;
    const now = book.now;
    if (!localSeen.has(s.pool)) localSeen.set(s.pool, now);
    const st = book.get(s.pool);
    flow.add(s.pool, { tc: now, isBuy: s.isBuy, sol: s.quote / 1e9, user: s.user, quoteSol: (st?.quote ?? 0) / 1e9 });
    for (const g of groups) {
      if (!g.bot.canEnter(s.pool, now) || !signalE(s.pool, now, g.bot.size)) continue;
      g.signals++;
      g.bot.enter(s.pool, now);
      const pools = [...book.pools.keys()].filter((k) => book.eligible(k, RULE_A));
      for (const r of g.randoms) {
        const free = pools.filter((k) => r.canEnter(k, now));
        if (free.length) r.enter(rng.pick(free), now);
      }
    }
    for (const a of all) a.onSwap(s);
    if (now - lastTick >= 1000) {
      lastTick = now;
      for (const a of all) if (a.holding().length) a.onSwap(undefined);
    }
    if (now - lastPrune > 60_000) {
      lastPrune = now;
      const keep = new Set(all.flatMap((a) => a.holding()));
      book.prune(keep);
      flow.forget((k) => book.pools.has(k));
    }
  }
  for (const a of all) a.closeAll();
  report(groups, swaps, gaps, orient.stats);
}

const f2 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}` : 'n/a');
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : Number.NaN);

function dash(a: SessionAccount): { pnl: number; pct: number; line: string } {
  const t = a.trades;
  const wins = t.filter((x) => x.pnlSol > 0);
  const losses = t.filter((x) => x.pnlSol <= 0);
  const gw = wins.reduce((s, x) => s + x.pnlSol, 0);
  const gl = -losses.reduce((s, x) => s + x.pnlSol, 0);
  const pnl = a.realizedPnl();
  const pct = (pnl / SESSION.startSol) * 100;
  const fees = t.reduce((s, x) => s + x.feesSol, 0) + a.failedTx * 0;
  const line = `| ${f2(pnl)} SOL (${f2(pct)} %) | ${t.length} | ${f2(mean(wins.map((x) => x.pnlPct)))} % | ${f2(mean(losses.map((x) => x.pnlPct)))} % | ${gl > 0 ? (gw / gl).toFixed(2) : t.length ? '∞' : 'n/a'} | ${t.filter((x) => x.pnlPct <= -50).length} | ${f2(mean(t.map((x) => x.entrySlippagePct)))} / ${f2(mean(t.map((x) => x.exitSlippagePct)))} % | ${Math.round(mean(t.map((x) => x.exitDelayMs)) || 0)} ms | ${fees.toFixed(4)} SOL | ${a.failedTx} | ${a.targetHit ? '✅' : '—'} | ${a.stopHit ? '⛔' : '—'} |`;
  return { pnl, pct, line };
}

function report(groups: Array<{ exit: (typeof EXITS)[number]; bot: SessionAccount; randoms: SessionAccount[]; signals: number }>, swaps: number, gaps: number, o: { flipped: number; notSol: number; unresolved: number }): void {
  const lines = [`## Bot E — ${LABEL} (session d'une heure, argent fictif, capital ${SESSION.startSol} SOL, mise ${groups[0]?.bot.size.toFixed(3)} SOL)`, ''];
  lines.push(`Swaps : ${swaps} (remis à l'endroit ${o.flipped}, ignorés ${o.notSol + o.unresolved}) — trous du flux > 5 s : ${gaps}`);
  lines.push(`Refus (signal A vrai) : ${Object.entries(reasons).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'aucun'}`, '');
  for (const g of groups) {
    const me = dash(g.bot);
    const rs = g.randoms.map((r) => dash(r).pct);
    const beaten = rs.filter((x) => x < me.pct).length;
    lines.push(
      `### ${g.exit.name}`,
      '',
      '| Compte | PnL net réalisé | Trades | Gain moy. | Perte moy. | Profit factor | Rugs (≤ −50 %) | Slippage achat / vente | Latence ventes | Frais | Tx ratées | Objectif +2 % | Stop −1 % |',
      '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
      `| **Bot E** (${g.signals} signaux) ${me.line}`,
      `| 10 témoins (moyenne) | ${f2(mean(rs))} % du capital (de ${f2(Math.min(...rs))} à ${f2(Math.max(...rs))}) | ${mean(g.randoms.map((r) => r.trades.length)).toFixed(1)} | | | | ${g.randoms.reduce((s, r) => s + r.trades.filter((x) => x.pnlPct <= -50).length, 0)} au total | | | | | ${g.randoms.filter((r) => r.targetHit).length}/10 | ${g.randoms.filter((r) => r.stopHit).length}/10 |`,
      '',
      `Bot E bat ${beaten}/10 témoins. ${g.bot.events.length ? `Événements : ${g.bot.events.join(' ; ')}.` : ''}`,
      '',
    );
    const sf = env.str('BOTE_SESSIONS');
    if (sf)
      appendFileSync(
        sf,
        JSON.stringify({ label: LABEL, exit: g.exit.name, pct: me.pct, trades: g.bot.trades.length, rugs: g.bot.trades.filter((x) => x.pnlPct <= -50).length, target: g.bot.targetHit, stop: g.bot.stopHit, randomPct: rs, gaps }) + '\n',
      );
  }
  const text = lines.join('\n');
  console.log(text);
  appendFileSync(OUT, text + '\n');
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
