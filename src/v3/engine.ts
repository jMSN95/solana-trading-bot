/**
 * Moteur V3 pump.fun (pré-enregistré le 25/11/2026, voir src/v3/params.ts et JOURNAL.md). ARGENT FICTIF.
 *
 * Indépendant du bot V2 : il ne modifie aucun fichier partagé. Il réutilise seulement, en lecture,
 * l'état de marché (MarketState), les formules de la courbe et le PaperExecutor (mêmes frais, même
 * délai, mêmes échecs que V2), pour que la comparaison V2 / V3 soit juste.
 *
 * Différences avec V2 (plan de l'utilisateur) :
 *  - entrée : filtres de base plus stricts, puis score sur 100 (momentum 5/10/20 s, pression
 *    acheteuse, acheteurs distincts, régularité, liquidité, absence de ventes des premiers acheteurs) ;
 *  - toutes les sorties sont jugées sur la COTATION DE VENTE exécutable (SOL réellement récupérable,
 *    frais déduits), pas sur le dernier prix du flux ;
 *  - ordre des sorties : migration → cotation indisponible → créateur → stop −12 % → chute de liquidité
 *    → momentum / stagnation → TP1 +15 % (50 %) → TP2 +30 % (25 %) → trailing 8 % armé à +12 % → 90 s ;
 *  - risque : 0,10 SOL, slippage d'entrée 3 %, 2 positions, 2 entrées/min, pauses 10 s / 30 s,
 *    alerte −3 %, plus d'entrée à −5 %, arrêt complet à −7 % (réalisé + latent).
 *  - deux PnL par trade : théorique (prix du flux, sans frais) et simulé (exécutable).
 */
import { ATA_RENT_SOL } from '../../config/programs';
import { LAUNCH_PRICE, quoteBuy, quoteSell, withOurTokens } from '../2-parser/curve';
import { MarketState } from '../2-parser/state';
import type { PaperConfig } from '../5-execution/paper-executor';
import { PaperExecutor } from '../5-execution/paper-executor';
import type { Curve, MarketEvent, TokenView } from '../types';
import { V3, type V3Params } from './params';

interface Tick {
  ts: number;
  isBuy: boolean;
  sol: number;
  tokens: number;
  trader: string;
  price: number;
  realSol: number;
}

interface TokenData {
  ticks: Tick[];
  /** Premiers acheteurs (hors créateur) : tokens achetés et revendus. */
  early: Map<string, { bought: number; sold: number }>;
  earlySellTimes: number[];
}

export interface V3Metrics {
  ageSec: number;
  netSol: number;
  uniqueBuyers: number;
  mom5: number;
  mom10: number;
  mom20: number;
  buyRatio: number;
  buyVol20: number;
  sellVol20: number;
  buyers10s: number;
  buySeconds10s: number;
  topBuyerShare: number;
  sellImpactPct: number;
  liquiditySol: number;
  liquidityDrop10sPct: number;
  bigSell5s: boolean;
  earlySellers: number;
}

export interface V3Trade {
  id: number;
  mint: string;
  symbol: string;
  creator: string;
  openedAt: number;
  closedAt: number;
  decidedAt: number;
  costSol: number;
  proceedsSol: number;
  pnlSol: number;
  pnlPct: number;
  /** PnL théorique : prix du flux à la décision d'achat et aux décisions de vente, sans frais. */
  theoreticalPnlPct: number;
  holdSec: number;
  maxHoldSec: number;
  score: number;
  scoreDetail: Record<string, number>;
  metrics: V3Metrics;
  entryReason: string;
  exitReason: string;
  entrySpot: number;
  entryPrice: number;
  entrySlippagePct: number;
  entryDelayMs: number;
  feesSol: number;
  sells: Array<{ at: number; decidedAt: number; reason: string; tokens: number; sol: number; spotAtDecision: number; quoteAtDecision: number; slippagePct: number; delayMs: number }>;
  /** Marché 30 s avant l'entrée et pendant la position (≤ 60 s) : pour rejouer la décision. */
  before: Array<[number, number, number]>;
  after: Array<[number, number, number]>;
}

interface Position {
  id: number;
  mint: string;
  symbol: string;
  creator: string;
  openedAt: number;
  decidedAt: number;
  costSol: number;
  initialTokens: number;
  tokens: number;
  realizedSol: number;
  feesSol: number;
  entrySpot: number;
  entryPrice: number;
  entrySlippagePct: number;
  entryDelayMs: number;
  peakValuePerToken: number;
  stage: 0 | 1 | 2;
  exitFailures: number;
  retryAfter: number;
  score: number;
  scoreDetail: Record<string, number>;
  metrics: V3Metrics;
  reason: string;
  sells: V3Trade['sells'];
  before: V3Trade['before'];
  after: V3Trade['after'];
}

interface Pending {
  side: 'buy' | 'sell';
  mint: string;
  amount: number;
  refPrice: number;
  spot: number;
  quote: number;
  curveAtDecision: Curve;
  decidedAt: number;
  executeAt: number;
  delayMs: number;
  maxSlippagePct: number;
  reason: string;
  partialStage?: 1 | 2;
  entry?: { score: number; scoreDetail: Record<string, number>; metrics: V3Metrics; symbol: string; creator: string; before: V3Trade['before'] };
}

const pct = (a: number, b: number): number => (b > 0 ? (a / b - 1) * 100 : 0);

export interface V3Options {
  paper: PaperConfig;
  params?: V3Params;
  /** Délai décision → exécution fixe (ms) pour l'étude de sensibilité ; sinon celui du PaperExecutor. */
  fixedDelayMs?: number;
  onTrade?: (t: V3Trade) => void;
  /** Étude hors ligne seulement : false = ne pas vendre quand le créateur vend (défaut true, règle V3 inchangée). */
  exitOnCreatorSell?: boolean;
}

export class V3Engine {
  readonly market = new MarketState();
  readonly trades: V3Trade[] = [];
  readonly p: V3Params;
  readonly executor: PaperExecutor;
  readonly startSol: number;
  signals = 0;
  vetoes: Record<string, number> = {};
  failedTx = 0;
  alerts: string[] = [];
  halted: string | null = null;
  private entriesBlocked = false;
  private readonly data = new Map<string, TokenData>();
  private readonly positions = new Map<string, Position>();
  private readonly pending = new Map<string, Pending>();
  private readonly traded = new Set<string>();
  private recentEntries: number[] = [];
  private lastEntryAt = -Infinity;
  private lastLossAt = -Infinity;
  private nextId = 1;
  private now = 0;
  private lastPrune = 0;

  constructor(private readonly o: V3Options) {
    this.p = o.params ?? V3;
    this.executor = new PaperExecutor(o.paper);
    this.startSol = this.executor.balanceSol();
  }

  private get txCost(): number {
    return this.o.paper.priorityFeeSol + this.o.paper.jitoTipSol;
  }

  private delay(): number {
    return this.o.fixedDelayMs ?? this.executor.nextDelayMs(null);
  }

  // ── données par token ────────────────────────────────────────────────────
  private record(e: Extract<MarketEvent, { kind: 'trade' }>, creator: string): void {
    let d = this.data.get(e.mint);
    if (!d) {
      d = { ticks: [], early: new Map(), earlySellTimes: [] };
      this.data.set(e.mint, d);
    }
    const px = e.curve.virtualSol / e.curve.virtualTokens;
    d.ticks.push({ ts: e.ts, isBuy: e.isBuy, sol: e.sol, tokens: e.tokens, trader: e.trader, price: px, realSol: e.curve.realSol });
    const keepFrom = e.ts - (this.positions.has(e.mint) ? 120_000 : 30_000);
    while (d.ticks.length > 1500 || ((d.ticks[0]?.ts ?? e.ts) < keepFrom && d.ticks.length > 1)) d.ticks.shift();
    if (e.trader !== creator) {
      const w = d.early.get(e.trader);
      if (e.isBuy && !w && d.early.size < this.p.earlyBuyersTracked) d.early.set(e.trader, { bought: e.tokens, sold: 0 });
      else if (w && e.isBuy) w.bought += e.tokens;
      else if (w && !e.isBuy) {
        w.sold += e.tokens;
        d.earlySellTimes.push(e.ts);
      }
    }
  }

  /** Prix au plus tard à `at` (le plus ancien connu si le token est plus jeune). */
  private priceAt(d: TokenData, at: number): number {
    let px = d.ticks[0]?.price ?? LAUNCH_PRICE;
    for (const t of d.ticks) {
      if (t.ts > at) break;
      px = t.price;
    }
    return px;
  }

  metrics(v: TokenView, now: number): V3Metrics {
    const d = this.data.get(v.mint) ?? { ticks: [], early: new Map(), earlySellTimes: [] };
    const win = (ms: number) => d.ticks.filter((t) => t.ts > now - ms);
    const w20 = win(this.p.pressureWindowMs);
    const w10 = win(10_000);
    const buyVol20 = w20.filter((t) => t.isBuy).reduce((a, t) => a + t.sol, 0);
    const sellVol20 = w20.filter((t) => !t.isBuy).reduce((a, t) => a + t.sol, 0);
    const byBuyer = new Map<string, number>();
    for (const t of w20) if (t.isBuy) byBuyer.set(t.trader, (byBuyer.get(t.trader) ?? 0) + t.sol);
    const topBuyer = Math.max(0, ...byBuyer.values());
    const liq10 = Math.max(v.curve.realSol, ...w10.map((t) => t.realSol));
    const sellSol = quoteSell(withOurTokens(v.curve, quoteBuy(v.curve, this.p.positionSol)), quoteBuy(v.curve, this.p.positionSol));
    const ourTokens = quoteBuy(v.curve, this.p.positionSol);
    const earlySellers = [...d.early.values()].filter((w) => w.bought > 0 && w.sold / w.bought >= this.p.earlySellerShare).length;
    return {
      ageSec: v.ageSec,
      netSol: v.netSol,
      uniqueBuyers: v.uniqueBuyers,
      mom5: pct(v.price, this.priceAt(d, now - 5_000)),
      mom10: pct(v.price, this.priceAt(d, now - 10_000)),
      mom20: pct(v.price, this.priceAt(d, now - 20_000)),
      buyRatio: buyVol20 + sellVol20 > 0 ? buyVol20 / (buyVol20 + sellVol20) : 0,
      buyVol20,
      sellVol20,
      buyers10s: new Set(w10.filter((t) => t.isBuy).map((t) => t.trader)).size,
      buySeconds10s: new Set(w10.filter((t) => t.isBuy).map((t) => Math.floor(t.ts / 1000))).size,
      topBuyerShare: buyVol20 > 0 ? topBuyer / buyVol20 : 1,
      // vente immédiate de notre position : écart entre le prix obtenu et le prix spot après notre achat
      sellImpactPct: ourTokens > 0 ? (1 - sellSol / ourTokens / (withOurTokens(v.curve, ourTokens).virtualSol / withOurTokens(v.curve, ourTokens).virtualTokens)) * 100 : 100,
      liquiditySol: v.curve.realSol,
      liquidityDrop10sPct: liq10 > 0 ? (1 - v.curve.realSol / liq10) * 100 : 0,
      bigSell5s: win(5_000).some((t) => !t.isBuy && t.sol >= this.p.bigSellSol),
      earlySellers,
    };
  }

  /** Score sur 100 (plan §8). Les contrôles de sécurité restent obligatoires à côté. */
  score(m: V3Metrics, creatorSold: boolean): { total: number; detail: Record<string, number> } {
    const p = this.p;
    const pos = [m.mom5, m.mom10, m.mom20].filter((x) => x > 0).length;
    const detail = {
      momentum: pos === 3 ? 25 : pos === 2 ? 15 : 0,
      pression: m.buyRatio >= 0.8 ? 20 : m.buyRatio >= p.minBuyRatio ? 14 : 0,
      acheteurs: m.uniqueBuyers >= 8 ? 15 : m.uniqueBuyers >= p.minUniqueBuyers ? 10 : 0,
      regularite: (m.buyers10s >= p.minBuyers10s ? 5 : 0) + (m.topBuyerShare <= p.maxTopBuyerShare ? 5 : 0) + (m.buySeconds10s >= p.minBuySeconds10s ? 5 : 0),
      liquidite: m.sellImpactPct <= 2 ? 15 : m.sellImpactPct <= p.maxSellImpactPct ? 10 : 0,
      createur: creatorSold || m.earlySellers > 0 ? 0 : 10,
    };
    return { total: Object.values(detail).reduce((a, x) => a + x, 0), detail };
  }

  private veto(why: string): null {
    this.vetoes[why] = (this.vetoes[why] ?? 0) + 1;
    return null;
  }

  /** Décision d'entrée : null = pas d'achat. */
  private entry(v: TokenView, now: number): { score: number; detail: Record<string, number>; m: V3Metrics } | null {
    const p = this.p;
    // filtres de base (stratégie)
    if (!v.seenCreation || v.migrated || v.curve.complete) return null;
    if (v.ageSec < p.minAgeSec || v.ageSec > p.maxAgeSec) return null;
    if (v.netSol < p.minNetSol || v.netSol > p.maxNetSol) return null;
    if (v.uniqueBuyers < p.minUniqueBuyers || v.uniqueBuyers > p.maxUniqueBuyers) return null;
    this.signals++;
    // contrôles de sécurité obligatoires (RiskManager V3)
    if (this.halted) return this.veto('arrêt complet (−7 %)');
    if (this.entriesBlocked) return this.veto('plus d’entrée (−5 %)');
    if (!v.solQuoted || v.mayhemMode) return this.veto('courbe non supportée');
    if (v.creatorSold) return this.veto('le créateur a vendu');
    if (v.progressPct > p.maxProgressPct) return this.veto('trop près de la migration');
    if (this.positions.size + [...this.pending.values()].filter((o) => o.side === 'buy').length >= p.maxOpenPositions) return this.veto('positions max');
    if (now - this.lastEntryAt < p.cooldownAfterEntrySec * 1000) return this.veto('pause après entrée');
    if (now - this.lastLossAt < p.cooldownAfterLossSec * 1000) return this.veto('pause après perte');
    this.recentEntries = this.recentEntries.filter((t) => now - t < 60_000);
    if (this.recentEntries.length >= p.maxEntriesPerMinute) return this.veto('entrées par minute');
    if (this.executor.balanceSol() - p.positionSol < p.minReserveSol) return this.veto('réserve minimale');
    const m = this.metrics(v, now);
    if (m.earlySellers > 0) return this.veto('un premier acheteur revend');
    if (m.sellImpactPct > p.maxSellImpactPct) return this.veto('vente simulée > 5 % de slippage');
    if (m.liquidityDrop10sPct > p.maxLiquidityDrop10sPct) return this.veto('liquidité en baisse brutale');
    if (m.bigSell5s) return this.veto('grosse vente récente');
    if (m.mom20 > p.maxPump20sPct) return this.veto('hausse brutale déjà faite');
    if (m.buyRatio < p.minBuyRatio || m.buyVol20 <= m.sellVol20) return this.veto('pression acheteuse faible');
    const s = this.score(m, v.creatorSold);
    if (s.total < p.minScore) return this.veto(s.total >= 60 ? 'score 60-74 (observation)' : 'score < 60');
    return { score: s.total, detail: s.detail, m };
  }

  /** SOL net récupérable en vendant `tokens` maintenant (frais, priorité et rent compris). */
  private sellValue(pos: Position, curve: Curve, tokens: number, feeBps?: number): number {
    const gross = quoteSell(withOurTokens(curve, pos.tokens), tokens);
    const fee = (gross * (feeBps ?? this.o.paper.feeBps)) / 10_000;
    const rent = tokens >= pos.tokens ? this.o.paper.ataRentSol ?? ATA_RENT_SOL : 0;
    return gross - fee - this.txCost + rent;
  }

  /** Raison de vente (ordre du plan §4.5) ou null. Renvoie aussi la quantité à vendre. */
  exitDecision(pos: Position, v: TokenView, now: number): { why: string; tokens: number; stage?: 1 | 2 } | null {
    const p = this.p;
    const all = { tokens: pos.tokens };
    if (v.migrated || v.curve.complete) return { why: 'migration', ...all };
    const value = this.sellValue(pos, v.curve, pos.tokens, v.feeBps);
    if (!(value > 0)) return { why: 'cotation de vente indisponible', ...all };
    if (v.creatorSold && this.o.exitOnCreatorSell !== false) return { why: 'le créateur vend', ...all };
    const perToken = value / pos.tokens;
    const basis = pos.costSol / pos.initialTokens;
    const change = pct(perToken, basis);
    pos.peakValuePerToken = Math.max(pos.peakValuePerToken, perToken);
    if (change <= -p.stopLossPct) return { why: `stop-loss −${p.stopLossPct} %`, ...all };
    const d = this.data.get(pos.mint);
    const held = (now - pos.openedAt) / 1000;
    if (d) {
      const w5 = d.ticks.filter((t) => t.ts > now - 5_000);
      const liq5 = Math.max(v.curve.realSol, ...w5.map((t) => t.realSol));
      if (liq5 > 0 && (1 - v.curve.realSol / liq5) * 100 >= p.liquidityExitDropPct) return { why: 'chute de liquidité', ...all };
      if (held >= p.momentumExitAfterSec) {
        const w10 = d.ticks.filter((t) => t.ts > now - 10_000);
        const b = w10.filter((t) => t.isBuy).reduce((a, t) => a + t.sol, 0);
        const s = w10.filter((t) => !t.isBuy).reduce((a, t) => a + t.sol, 0);
        if (pct(v.price, this.priceAt(d, now - 10_000)) < 0 && s > b) return { why: 'momentum négatif (ventes > achats)', ...all };
      }
      if (held >= p.stagnationSec && pos.stage === 0) {
        const w = d.ticks.filter((t) => t.ts > now - p.stagnationSec * 1000).map((t) => t.price);
        const range = w.length ? (Math.max(...w) / Math.min(...w) - 1) * 100 : 0;
        if (range < p.stagnationRangePct && change < p.tp1Pct) return { why: `stagnation ${p.stagnationSec} s`, ...all };
      }
    }
    if (pos.stage === 0 && change >= p.tp1Pct) return { why: `TP1 +${p.tp1Pct} % (vente ${p.tp1Fraction * 100} %)`, tokens: Math.min(pos.tokens, pos.initialTokens * p.tp1Fraction), stage: 1 };
    if (pos.stage === 1 && change >= p.tp2Pct) return { why: `TP2 +${p.tp2Pct} % (vente ${p.tp2Fraction * 100} %)`, tokens: Math.min(pos.tokens, pos.initialTokens * p.tp2Fraction), stage: 2 };
    if (pct(pos.peakValuePerToken, basis) >= p.trailArmPct && perToken <= pos.peakValuePerToken * (1 - p.trailPct / 100)) return { why: `trailing ${p.trailPct} %`, ...all };
    if (held >= p.maxHoldSec) return { why: `durée max ${p.maxHoldSec} s`, ...all };
    return null;
  }

  // ── boucle ───────────────────────────────────────────────────────────────
  async handle(e: MarketEvent): Promise<void> {
    this.now = e.ts;
    await this.executeDue(e.ts);
    if (e.kind === 'tick') return this.onTick(e.ts);
    const creatorBefore = e.kind === 'trade' ? (this.market.view(e.mint, e.ts)?.creator ?? '') : '';
    const mint = this.market.apply(e);
    if (!mint) return;
    if (e.kind === 'trade') this.record(e, creatorBefore);
    const v = this.market.view(mint, e.ts);
    if (!v) return;
    const pos = this.positions.get(mint);
    if (pos) {
      if (e.kind === 'trade' && e.ts - pos.openedAt <= 60_000) pos.after.push([Math.round(e.ts - pos.openedAt), e.isBuy ? +e.sol.toFixed(4) : -e.sol.toFixed(4), v.price]);
      this.checkExit(pos, v, e.ts);
      return;
    }
    if (e.kind !== 'trade' || this.traded.has(mint) || this.pending.has(mint)) return;
    const ok = this.entry(v, e.ts);
    if (!ok) return;
    this.traded.add(mint);
    this.recentEntries.push(e.ts);
    this.lastEntryAt = e.ts;
    const delayMs = this.delay();
    const d = this.data.get(mint);
    this.pending.set(mint, {
      side: 'buy',
      mint,
      amount: this.p.positionSol,
      refPrice: v.price,
      spot: v.price,
      quote: v.price,
      curveAtDecision: v.curve,
      decidedAt: e.ts,
      executeAt: e.ts + delayMs,
      delayMs,
      maxSlippagePct: this.p.entrySlippagePct,
      reason: `score ${ok.score}/100 : mom ${ok.m.mom5.toFixed(0)}/${ok.m.mom10.toFixed(0)}/${ok.m.mom20.toFixed(0)} %, achats ${(ok.m.buyRatio * 100).toFixed(0)} %, ${ok.m.uniqueBuyers} acheteurs, +${ok.m.netSol.toFixed(1)} SOL nets à ${ok.m.ageSec.toFixed(0)} s`,
      entry: {
        score: ok.score,
        scoreDetail: ok.detail,
        metrics: ok.m,
        symbol: v.symbol,
        creator: v.creator,
        before: (d?.ticks ?? []).filter((t) => t.ts > e.ts - 30_000).map((t) => [Math.round(t.ts - e.ts), t.isBuy ? +t.sol.toFixed(4) : -t.sol.toFixed(4), t.price]),
      },
    });
  }

  private checkExit(pos: Position, v: TokenView, ts: number): void {
    if (this.pending.has(pos.mint) || pos.retryAfter > ts) return;
    const x = this.exitDecision(pos, v, ts);
    if (x) this.scheduleSell(pos, v, x.why, x.tokens, ts, x.stage);
  }

  private scheduleSell(pos: Position, v: TokenView, why: string, tokens: number, ts: number, stage?: 1 | 2): void {
    const delayMs = this.delay();
    this.pending.set(pos.mint, {
      side: 'sell',
      mint: pos.mint,
      amount: tokens,
      refPrice: v.price,
      spot: v.price,
      quote: this.sellValue(pos, v.curve, tokens, v.feeBps) / tokens,
      curveAtDecision: v.curve,
      decidedAt: ts,
      executeAt: ts + delayMs,
      delayMs,
      maxSlippagePct: pos.exitFailures > 0 ? 100 : this.p.exitSlippagePct,
      reason: why,
      partialStage: stage,
    });
  }

  private async executeDue(ts: number): Promise<void> {
    if (!this.pending.size) return;
    const due = [...this.pending.values()].filter((o) => o.executeAt <= ts).sort((a, b) => a.executeAt - b.executeAt);
    for (const o of due) {
      this.pending.delete(o.mint);
      const at = Number.isFinite(ts) ? o.executeAt : this.now;
      const v = this.market.view(o.mint, at);
      const curve = v?.curve ?? o.curveAtDecision;
      const pos = this.positions.get(o.mint);
      const order = { mint: o.mint, amount: o.amount, curve, refPrice: o.refPrice, ts: at, maxSlippagePct: o.maxSlippagePct, delayMs: o.delayMs, feeBps: v?.feeBps, heldTokens: o.side === 'sell' ? pos?.tokens : undefined };
      if (o.side === 'buy') {
        const r = await this.executor.buy(order);
        if (!r.ok) {
          this.failedTx++;
          continue;
        }
        const en = o.entry;
        if (!en) continue;
        this.positions.set(o.mint, {
          id: this.nextId++,
          mint: o.mint,
          symbol: en.symbol,
          creator: en.creator,
          openedAt: r.fill.ts,
          decidedAt: o.decidedAt,
          costSol: r.fill.sol,
          initialTokens: r.fill.tokens,
          tokens: r.fill.tokens,
          realizedSol: 0,
          feesSol: r.fill.feesSol,
          entrySpot: o.spot,
          entryPrice: r.fill.price,
          entrySlippagePct: r.fill.slippagePct,
          entryDelayMs: o.delayMs,
          peakValuePerToken: 0,
          stage: 0,
          exitFailures: 0,
          retryAfter: 0,
          score: en.score,
          scoreDetail: en.scoreDetail,
          metrics: en.metrics,
          reason: o.reason,
          sells: [],
          before: en.before,
          after: [],
        });
      } else if (pos) {
        const r = await this.executor.sell(order);
        if (!r.ok) {
          this.failedTx++;
          pos.exitFailures++;
          pos.retryAfter = this.now + 3000;
          if (pos.exitFailures >= 5) this.close(pos, this.now, `${o.reason} — invendable (perte totale)`);
          continue;
        }
        pos.exitFailures = 0;
        pos.realizedSol += r.fill.sol;
        pos.feesSol += r.fill.feesSol;
        pos.tokens -= r.fill.tokens;
        pos.sells.push({ at: r.fill.ts, decidedAt: o.decidedAt, reason: o.reason, tokens: r.fill.tokens, sol: r.fill.sol, spotAtDecision: o.spot, quoteAtDecision: o.quote, slippagePct: r.fill.slippagePct, delayMs: o.delayMs });
        if (o.partialStage) pos.stage = o.partialStage;
        if (pos.tokens <= pos.initialTokens * 1e-9) this.close(pos, r.fill.ts, o.reason);
      }
    }
  }

  private equity(ts: number): number {
    let eq = this.executor.balanceSol();
    for (const pos of this.positions.values()) {
      const v = this.market.view(pos.mint, ts);
      if (v) eq += Math.max(0, this.sellValue(pos, v.curve, pos.tokens, v.feeBps));
    }
    for (const o of this.pending.values()) if (o.side === 'buy') eq += o.amount;
    return eq;
  }

  private onTick(ts: number): void {
    for (const pos of [...this.positions.values()]) {
      const v = this.market.view(pos.mint, ts);
      if (v) this.checkExit(pos, v, ts);
    }
    const dd = pct(this.equity(ts), this.startSol);
    if (dd <= -this.p.alertLossPct && !this.alerts.length) this.alerts.push(`alerte −${this.p.alertLossPct} % à ${new Date(ts).toISOString()}`);
    if (dd <= -this.p.stopEntriesLossPct && !this.entriesBlocked) {
      this.entriesBlocked = true;
      this.alerts.push(`plus d’entrée (−${this.p.stopEntriesLossPct} %) à ${new Date(ts).toISOString()}`);
    }
    if (dd <= -this.p.haltLossPct && !this.halted) {
      this.halted = `perte de ${dd.toFixed(1)} %`;
      this.alerts.push(`arrêt complet (−${this.p.haltLossPct} %) à ${new Date(ts).toISOString()}`);
      for (const [mint, o] of this.pending) if (o.side === 'buy') this.pending.delete(mint);
      for (const pos of this.positions.values()) {
        const v = this.market.view(pos.mint, ts);
        if (v && !this.pending.has(pos.mint)) this.scheduleSell(pos, v, 'arrêt complet', pos.tokens, ts);
      }
    }
    if (ts - this.lastPrune >= 60_000) {
      this.lastPrune = ts;
      const keep = new Set([...this.positions.keys(), ...this.pending.keys()]);
      this.market.prune(ts, 600, keep);
      for (const k of this.data.keys()) if (!keep.has(k) && !this.market.has(k)) this.data.delete(k);
    }
  }

  private close(pos: Position, at: number, why: string): void {
    this.positions.delete(pos.mint);
    const pnlSol = pos.realizedSol - pos.costSol;
    if (pnlSol < 0) this.lastLossAt = at;
    const sold = pos.sells.reduce((a, s) => a + s.tokens, 0);
    const theo = sold > 0 ? pos.sells.reduce((a, s) => a + (s.tokens / sold) * s.spotAtDecision, 0) : 0;
    const t: V3Trade = {
      id: pos.id,
      mint: pos.mint,
      symbol: pos.symbol,
      creator: pos.creator,
      openedAt: pos.openedAt,
      closedAt: at,
      decidedAt: pos.decidedAt,
      costSol: pos.costSol,
      proceedsSol: pos.realizedSol,
      pnlSol,
      pnlPct: (pnlSol / pos.costSol) * 100,
      theoreticalPnlPct: pct(theo, pos.entrySpot),
      holdSec: Math.max(0, (at - pos.openedAt) / 1000),
      maxHoldSec: this.p.maxHoldSec,
      score: pos.score,
      scoreDetail: pos.scoreDetail,
      metrics: pos.metrics,
      entryReason: pos.reason,
      exitReason: why,
      entrySpot: pos.entrySpot,
      entryPrice: pos.entryPrice,
      entrySlippagePct: pos.entrySlippagePct,
      entryDelayMs: pos.entryDelayMs,
      feesSol: pos.feesSol,
      sells: pos.sells,
      before: pos.before,
      after: pos.after,
    };
    this.trades.push(t);
    this.o.onTrade?.(t);
  }

  /** Fin de session : exécute les ordres en attente puis vend le reste à tout prix (5 essais). */
  async finish(): Promise<{ pnlSol: number; trades: V3Trade[] }> {
    await this.executeDue(Number.POSITIVE_INFINITY);
    for (const pos of [...this.positions.values()]) {
      for (let i = 0; i < 5 && this.positions.has(pos.mint); i++) {
        const v = this.market.view(pos.mint, this.now);
        if (!v) break;
        const r = await this.executor.sell({ mint: pos.mint, amount: pos.tokens, curve: v.curve, refPrice: v.price, ts: this.now, maxSlippagePct: 100, delayMs: 0, feeBps: v.feeBps });
        if (r.ok) {
          pos.realizedSol += r.fill.sol;
          pos.feesSol += r.fill.feesSol;
          pos.sells.push({ at: this.now, decidedAt: this.now, reason: 'fin de session', tokens: r.fill.tokens, sol: r.fill.sol, spotAtDecision: v.price, quoteAtDecision: r.fill.price, slippagePct: r.fill.slippagePct, delayMs: 0 });
          pos.tokens = 0;
          this.close(pos, this.now, 'fin de session');
        } else this.failedTx++;
      }
      if (this.positions.has(pos.mint)) this.close(pos, this.now, 'invendable (perte totale)');
    }
    return { pnlSol: this.executor.balanceSol() - this.startSol, trades: this.trades };
  }
}
