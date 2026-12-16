/**
 * Compte de session du Bot E : exécution IDENTIQUE à PumpSwapTrader (délai flux + atterrissage, frais réels du pool,
 * priority fee, rent d'ATA rendue à la fermeture, 5 % de tx ratées, contrôle de slippage, trous du flux), plus :
 * vente partielle, take profit final, trailing stop, et les règles de session (objectif, stop, pause après pertes).
 */
import { ammBuy, ammSell, spot, type Swap, withOurBase } from '../2-parser/pumpswap';
import { effQuote, chainMs, GAP_WAIT_MS, gapPolicy, type PoolBook } from '../3-strategy/pumpswap-momentum';
import { Rng } from '../shared/rng';
import { type ExitParams, positionSol, type SessionParams } from './params';
import { entryGuard } from '../shared/entry-guard';

export interface ETrade {
  account: string;
  pool: string;
  entryTc: number;
  exitTc: number;
  solIn: number;
  solOut: number;
  pnlSol: number;
  pnlPct: number;
  reasons: string[];
  entrySlippagePct: number;
  exitSlippagePct: number;
  entryDelayMs: number;
  exitDelayMs: number;
  /** Frais du pool + priority fees + tx ratées imputées à ce trade (SOL). */
  feesSol: number;
  dataGap: boolean;
  // ── détail ajouté le 27/11 (plateforme v4) ; absent des journaux plus anciens ──
  /** Stratégie à l'origine du trade (portefeuille commun). */
  tag?: string;
  sizeSol?: number;
  /** Réserves du pool à l'exécution de l'achat et de la dernière vente (SOL et tokens, unités entières). */
  entryReserveSol?: number;
  entryReserveToken?: number;
  exitReserveSol?: number;
  exitReserveToken?: number;
  /** Prix spot au moment de la décision, puis prix moyen réellement obtenu (lamports par unité de token). */
  entryTriggerPx?: number;
  entryFillPx?: number;
  exitTriggerPx?: number;
  exitFillPx?: number;
  /** Coûts séparés (SOL) : frais du pool + priority fee à l'achat, à la vente, et priority fees des ventes ratées. */
  entryCostSol?: number;
  exitCostSol?: number;
  failedSellSol?: number;
  /** Vente exécutée en acceptant 100 % de slippage (après 2 échecs, stop de session ou fin de session). */
  forcedExit?: boolean;
  /** Retard du flux utilisé pour l'achat (ms). */
  lagMs?: number;
}

export const EXEC = {
  priorityFeeSol: 0.00005,
  ataRentSol: 0.00203928,
  feedLagMs: Number(process.env.FEED_SIM_LAG_MS ?? 400),
  txLatencyMs: 800,
  jitterMs: 300,
  failureRate: 0.05,
  /** Délai ajouté à chaque ordre (test de sensibilité « +2 s »). */
  extraDelayMs: Number(process.env.SIM_EXTRA_DELAY_MS ?? 0),
};

export interface Pos {
  pool: string;
  tokens: number;
  initialTokens: number;
  solIn: number;
  solOut: number;
  entryPx: number;
  peakPx: number;
  entryTc: number;
  entrySlip: number;
  entryDelay: number;
  exitSlips: number[];
  exitDelays: number[];
  fees: number;
  partialDone: boolean;
  pendingSell: boolean;
  closing: boolean;
  sellFails: number;
  reasons: string[];
  dataGap: boolean;
  size: number;
  tag?: string;
  entryReserveSol: number;
  entryReserveToken: number;
  entryTriggerPx: number;
  entryFillPx: number;
  entryCost: number;
  exitCost: number;
  failCost: number;
  lagMs?: number;
  lastExit?: { reserveSol: number; reserveToken: number; triggerPx: number; fillPx: number; forced: boolean };
  /** 11/12 : heure réelle (ms) de l'entrée, relevée par la politique de sortie ; gardée quand la position passe à la séance suivante. */
  entryReal?: number;
  /** 11/12 : état propre à la politique de sortie (objectif et stop d'un token, PN30z), gardé d'une séance à l'autre. */
  meta?: Record<string, number>;
}

interface Order {
  side: 'buy' | 'sell';
  pool: string;
  at: number;
  decidedAt: number;
  refPx: number;
  slipPct: number;
  /** Vente : part des tokens détenus à vendre (1 = tout). */
  fraction: number;
  reason: string;
  gap?: boolean;
  /** Réserves d'avant le trou (mode 'worst', voir gapPolicy). */
  stale?: { base: number; quote: number };
  waitPool?: boolean;
  size?: number;
  tag?: string;
  lagMs?: number;
}

/** Position qui vient d'être achetée (pour les alertes ; ne change rien à la simulation). */
export interface OpenInfo {
  account: string;
  pool: string;
  entryTc: number;
  solIn: number;
  size: number;
  entryReserveSol: number;
  entrySlippagePct: number;
  entryDelayMs: number;
  dataGap: boolean;
}

export class SessionAccount {
  /** Alertes (Telegram) : position ouverte, position fermée. Une erreur ici n'arrête jamais la simulation. */
  onOpen?: (p: OpenInfo) => void;
  onClose?: (t: ETrade) => void;
  /**
   * Décision d'achat ou de vente, au moment où elle est prise (avant le délai simulé). Sert au miroir réel
   * (5-execution/live). Absente : rien ne change. Une erreur ici n'arrête jamais la simulation.
   */
  onDecision?: (d: { side: 'buy' | 'sell'; pool: string; fraction: number; reason: string; tag?: string }) => void;
  balance: number;
  readonly open = new Map<string, Pos>();
  readonly trades: ETrade[] = [];
  readonly orders: Order[] = [];
  readonly size: number;
  failedTx = 0;
  /** Événements de session (objectif atteint, stop, pauses). */
  readonly events: string[] = [];
  targetHit = false;
  stopHit = false;
  private lossRun = 0;
  private pausedUntil = -Infinity;
  private readonly lastEntry = new Map<string, number>();
  private readonly rng: Rng;
  /** Retard réel du flux (ms) à utiliser pour les prochains ordres ; sinon EXEC.feedLagMs. */
  lagMs?: number;
  /** Bloqué par le gestionnaire de risque (plus aucune entrée). */
  blocked = false;
  /** Stop de session en SOL, s'il diffère de stopPct (budget journalier restant). */
  stopSol?: number;
  /**
   * Politique de sortie externe (comptes GARDE seulement). Absente : règles de `exit`, à l'identique.
   * Présente : elle REMPLACE les règles de `exit` pour ce compte (le stop de session reste appliqué).
   */
  exitPolicy?: (p: Readonly<Pos>, now: number, px: number) => { fraction: number; reason: string; slipPct?: number } | null;

  constructor(
    readonly name: string,
    private readonly book: PoolBook,
    readonly exit: ExitParams,
    readonly s: SessionParams,
    seed: number,
    private readonly onTrade: (t: ETrade) => void = () => {},
  ) {
    this.balance = s.startSol;
    this.size = positionSol(s, exit.stopLossPct);
    this.rng = new Rng(seed);
  }

  private delay(): number {
    return Math.max(100, (this.lagMs ?? EXEC.feedLagMs) + EXEC.txLatencyMs + EXEC.extraDelayMs + EXEC.jitterMs * this.rng.normal());
  }

  realizedPnl(): number {
    return this.trades.reduce((a, t) => a + t.pnlSol, 0) - this.unassignedFees;
  }
  /** Coûts de tx ratées à l'achat (pas de trade auquel les rattacher). */
  private unassignedFees = 0;

  /** Réalisé + latent (positions valorisées à la revente sur les réserves actuelles). */
  equityPnl(): number {
    let v = this.balance;
    for (const p of this.open.values()) {
      const st = this.book.get(p.pool);
      if (st) v += Math.min(st.quote, ammSell(st.base, effQuote(st), p.tokens, this.book.feeTier(p.pool) ?? 30)) / 1e9 + EXEC.ataRentSol;
    }
    for (const o of this.orders) if (o.side === 'buy') v += (o.size ?? this.size) + EXEC.priorityFeeSol + EXEC.ataRentSol;
    return v - this.s.startSol;
  }

  /** Positions ouvertes + achats en attente. */
  openCount(): number {
    return this.open.size + this.orders.filter((o) => o.side === 'buy').length;
  }

  canEnter(pool: string, now: number, size = this.size): boolean {
    if (entryGuard.reason()) return false; // flux incomplet / coupé / en rattrapage : aucune entrée (cf. entry-guard)
    if (this.blocked || this.targetHit || this.stopHit || now < this.pausedUntil) return false;
    if (this.open.has(pool) || this.orders.some((o) => o.pool === pool)) return false;
    if (now - (this.lastEntry.get(pool) ?? -Infinity) < this.s.poolCooldownMs) return false;
    const busy = this.open.size + this.orders.filter((o) => o.side === 'buy').length;
    return busy < this.s.maxOpen && this.balance >= size + 0.01;
  }

  enter(pool: string, now: number, opt: { size?: number; tag?: string } = {}): boolean {
    const st = this.book.get(pool);
    const size = opt.size ?? this.size;
    if (!st || !this.canEnter(pool, now, size)) return false;
    this.lastEntry.set(pool, now);
    this.orders.push({ side: 'buy', pool, at: now + this.delay(), decidedAt: now, refPx: spot(st.base, effQuote(st)), slipPct: this.s.maxEntrySlippagePct, fraction: 1, reason: 'entrée', size, tag: opt.tag, lagMs: this.lagMs });
    this.decide({ side: 'buy', pool, fraction: 1, reason: 'entrée', ...(opt.tag ? { tag: opt.tag } : {}) });
    return true;
  }

  private sell(p: Pos, now: number, fraction: number, reason: string, slipPct = this.s.maxExitSlippagePct): void {
    const st = this.book.get(p.pool);
    p.pendingSell = true;
    if (fraction >= 1) p.closing = true;
    this.orders.push({ side: 'sell', pool: p.pool, at: now + this.delay(), decidedAt: now, refPx: st ? spot(st.base, effQuote(st)) : p.entryPx, slipPct, fraction, reason });
    this.decide({ side: 'sell', pool: p.pool, fraction, reason });
  }

  private decide(d: Parameters<NonNullable<SessionAccount['onDecision']>>[0]): void {
    if (!this.onDecision) return;
    try {
      this.onDecision(d);
    } catch {
      /* miroir réel : jamais d'effet sur la simulation */
    }
  }

  /** 11/12 : positions encore ouvertes après closeAll(keep), à reprendre à la séance suivante (copies). */
  carryOut(): Pos[] {
    return [...this.open.values()].filter((p) => !p.closing && !p.pendingSell).map((p) => structuredClone(p));
  }

  /**
   * 11/12 : reprise de positions d'une séance précédente. Le SOL engagé sort du solde de la séance (comme un achat) ;
   * le résultat de la vente sera compté dans la séance qui vend. Pas de nouvel achat sur ces pools pendant le délai.
   */
  carryIn(list: readonly Pos[]): void {
    for (const p of list) {
      if (this.open.has(p.pool)) continue;
      this.open.set(p.pool, { ...structuredClone(p), pendingSell: false, closing: false, sellFails: 0 });
      this.balance -= p.solIn - p.solOut;
      this.lastEntry.set(p.pool, p.entryTc);
    }
  }

  /** true si le compte détient le pool ou a un ordre en cours dessus (réconciliation du miroir réel). */
  holds(pool: string): boolean {
    return this.open.has(pool) || this.orders.some((o) => o.pool === pool);
  }

  onGap(lastSeen: number): void {
    for (const p of this.open.values()) p.dataGap = true;
    if (gapPolicy.mode !== 'stale') {
      for (const o of this.orders) {
        o.gap = true;
        if (o.waitPool) continue;
        o.waitPool = true;
        const st = this.book.get(o.pool);
        if (st && gapPolicy.mode === 'worst') o.stale = { base: st.base, quote: effQuote(st) };
      }
      return;
    }
    const saved = this.book.now;
    for (const o of this.orders.splice(0)) {
      o.gap = true;
      this.book.now = Math.max(lastSeen, o.at);
      if (o.side === 'buy') this.fillBuy(o, this.book.now);
      else this.fillSell(o, this.book.now);
    }
    this.book.now = saved;
  }

  onSwap(s: Swap | undefined): void {
    const now = this.book.now;
    for (let i = this.orders.length - 1; i >= 0; i--) {
      const o = this.orders[i];
      if (!o) continue;
      const hit = s !== undefined && s.pool === o.pool && chainMs(s) >= o.at;
      if (!hit && now < o.at + (o.waitPool ? GAP_WAIT_MS : 2000)) continue;
      this.orders.splice(i, 1);
      if (o.side === 'buy') this.fillBuy(o, now);
      else this.fillSell(o, now);
    }
    const e = this.exit;
    for (const p of this.open.values()) {
      if (p.pendingSell) continue;
      const st = this.book.get(p.pool);
      if (!st) continue;
      const px = spot(st.base, effQuote(st));
      p.peakPx = Math.max(p.peakPx, px);
      if (this.exitPolicy) {
        const d = this.exitPolicy(p, now, px);
        if (d) this.sell(p, now, d.fraction, d.reason, d.slipPct);
        continue;
      }
      const r = (px / p.entryPx - 1) * 100;
      const peak = (p.peakPx / p.entryPx - 1) * 100;
      if (r <= -e.stopLossPct) this.sell(p, now, 1, `SL ${r.toFixed(1)} %`);
      else if (r >= e.takeProfitPct) this.sell(p, now, 1, `TP +${r.toFixed(1)} %`);
      else if (e.partialPct > 0 && !p.partialDone && r >= e.partialPct) this.sell(p, now, e.partialFraction, `partielle +${r.toFixed(1)} %`);
      else if (e.trailPct > 0 && peak >= e.trailArmPct && px <= p.peakPx * (1 - e.trailPct / 100)) this.sell(p, now, 1, `trailing (plus haut +${peak.toFixed(1)} %)`);
      else if (now - p.entryTc >= e.maxHoldMs) this.sell(p, now, 1, 'durée max');
    }
    // stop de session sur réalisé + latent : on vend tout et on arrête
    if (!this.stopHit && this.equityPnl() <= -(this.stopSol ?? (this.s.startSol * this.s.stopPct) / 100)) {
      this.stopHit = true;
      this.events.push(`stop de session −${this.s.stopPct} % (${this.equityPnl().toFixed(4)} SOL)`);
      for (let i = this.orders.length - 1; i >= 0; i--) if (this.orders[i]?.side === 'buy') this.orders.splice(i, 1);
      for (const p of this.open.values()) if (!p.closing) {
        this.orders.splice(0, this.orders.length, ...this.orders.filter((o) => o.pool !== p.pool));
        p.pendingSell = false;
        this.sell(p, now, 1, 'stop de session', 100);
      }
    }
  }

  private failed(): void {
    this.balance -= EXEC.priorityFeeSol;
    this.failedTx++;
  }

  private fillBuy(o: Order, now: number): void {
    const st = this.book.get(o.pool);
    if (!st || this.stopHit) return;
    if (this.rng.chance(EXEC.failureRate)) {
      this.failed();
      this.unassignedFees += EXEC.priorityFeeSol;
      return;
    }
    const fee = this.book.feeTier(o.pool) ?? 30;
    const size = o.size ?? this.size;
    const lamports = size * 1e9;
    let tokens = ammBuy(st.base, effQuote(st), lamports, fee);
    if (o.stale) {
      const t2 = ammBuy(o.stale.base, o.stale.quote, lamports, fee);
      if (t2 > 0) tokens = Math.min(tokens, t2);
    }
    if (!(tokens > 0)) return;
    const slip = (lamports / tokens / o.refPx - 1) * 100;
    if (slip > o.slipPct + fee / 100) {
      this.failed();
      this.unassignedFees += EXEC.priorityFeeSol;
      return;
    }
    const debit = size + EXEC.priorityFeeSol + EXEC.ataRentSol;
    this.balance -= debit;
    const px = spot(st.base, effQuote(st));
    const entryCost = (size * fee) / 10_000 + EXEC.priorityFeeSol;
    this.open.set(o.pool, {
      pool: o.pool,
      tokens,
      initialTokens: tokens,
      solIn: debit,
      solOut: 0,
      entryPx: px,
      peakPx: px,
      entryTc: now,
      entrySlip: slip,
      entryDelay: now - o.decidedAt,
      exitSlips: [],
      exitDelays: [],
      fees: entryCost,
      partialDone: false,
      pendingSell: false,
      closing: false,
      sellFails: 0,
      reasons: [],
      dataGap: o.gap === true,
      size,
      tag: o.tag,
      entryReserveSol: st.quote / 1e9,
      entryReserveToken: st.base,
      entryTriggerPx: o.refPx,
      entryFillPx: lamports / tokens,
      entryCost,
      exitCost: 0,
      failCost: 0,
      lagMs: o.lagMs,
    });
    if (this.onOpen)
      try {
        this.onOpen({ account: this.name, pool: o.pool, entryTc: now, solIn: debit, size, entryReserveSol: st.quote / 1e9, entrySlippagePct: slip, entryDelayMs: now - o.decidedAt, dataGap: o.gap === true });
      } catch {
        /* alerte seulement */
      }
  }

  private fillSell(o: Order, now: number): void {
    const p = this.open.get(o.pool);
    const st = this.book.get(o.pool);
    if (!p || !st) return;
    const retry = () => {
      p.sellFails++;
      p.fees += EXEC.priorityFeeSol;
      p.failCost += EXEC.priorityFeeSol;
      p.solOut -= EXEC.priorityFeeSol; // la priority fee d'une vente ratée est payée : elle pèse sur ce trade
      this.orders.push({ ...o, gap: false, stale: undefined, waitPool: false, at: now + 3000, decidedAt: now, slipPct: p.sellFails >= 2 ? 100 : o.slipPct });
    };
    if (this.rng.chance(EXEC.failureRate)) {
      this.failed();
      return retry();
    }
    const fee = this.book.feeTier(o.pool) ?? 30;
    const qty = o.fraction >= 1 ? p.tokens : p.tokens * o.fraction;
    // 10/12 23h : prix avec la réserve virtuelle, mais le programme ne paie qu'avec la réserve RÉELLE (coffre)
    const pool = withOurBase(st.base, effQuote(st), p.tokens);
    let lamports = Math.min(ammSell(pool.base, pool.quote, qty, fee), Math.max(0, st.quote - 1));
    if (o.stale) {
      const old = withOurBase(o.stale.base, o.stale.quote, p.tokens);
      lamports = Math.min(lamports, ammSell(old.base, old.quote, qty, fee));
    }
    const slip = (1 - lamports / qty / o.refPx) * 100;
    if (slip > o.slipPct + fee / 100 && p.sellFails < 5) {
      this.failed();
      return retry();
    }
    const full = o.fraction >= 1 || qty >= p.tokens;
    const credit = lamports / 1e9 - EXEC.priorityFeeSol + (full ? EXEC.ataRentSol : 0);
    this.balance += credit;
    p.solOut += credit;
    p.tokens -= qty;
    const exitCost = (lamports / 1e9) * (fee / (10_000 - fee)) + EXEC.priorityFeeSol;
    p.fees += exitCost;
    p.exitCost += exitCost;
    p.lastExit = { reserveSol: st.quote / 1e9, reserveToken: st.base, triggerPx: o.refPx, fillPx: lamports / qty, forced: o.slipPct >= 100 };
    p.exitSlips.push(slip);
    p.exitDelays.push(now - o.decidedAt);
    p.reasons.push(o.reason);
    p.pendingSell = false;
    p.sellFails = 0;
    if (!full) {
      p.partialDone = true;
      return;
    }
    this.open.delete(o.pool);
    const pnl = p.solOut - p.solIn;
    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : 0);
    const t: ETrade = {
      account: this.name,
      pool: p.pool,
      entryTc: p.entryTc,
      exitTc: now,
      solIn: p.solIn,
      solOut: p.solOut,
      pnlSol: pnl,
      pnlPct: (pnl / p.solIn) * 100,
      reasons: p.reasons,
      entrySlippagePct: p.entrySlip,
      exitSlippagePct: avg(p.exitSlips),
      entryDelayMs: p.entryDelay,
      exitDelayMs: avg(p.exitDelays),
      feesSol: p.fees,
      dataGap: p.dataGap || o.gap === true,
      ...(p.tag ? { tag: p.tag } : {}),
      sizeSol: p.size,
      entryReserveSol: p.entryReserveSol,
      entryReserveToken: p.entryReserveToken,
      exitReserveSol: p.lastExit?.reserveSol,
      exitReserveToken: p.lastExit?.reserveToken,
      entryTriggerPx: p.entryTriggerPx,
      entryFillPx: p.entryFillPx,
      exitTriggerPx: p.lastExit?.triggerPx,
      exitFillPx: p.lastExit?.fillPx,
      entryCostSol: p.entryCost,
      exitCostSol: p.exitCost,
      failedSellSol: p.failCost,
      forcedExit: p.lastExit?.forced ?? false,
      ...(p.lagMs !== undefined ? { lagMs: p.lagMs } : {}),
    };
    this.trades.push(t);
    this.onTrade(t);
    if (this.onClose)
      try {
        this.onClose(t);
      } catch {
        /* alerte seulement */
      }
    // règles de session
    this.lossRun = pnl < 0 ? this.lossRun + 1 : 0;
    if (this.lossRun >= this.s.lossStreak) {
      this.pausedUntil = now + this.s.pauseMs;
      this.lossRun = 0;
      this.events.push(`pause ${this.s.pauseMs / 60_000} min après ${this.s.lossStreak} pertes`);
    }
    if (!this.targetHit && this.realizedPnl() >= (this.s.startSol * this.s.targetPct) / 100) {
      this.targetHit = true;
      this.events.push(`objectif +${this.s.targetPct} % atteint (${this.realizedPnl().toFixed(4)} SOL réalisés) : plus d'entrée`);
    }
  }

  /**
   * Fin de session : tout ce qui reste est vendu sur les dernières réserves connues, sauf les positions que `keep`
   * garde (11/12 : elles passent à la séance suivante, voir carryOut / carryIn).
   */
  closeAll(keep?: (p: Readonly<Pos>) => boolean): void {
    const now = this.book.now;
    for (const p of this.open.values()) if (!p.closing && !(keep?.(p) && !p.pendingSell)) {
      this.orders.splice(0, this.orders.length, ...this.orders.filter((o) => o.pool !== p.pool || o.side === 'buy'));
      p.pendingSell = false;
      this.sell(p, now, 1, 'fin de session', 100);
    }
    for (let i = this.orders.length - 1; i >= 0; i--) if (this.orders[i]?.side === 'buy') this.orders.splice(i, 1);
    for (const o of this.orders) {
      o.at = now;
      o.waitPool = false;
    }
    for (let k = 0; k < 8 && this.orders.length > 0; k++) {
      this.book.now += 3000;
      for (const o of this.orders) o.slipPct = 100;
      this.onSwap(undefined);
    }
  }

  holding(): string[] {
    return [...this.open.keys(), ...this.orders.map((o) => o.pool)];
  }
}
