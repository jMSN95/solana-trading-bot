/**
 * Orchestrateur : événement → état (2) → stratégie (3) → RiskManager (4) → exécuteur (5) → journal (6).
 *
 * Exécution différée réaliste : un ordre décidé à t n'est exécuté qu'au premier événement
 * postérieur à t + délai (retard du flux + atterrissage de la tx), sur la courbe de CE moment.
 * Le slippage et les pertes en cas de rug sont donc ceux du vrai marché pendant le délai.
 *
 * Traitement strictement séquentiel : une rafale d'événements ne peut pas contourner le RiskManager.
 */
import { performance } from 'node:perf_hooks';
import { MarketState } from './2-parser/state';
import type { Strategy } from './3-strategy/strategies';
import { RiskManager } from './4-decision/risk-manager';
import type { Executor } from './5-execution/executor';
import { iso, type JsonlFile, type Logger } from './6-monitoring/logger';
import { FeedLag } from './6-monitoring/feed-lag';
import { buildReport, Latency, type Report } from './6-monitoring/metrics';
import type { ClosedTrade, Curve, ExecResult, MarketEvent, SimulatedPosition, TokenView } from './types';

export interface BotParts {
  strategy: Strategy;
  risk: RiskManager;
  executor: Executor;
  log: Logger;
  journal?: JsonlFile;
  label?: string;
  /** Qualité du flux live : raison de suspendre les achats (coupure, rattrapage, pertes), null si sain. */
  feedGuard?: () => string | null;
}

type Failure = Extract<ExecResult, { ok: false }>;

interface PendingOrder {
  side: 'buy' | 'sell';
  mint: string;
  symbol: string;
  creator: string;
  amount: number;
  refPrice: number;
  /** Courbe à la décision, au cas où le token aurait disparu de l'état. */
  curveAtDecision: Curve;
  decidedAt: number;
  executeAt: number;
  delayMs: number;
  maxSlippagePct: number;
  reason: string;
  /** Achat : nervosité figée à la décision. Vente : true si vente partielle (TP1). */
  nEntry?: number;
  partial?: boolean;
}

export class Bot {
  readonly market = new MarketState();
  readonly latency = new Latency();
  /** Retard du flux de données, mesuré en continu sur l'heure des blocs. */
  readonly feedLag = new FeedLag();
  private readonly positions = new Map<string, SimulatedPosition>();
  private readonly pending = new Map<string, PendingOrder>();
  private readonly closed: ClosedTrade[] = [];
  private readonly traded = new Set<string>();
  private readonly equityCurve: number[];
  private readonly startSol: number;
  private signals = 0;
  private vetoed = 0;
  private failedTx = 0;
  private failedTxSol = 0;
  private now = 0;
  private lastPrune = 0;
  private lastEquity = 0;

  constructor(private readonly p: BotParts) {
    this.startSol = p.executor.balanceSol();
    this.equityCurve = [this.startSol];
  }

  get label(): string {
    return this.p.label ?? this.p.strategy.name;
  }
  get open(): readonly SimulatedPosition[] {
    return [...this.positions.values()];
  }
  get trades(): readonly ClosedTrade[] {
    return this.closed;
  }

  async handle(e: MarketEvent): Promise<void> {
    const t0 = performance.now();
    this.now = e.ts;
    // 1. exécuter d'abord les ordres arrivés à échéance, sur l'état du marché AVANT cet événement
    await this.executeDue(e.ts);
    if (e.kind === 'tick') return this.onTick(e.ts);

    // un trade rattrapé après une coupure porte l'heure du rattrapage : il fausserait la mesure du retard du flux
    if (e.kind === 'trade' && !e.recovered) this.feedLag.add(e.ts, e.chainTs);
    const mint = this.market.apply(e);
    if (!mint) return;
    const view = this.market.view(mint, e.ts);
    if (!view) return;

    const pos = this.positions.get(mint);
    if (pos) {
      pos.lastPrice = view.price;
      pos.peakPrice = Math.max(pos.peakPrice, view.price);
      const why = this.pending.has(mint) || (pos.retryAfter ?? 0) > e.ts ? null : this.p.risk.exitReason(pos, view, e.ts);
      if (why) this.scheduleSell(pos, view, why, e.ts);
      return;
    }

    if (e.kind !== 'trade' || this.p.risk.halted || this.traded.has(mint)) return;
    const signal = this.p.strategy.evaluate(view);
    if (!signal) return;
    this.signals++;

    const pendingBuys = [...this.pending.values()].filter((o) => o.side === 'buy');
    const verdict = this.p.risk.approve({
      token: view,
      balanceSol: this.p.executor.balanceSol() - pendingBuys.reduce((a, o) => a + o.amount, 0),
      openPositions: this.positions.size + pendingBuys.length,
      alreadyTraded: this.traded.has(mint),
      inFlight: this.pending.has(mint),
      now: e.ts,
      feedLagMs: this.feedLag.medianMs(),
      feedBlockReason: this.p.feedGuard?.() ?? null,
      startSol: this.startSol,
      committedSol: [...this.positions.values()].reduce((a, p) => a + p.costSol, 0) + pendingBuys.reduce((a, o) => a + o.amount, 0),
    });
    if (!verdict.ok) {
      this.vetoed++;
      this.p.log.debug(`veto ${view.symbol} : ${verdict.reason}`);
      return;
    }

    this.traded.add(mint);
    this.latency.add('décision (ms réels)', performance.now() - t0);
    const delayMs = this.p.executor.nextDelayMs(this.feedLag.medianMs());
    this.pending.set(mint, {
      side: 'buy',
      mint,
      symbol: view.symbol,
      creator: view.creator,
      amount: verdict.sizeSol,
      refPrice: view.price,
      curveAtDecision: view.curve,
      decidedAt: e.ts,
      executeAt: e.ts + delayMs,
      delayMs,
      maxSlippagePct: verdict.maxSlippagePct,
      reason: signal.reason,
      nEntry: this.p.risk.entryNervosity(view) ?? undefined,
    });
  }

  private scheduleSell(pos: SimulatedPosition, view: TokenView, why: string, ts: number): void {
    const delayMs = this.p.executor.nextDelayMs(this.feedLag.medianMs());
    const partial = why === RiskManager.TP1;
    this.pending.set(pos.mint, {
      side: 'sell',
      partial,
      mint: pos.mint,
      symbol: pos.symbol,
      creator: pos.creator,
      amount: partial ? pos.tokens * this.p.risk.cfg.tp1Fraction : pos.tokens,
      refPrice: view.price,
      curveAtDecision: view.curve,
      decidedAt: ts,
      executeAt: ts + delayMs,
      delayMs,
      // après un premier échec, on vend à tout prix (comme un vrai bot qui doit sortir)
      maxSlippagePct: (pos.exitFailures ?? 0) > 0 ? 100 : this.p.risk.cfg.exitSlippagePct,
      reason: why,
    });
  }

  /** Exécute les ordres dont l'échéance est passée (tous si `ts` = +∞). */
  private async executeDue(ts: number): Promise<void> {
    if (this.pending.size === 0) return;
    const due = [...this.pending.values()].filter((o) => o.executeAt <= ts).sort((a, b) => a.executeAt - b.executeAt);
    for (const o of due) {
      this.pending.delete(o.mint);
      const at = Number.isFinite(ts) ? o.executeAt : this.now;
      const view = this.market.view(o.mint, at);
      const curve = view?.curve ?? o.curveAtDecision;
      const held = o.partial ? this.positions.get(o.mint)?.tokens : undefined;
      const order = { mint: o.mint, amount: o.amount, curve, refPrice: o.refPrice, ts: at, maxSlippagePct: o.maxSlippagePct, delayMs: o.delayMs, feeBps: view?.feeBps, heldTokens: held };
      this.latency.add('délai décision → exécution (ms)', o.delayMs);
      if (o.side === 'buy') await this.fillBuy(o, await this.p.executor.buy(order), view);
      else await this.fillSell(o, await this.p.executor.sell(order));
    }
  }

  private async fillBuy(o: PendingOrder, res: ExecResult, view: TokenView | undefined): Promise<void> {
    if (!res.ok) return this.fail('achat', o.symbol, res);
    const f = res.fill;
    this.latency.add('slippage réel achat (%)', f.slippagePct);
    this.positions.set(o.mint, {
      mint: o.mint,
      symbol: o.symbol,
      creator: o.creator,
      openedAt: f.ts,
      entryPrice: f.price,
      tokens: f.tokens,
      costSol: f.sol,
      peakPrice: f.price,
      lastPrice: view?.price ?? o.refPrice,
      reason: o.reason,
      ...(o.nEntry != null && this.p.risk.cfg.exitMode !== 'fixed' ? { nEntry: o.nEntry, ...this.p.risk.entryExits(o.nEntry) } : {}),
    });
    this.p.log.info(`ACHAT ${o.symbol} ${f.sol.toFixed(4)} SOL — ${o.reason}`, { slippagePct: +f.slippagePct.toFixed(2), délaiMs: Math.round(f.latencyMs) });
    this.p.journal?.write({ ...f, ts: iso(f.ts), decidedAt: iso(o.decidedAt), event: 'buy', strategy: this.label, symbol: o.symbol, reason: o.reason });
  }

  private async fillSell(o: PendingOrder, res: ExecResult): Promise<void> {
    const pos = this.positions.get(o.mint);
    if (!pos) return;
    if (!res.ok) {
      // la position reste ouverte : nouvel essai dans 3 s, à tout prix ; après 5 échecs, perte totale
      pos.exitFailures = (pos.exitFailures ?? 0) + 1;
      pos.retryAfter = this.now + 3000;
      this.fail('vente', o.symbol, res);
      if (pos.exitFailures >= 5) this.close(pos, 0, this.now, `${o.reason} — invendable (perte totale)`);
      return;
    }
    this.latency.add('slippage réel vente (%)', res.fill.slippagePct);
    if (o.partial && res.fill.tokens < pos.tokens) {
      // TP1 : on encaisse une partie, le reste continue avec stop au breakeven et trailing
      pos.tokens -= res.fill.tokens;
      pos.realizedSol = (pos.realizedSol ?? 0) + res.fill.sol;
      pos.tp1Done = true;
      pos.exitFailures = 0;
      this.p.log.info(`VENTE PARTIELLE ${o.symbol} +${res.fill.sol.toFixed(4)} SOL [${o.reason}]`);
      this.p.journal?.write({ ...res.fill, ts: iso(res.fill.ts), event: 'sell-partial', strategy: this.label, symbol: o.symbol, reason: o.reason });
      return;
    }
    this.close(pos, res.fill.sol, res.fill.ts, o.reason);
    if (o.reason === 'le créateur vend') this.p.risk.ban(pos.creator);
  }

  private async onTick(ts: number): Promise<void> {
    for (const pos of this.open) {
      if (this.pending.has(pos.mint) || (pos.retryAfter ?? 0) > ts) continue;
      const view = this.market.view(pos.mint, ts);
      const why = view && this.p.risk.exitReason(pos, view, ts);
      if (view && why) this.scheduleSell(pos, view, why, ts);
    }
    const lag = this.feedLag.medianMs();
    if (lag !== null) this.latency.add('retard du flux (ms)', lag);
    const eq = this.equity();
    if (ts - this.lastEquity >= 10_000) {
      this.equityCurve.push(eq);
      this.lastEquity = ts;
    }
    if (this.p.risk.checkSession(eq, this.startSol)) {
      this.p.log.warn(`⛔ COUPE-CIRCUIT — ${this.p.risk.halted} — fermeture de tout`);
      for (const [mint, o] of this.pending) if (o.side === 'buy') this.pending.delete(mint);
      for (const pos of this.open) {
        const view = this.market.view(pos.mint, ts);
        if (view && !this.pending.has(pos.mint)) this.scheduleSell(pos, view, 'coupe-circuit', ts);
      }
    }
    if (ts - this.lastPrune >= 60_000) {
      this.market.prune(ts, 600, new Set([...this.positions.keys(), ...this.pending.keys()]));
      this.lastPrune = ts;
    }
  }

  /** Valeur liquidative approximative (prix spot). */
  equity(): number {
    let v = this.p.executor.balanceSol();
    for (const pos of this.positions.values()) v += pos.tokens * pos.lastPrice;
    return v;
  }

  private close(pos: SimulatedPosition, proceedsSol: number, at: number, why: string): void {
    this.positions.delete(pos.mint);
    proceedsSol += pos.realizedSol ?? 0;
    const pnlSol = proceedsSol - pos.costSol;
    const trade: ClosedTrade = {
      mint: pos.mint,
      symbol: pos.symbol,
      openedAt: pos.openedAt,
      closedAt: at,
      costSol: pos.costSol,
      proceedsSol,
      pnlSol,
      pnlPct: (pnlSol / pos.costSol) * 100,
      holdSec: Math.max(0, (at - pos.openedAt) / 1000),
      entryReason: pos.reason,
      exitReason: why,
      nEntry: pos.nEntry,
      slPct: pos.slPct,
      tp1Done: pos.tp1Done,
    };
    this.closed.push(trade);
    this.p.log.info(`VENTE ${pos.symbol} [${why}] ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(4)} SOL (${trade.pnlPct.toFixed(1)} %) après ${trade.holdSec.toFixed(0)} s`);
    this.p.journal?.write({ ...trade, ts: iso(at), event: 'sell', strategy: this.label });
  }

  private fail(side: string, symbol: string, res: Failure): void {
    this.failedTx++;
    this.failedTxSol += res.costSol;
    this.p.log.debug(`échec ${side} ${symbol} : ${res.reason}`);
    this.p.journal?.write({ ...res, ts: iso(this.now), event: 'failed', side, symbol });
  }

  /** Exécute les ordres en attente, ferme le reste (5 tentatives, sinon perte totale), renvoie le rapport. */
  async finish(): Promise<Report> {
    await this.executeDue(Number.POSITIVE_INFINITY);
    for (const pos of this.open) {
      for (let i = 0; i < 5 && this.positions.has(pos.mint); i++) {
        const view = this.market.view(pos.mint, this.now);
        if (!view) break;
        const res = await this.p.executor.sell({ mint: pos.mint, amount: pos.tokens, curve: view.curve, refPrice: view.price, ts: this.now, maxSlippagePct: 100, delayMs: 0 });
        if (res.ok) this.close(pos, res.fill.sol, this.now, 'fin de session');
        else this.fail('vente', pos.symbol, res);
      }
      if (this.positions.has(pos.mint)) this.close(pos, 0, this.now, 'invendable (perte totale)');
    }
    this.equityCurve.push(this.equity());
    return buildReport({
      label: this.label,
      startSol: this.startSol,
      endSol: this.p.executor.balanceSol(),
      closed: this.closed,
      equity: this.equityCurve,
      signals: this.signals,
      vetoed: this.vetoed,
      failedTx: this.failedTx,
      failedTxSol: this.failedTxSol,
      halted: this.p.risk.halted,
    });
  }
}
