/**
 * PumpSwap — règle « A momentum 60 s » FIGÉE le 24/11/2026 avant toute donnée de validation :
 *   pool à 0,30 % de frais, ≥ 50 swaps propres déjà vus, réserve de SOL entre 10 et 100 000 ;
 *   signal = plus de 5 SOL d'achats nets sur le pool dans la dernière minute ;
 *   une entrée max par pool toutes les 10 min ; sortie SL −5 % / TP +10 % / 10 min.
 * Ne JAMAIS régler ces seuils sur les données du 25/11 : elles servent à valider la règle hors échantillon.
 *
 * Le témoin « hasard » entre au même instant que chaque signal, mais sur un pool éligible tiré au hasard :
 * même nombre de trades, mêmes heures, même exécution — seule la sélection diffère.
 *
 * Exécution fictive réaliste : ordre exécuté au premier swap du pool postérieur au délai
 * (retard du flux + atterrissage de la tx), sur les réserves de ce moment, avec les frais du pool,
 * priority fee, rent d'ATA (rendue à la vente), échecs réseau aléatoires et contrôle de slippage.
 */
import { Rng } from '../shared/rng';
import { orient, type OrientationLookup } from '../1-data/pool-mints';
import type { ShadowTraders } from './pumpswap-shadow';
import type { Platform } from '../v4/platform';
import { after, ammBuy, ammSell, SLOT_MS, spot, type Swap, withOurBase } from '../2-parser/pumpswap';
import { entryGuard } from '../shared/entry-guard';

export interface PumpSwapRule {
  feeTierBps: number;
  minSwaps: number;
  minQuoteSol: number;
  maxQuoteSol: number;
  netBuySol: number;
  windowMs: number;
  cooldownMs: number;
  stopLossPct: number;
  takeProfitPct: number;
  maxHoldMs: number;
}

export const RULE_A: PumpSwapRule = {
  feeTierBps: 30,
  minSwaps: 50,
  minQuoteSol: 10,
  maxQuoteSol: 100_000,
  netBuySol: 5,
  windowMs: 60_000,
  cooldownMs: 600_000,
  stopLossPct: 5,
  takeProfitPct: 10,
  maxHoldMs: 600_000,
};

export interface PumpSwapExec {
  positionSol: number;
  maxOpen: number;
  startBalanceSol: number;
  maxSessionLossPct: number;
  priorityFeeSol: number;
  ataRentSol: number;
  feedLagMs: number;
  txLatencyMs: number;
  jitterMs: number;
  failureRate: number;
  maxEntrySlippagePct: number;
  maxExitSlippagePct: number;
}

export const ECO_EXEC: PumpSwapExec = {
  positionSol: 0.25,
  maxOpen: 4,
  startBalanceSol: 10,
  maxSessionLossPct: 20,
  priorityFeeSol: 0.00005,
  ataRentSol: 0.00203928,
  feedLagMs: 400,
  txLatencyMs: 800,
  jitterMs: 300,
  failureRate: 0.05,
  maxEntrySlippagePct: 5,
  maxExitSlippagePct: 15,
};

/** Temps « chaîne » d'un swap (ms) : slot × 400 ms. Horloge relative, suffisante pour les délais et durées. */
export const chainMs = (s: Swap): number => s.slot * SLOT_MS;

/** √k sous la moitié de sa valeur précédente : liquidité retirée (plus de la moitié de chaque réserve). Indépendant du sens du pool. Pure. */
export function liquidityRemoved(prevBase: number, prevQuote: number, base: number, quote: number): boolean {
  return Math.sqrt(base) * Math.sqrt(quote) < 0.5 * Math.sqrt(prevBase) * Math.sqrt(prevQuote);
}

interface PoolState {
  pool: string;
  swaps: number;
  fees: Map<number, number>;
  base: number;
  quote: number;
  lastTc: number;
  recentPx: number[];
  /** Prix rejetés consécutifs : s'ils se confirment entre eux, c'est un vrai krach (ou une vraie envolée). */
  outliers: number[];
  flow: { tc: number; sol: number }[];
  /** Réserve virtuelle de SOL (lamports) : le programme prix avec quote + vq (10/12 23h). 0 si inconnue. */
  vq: number;
}

/** Réserve de cotation qui fixe le prix (réserve réelle + virtuelle), en lamports. Pure. */
export function effQuote(st: { quote: number; vq?: number }): number {
  return st.quote + (st.vq ?? 0);
}

/** État des pools, nettoyé (mêmes règles que research/pumpswap_study.py). */
export class PoolBook {
  readonly pools = new Map<string, PoolState>();
  rejected = 0;
  /** Changements de niveau acceptés après confirmation (krachs / envolées réels). */
  regimeShifts = 0;
  /** Retraits de liquidité vus (√k divisé par 2 ou plus entre deux swaps), dont les rugs. */
  withdrawals = 0;
  now = 0;
  /**
   * Rejeu : réserve virtuelle d'un pool quand le swap ne la porte pas (journaux d'avant le 10/12 23h), lue dans un
   * fichier (V4_POOL_VQ). En direct, elle vient de chaque événement.
   */
  vqLookup?: (pool: string) => number | undefined;

  /** 11/12 : dernier état d'un pool (réserves, réserve virtuelle), pour une position qui passe à la séance suivante. */
  snapshot(pool: string): { base: number; quote: number; vq: number; lastTc: number; feeBps?: number } | undefined {
    const p = this.pools.get(pool);
    const fee = this.feeTier(pool);
    return p && p.base > 0 ? { base: p.base, quote: p.quote, vq: p.vq, lastTc: p.lastTc, ...(fee !== undefined ? { feeBps: fee } : {}) } : undefined;
  }

  /** 11/12 : recrée un pool repris d'une séance précédente (valorisation et vente possibles avant son prochain swap). */
  seed(pool: string, st: { base: number; quote: number; vq: number; lastTc: number; feeBps?: number }): void {
    if (this.pools.has(pool)) return;
    this.pools.set(pool, { pool, swaps: 1, fees: new Map(st.feeBps !== undefined ? [[st.feeBps, 1]] : []), base: st.base, quote: st.quote, lastTc: st.lastTc, recentPx: [], outliers: [], flow: [], vq: st.vq });
  }

  /** Applique un swap ; false s'il est écarté comme aberrant. */
  apply(s: Swap): boolean {
    if (s.poolBase <= 0 || s.poolQuote <= 0) return false;
    const tc = chainMs(s);
    if (tc > this.now) this.now = tc;
    let p = this.pools.get(s.pool);
    if (!p) {
      p = { pool: s.pool, swaps: 0, fees: new Map(), base: 0, quote: 0, lastTc: tc, recentPx: [], outliers: [], flow: [], vq: this.vqLookup?.(s.pool) ?? 0 };
      this.pools.set(s.pool, p);
    }
    const px = spot(s.poolBase, s.poolQuote);
    // 08/12 : retrait de liquidité (rug). Un swap ne fait jamais baisser k = base × quote (les frais le font monter, les
    // swaps manqués aussi) : si √k tombe sous la moitié du dernier état connu, de la liquidité a été RETIRÉE et le
    // nouveau prix est réel. Il est accepté tout de suite. Avant, il fallait 3 swaps confirmant le niveau à ±33 % : dans
    // un pool vidé, chaque swap donne un prix très différent, le niveau n'était jamais confirmé et le fictif gardait le
    // prix d'avant le rug (106 rugs manqués du 04 au 08/12 sur G4-E6, pool BHp2GD : réel −100 %, fictif −0,7 %).
    if (p.swaps > 0 && tc >= p.lastTc && p.base > 0 && p.quote > 0 && liquidityRemoved(p.base, p.quote, s.poolBase, s.poolQuote)) {
      p.recentPx = [];
      p.outliers = [];
      this.regimeShifts++;
      this.withdrawals++;
    }
    if (p.recentPx.length >= 10) {
      const med = [...p.recentPx].sort((a, b) => a - b)[5] ?? px;
      if (!(px / med >= 0.5 && px / med <= 2)) {
        // 3 swaps de suite au nouveau niveau (à ±33 % l'un de l'autre) = mouvement réel : on l'accepte.
        // Sans ça, un vrai rug figeait le pool et nos ventes se faisaient au prix d'avant le krach.
        const last = p.outliers[p.outliers.length - 1];
        p.outliers = last !== undefined && px / last >= 0.75 && px / last <= 1.33 ? [...p.outliers, px] : [px];
        if (p.outliers.length < 3) {
          this.rejected++;
          return false;
        }
        p.recentPx = [];
        this.regimeShifts++;
      }
    }
    p.outliers = [];
    p.recentPx.push(px);
    if (p.recentPx.length > 10) p.recentPx.shift();
    p.swaps++;
    p.fees.set(s.feeBps, (p.fees.get(s.feeBps) ?? 0) + 1);
    const a = after(s);
    if (tc >= p.lastTc) {
      p.base = a.base;
      p.quote = a.quote;
      if (s.vq !== undefined) p.vq = s.vq;
      p.lastTc = tc;
    }
    p.flow.push({ tc, sol: (s.isBuy ? s.quote : -s.quote) / 1e9 });
    while (p.flow.length > 0 && (p.flow[0]?.tc ?? tc) < tc - 300_000) p.flow.shift();
    return true;
  }

  feeTier(pool: string): number | undefined {
    const p = this.pools.get(pool);
    if (!p) return undefined;
    let best: number | undefined;
    let n = -1;
    for (const [f, c] of p.fees) if (c > n) [best, n] = [f, c];
    return best;
  }

  eligible(pool: string, r: PumpSwapRule): boolean {
    const p = this.pools.get(pool);
    if (!p || p.swaps < r.minSwaps || this.feeTier(pool) !== r.feeTierBps) return false;
    const sol = p.quote / 1e9;
    return sol >= r.minQuoteSol && sol <= r.maxQuoteSol;
  }

  netBuySol(pool: string, windowMs: number): number {
    const p = this.pools.get(pool);
    if (!p) return 0;
    const from = p.lastTc - windowMs;
    let s = 0;
    for (const f of p.flow) if (f.tc >= from) s += f.sol;
    return s;
  }

  get(pool: string): PoolState | undefined {
    return this.pools.get(pool);
  }

  /** Oublie les pools inactifs depuis 30 min (sauf ceux détenus). */
  prune(keep: ReadonlySet<string>): void {
    for (const [k, p] of this.pools) if (!keep.has(k) && this.now - p.lastTc > 1_800_000) this.pools.delete(k);
  }
}

export interface PumpSwapTrade {
  strategy: string;
  pool: string;
  entryTc: number;
  exitTc: number;
  solIn: number;
  solOut: number;
  pnlSol: number;
  pnlPct: number;
  reason: string;
  entrySlippagePct: number;
  delayMs: number;
  /** Trou dans le flux (> 5 s sans aucun swap) pendant l'ordre ou la détention : résultat moins fiable. */
  dataGap?: boolean;
  /** Détail d'exécution (ajouté le 26/11 pour l'audit) : prix spot et réserve SOL du pool aux exécutions. */
  entryPx?: number;
  entryQuoteSol?: number;
  /** Prix spot quand la sortie a été décidée (déclencheur TP/SL/durée), puis à l'exécution de la vente. */
  exitTriggerPx?: number;
  exitPx?: number;
  exitQuoteSol?: number;
  /** Slippage de la vente exécutée par rapport au prix du déclencheur (%, hors frais du pool). */
  exitSlippagePct?: number;
  /** Ventes ratées avant celle-ci (slippage trop fort ou tx échouée). */
  sellFails?: number;
  /** Vente forcée : exécutée en acceptant 100 % de slippage (après 2 échecs, ou en fin de session). */
  forcedExit?: boolean;
}

/** Silence global du flux au-delà duquel on considère qu'il manque des données (≈ 50 swaps/s en temps normal). */
export const DATA_GAP_MS = 5000;

/**
 * Exécution des ordres pris dans un trou du flux (audit du 26/11 : avec « stale », même les témoins au hasard
 * gagnaient pendant les trous — +1,14 %/trade pour ceux de D contre −1,29 % hors trous).
 *  - 'stale' (ancien) : exécutés sur les réserves d'AVANT le trou (prix figé, trop favorable) ;
 *  - 'next'  : attendent le premier swap du pool APRÈS le trou (réserves réelles connues) ;
 *  - 'worst' : comme 'next', mais au pire des deux prix (avant le trou / premier après) — borne prudente.
 * GAP_FILL=stale|next|worst (défaut : worst).
 */
export type GapFill = 'stale' | 'next' | 'worst';
export const gapPolicy: { mode: GapFill } = {
  mode: (['stale', 'next', 'worst'] as const).find((m) => m === process.env.GAP_FILL) ?? 'worst',
};
/** Un ordre pris dans un trou attend au plus ce délai un swap de son pool, puis s'exécute sur les dernières réserves. */
export const GAP_WAIT_MS = 60_000;

interface Position {
  pool: string;
  tokens: number;
  solIn: number;
  entryPx: number;
  entryTc: number;
  entrySlip: number;
  delayMs: number;
  exitReason?: string;
  sellFails: number;
  dataGap: boolean;
  entryQuoteSol?: number;
}

interface Order {
  side: 'buy' | 'sell';
  pool: string;
  at: number;
  refPx: number;
  decidedAt: number;
  slipPct: number;
  gap?: boolean;
  /** Réserves d'avant le trou (mode 'worst'). */
  stale?: { base: number; quote: number };
  /** Pris dans un trou : n'est exécuté qu'au premier swap de son pool (ou après GAP_WAIT_MS). */
  waitPool?: boolean;
}

export class PumpSwapTrader {
  balance: number;
  readonly open = new Map<string, Position>();
  readonly trades: PumpSwapTrade[] = [];
  private readonly orders: Order[] = [];
  private readonly lastEntry = new Map<string, number>();
  private readonly rng: Rng;
  failedTx = 0;
  costsSol = 0;
  killed = false;

  constructor(
    readonly name: string,
    private readonly book: PoolBook,
    private readonly rule: PumpSwapRule,
    private readonly exec: PumpSwapExec,
    seed: number,
    private readonly onTrade: (t: PumpSwapTrade) => void = () => {},
  ) {
    this.balance = exec.startBalanceSol;
    this.rng = new Rng(seed);
  }

  private delay(): number {
    const e = this.exec;
    return Math.max(100, e.feedLagMs + e.txLatencyMs + e.jitterMs * this.rng.normal());
  }

  equity(): number {
    let v = this.balance;
    for (const p of this.open.values()) {
      const st = this.book.get(p.pool);
      if (st) v += ammSell(st.base, st.quote, p.tokens, this.book.feeTier(p.pool) ?? 30) / 1e9;
    }
    return v;
  }

  canEnter(pool: string, now: number): boolean {
    if (entryGuard.reason()) return false; // flux incomplet / coupé / en rattrapage : aucune entrée (cf. entry-guard)
    if (this.killed || this.open.has(pool) || this.orders.some((o) => o.pool === pool)) return false;
    if (now - (this.lastEntry.get(pool) ?? -Infinity) < this.rule.cooldownMs) return false;
    const busy = this.open.size + this.orders.filter((o) => o.side === 'buy').length;
    return busy < this.exec.maxOpen && this.balance >= this.exec.positionSol + 0.01;
  }

  /** Décision d'entrée à l'instant `now` (temps chaîne) ; l'ordre s'exécutera après le délai. */
  enter(pool: string, now: number): boolean {
    const st = this.book.get(pool);
    if (!st || !this.canEnter(pool, now)) return false;
    this.lastEntry.set(pool, now);
    this.orders.push({ side: 'buy', pool, at: now + this.delay(), refPx: spot(st.base, st.quote), decidedAt: now, slipPct: this.exec.maxEntrySlippagePct });
    return true;
  }

  private exitOrder(p: Position, now: number, reason: string, slipPct: number): void {
    p.exitReason = reason;
    const st = this.book.get(p.pool);
    const ref = st ? spot(st.base, st.quote) : p.entryPx;
    this.orders.push({ side: 'sell', pool: p.pool, at: now + this.delay(), refPx: ref, decidedAt: now, slipPct });
  }

  /**
   * Trou dans le flux : plus aucun swap reçu depuis `lastSeen` (coupure du WebSocket public).
   * Une vraie transaction aurait atterri pendant le trou, ~1 s après la décision : les ordres échus sont
   * exécutés à leur heure prévue sur les dernières réserves connues (avant le trou), au lieu d'attendre le
   * premier swap après la reconnexion (jusqu'à 50 s plus tard le 25/11). Les positions concernées sont marquées.
   */
  onGap(lastSeen: number): void {
    for (const p of this.open.values()) p.dataGap = true;
    if (gapPolicy.mode !== 'stale') {
      for (const o of this.orders) {
        o.gap = true;
        if (o.waitPool) continue;
        o.waitPool = true;
        const st = this.book.get(o.pool);
        if (st && gapPolicy.mode === 'worst') o.stale = { base: st.base, quote: st.quote };
      }
      return;
    }
    const saved = this.book.now;
    for (let i = this.orders.length - 1; i >= 0; i--) {
      const o = this.orders[i];
      if (!o) continue;
      this.orders.splice(i, 1);
      o.gap = true;
      this.book.now = Math.max(lastSeen, o.at);
      if (o.side === 'buy') this.fillBuy(o, this.book.now);
      else this.fillSell(o, this.book.now);
    }
    this.book.now = saved;
  }

  /** À appeler après chaque swap accepté par le PoolBook (et périodiquement avec s = undefined). */
  onSwap(s: Swap | undefined): void {
    const now = this.book.now;
    // 1. ordres en attente : exécutés au premier swap du pool postérieur au délai,
    //    ou sur les dernières réserves connues si le pool reste silencieux 2 s de plus.
    for (let i = this.orders.length - 1; i >= 0; i--) {
      const o = this.orders[i];
      if (!o) continue;
      const hit = s !== undefined && s.pool === o.pool && chainMs(s) >= o.at;
      if (!hit && now < o.at + (o.waitPool ? GAP_WAIT_MS : 2000)) continue;
      this.orders.splice(i, 1);
      if (o.side === 'buy') this.fillBuy(o, now);
      else this.fillSell(o, now);
    }
    // 2. sorties
    for (const p of this.open.values()) {
      if (p.exitReason !== undefined) continue;
      const st = this.book.get(p.pool);
      if (!st) continue;
      const r = (spot(st.base, st.quote) / p.entryPx - 1) * 100;
      if (r <= -this.rule.stopLossPct) this.exitOrder(p, now, `SL ${r.toFixed(1)} %`, this.exec.maxExitSlippagePct);
      else if (r >= this.rule.takeProfitPct) this.exitOrder(p, now, `TP +${r.toFixed(1)} %`, this.exec.maxExitSlippagePct);
      else if (now - p.entryTc >= this.rule.maxHoldMs) this.exitOrder(p, now, 'durée max', this.exec.maxExitSlippagePct);
    }
  }

  private txFailed(): boolean {
    this.balance -= this.exec.priorityFeeSol;
    this.costsSol += this.exec.priorityFeeSol;
    this.failedTx++;
    return true;
  }

  private fillBuy(o: Order, now: number): void {
    const st = this.book.get(o.pool);
    if (!st) return;
    if (this.rng.chance(this.exec.failureRate)) {
      this.txFailed();
      return;
    }
    const fee = this.book.feeTier(o.pool) ?? 30;
    const lamports = this.exec.positionSol * 1e9;
    let tokens = ammBuy(st.base, st.quote, lamports, fee);
    if (o.stale) {
      const t2 = ammBuy(o.stale.base, o.stale.quote, lamports, fee);
      if (t2 > 0) tokens = Math.min(tokens, t2);
    }
    if (!(tokens > 0)) return;
    const avgPx = lamports / tokens;
    const slip = (avgPx / o.refPx - 1) * 100;
    if (slip > o.slipPct + fee / 100) {
      this.txFailed();
      return;
    }
    const debit = this.exec.positionSol + this.exec.priorityFeeSol + this.exec.ataRentSol;
    this.balance -= debit;
    this.costsSol += this.exec.priorityFeeSol;
    this.open.set(o.pool, {
      pool: o.pool,
      tokens,
      solIn: debit,
      entryPx: spot(st.base, st.quote),
      entryTc: now,
      entrySlip: slip,
      delayMs: now - o.decidedAt,
      sellFails: 0,
      dataGap: o.gap === true,
      entryQuoteSol: st.quote / 1e9,
    });
  }

  private fillSell(o: Order, now: number): void {
    const p = this.open.get(o.pool);
    const st = this.book.get(o.pool);
    if (!p || !st) return;
    const retry = () => {
      p.sellFails++;
      this.orders.push({ ...o, gap: false, stale: undefined, waitPool: false, at: now + 3000, decidedAt: now, slipPct: p.sellFails >= 2 ? 100 : o.slipPct });
    };
    if (this.rng.chance(this.exec.failureRate)) {
      this.txFailed();
      return retry();
    }
    const fee = this.book.feeTier(o.pool) ?? 30;
    const pool = withOurBase(st.base, st.quote, p.tokens);
    let lamports = ammSell(pool.base, pool.quote, p.tokens, fee);
    if (o.stale) {
      const old = withOurBase(o.stale.base, o.stale.quote, p.tokens);
      lamports = Math.min(lamports, ammSell(old.base, old.quote, p.tokens, fee));
    }
    const slip = (1 - lamports / p.tokens / o.refPx) * 100;
    if (slip > o.slipPct + fee / 100 && p.sellFails < 5) {
      this.txFailed();
      return retry();
    }
    const credit = lamports / 1e9 - this.exec.priorityFeeSol + this.exec.ataRentSol;
    this.balance += credit;
    this.costsSol += this.exec.priorityFeeSol;
    this.open.delete(o.pool);
    const t: PumpSwapTrade = {
      strategy: this.name,
      pool: p.pool,
      entryTc: p.entryTc,
      exitTc: now,
      solIn: p.solIn,
      solOut: credit,
      pnlSol: credit - p.solIn,
      pnlPct: ((credit - p.solIn) / p.solIn) * 100,
      reason: p.exitReason ?? '?',
      entrySlippagePct: p.entrySlip,
      delayMs: p.delayMs,
      ...(p.dataGap || o.gap ? { dataGap: true } : {}),
      entryPx: p.entryPx,
      entryQuoteSol: p.entryQuoteSol,
      exitTriggerPx: o.refPx,
      exitPx: spot(st.base, st.quote),
      exitQuoteSol: st.quote / 1e9,
      exitSlippagePct: slip,
      sellFails: p.sellFails,
      forcedExit: o.slipPct >= 100,
    };
    this.trades.push(t);
    this.onTrade(t);
    const lossPct = ((this.exec.startBalanceSol - this.equity()) / this.exec.startBalanceSol) * 100;
    if (lossPct >= this.exec.maxSessionLossPct) this.killed = true;
  }

  /** Fin de session : tout ce qui reste est vendu sur les dernières réserves connues. */
  closeAll(): void {
    const now = this.book.now;
    for (const p of this.open.values()) if (p.exitReason === undefined) this.exitOrder(p, now, 'fin de session', 100);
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

  holding(): Set<string> {
    return new Set([...this.open.keys(), ...this.orders.map((o) => o.pool)]);
  }

  summary(): { trades: number; pnlSol: number; meanPct: number; winRatePct: number; failedTx: number; balance: number } {
    const n = this.trades.length;
    const pnl = this.trades.reduce((a, t) => a + t.pnlSol, 0);
    return {
      trades: n,
      pnlSol: +pnl.toFixed(4),
      meanPct: n ? +(this.trades.reduce((a, t) => a + t.pnlPct, 0) / n).toFixed(2) : 0,
      winRatePct: n ? Math.round((this.trades.filter((t) => t.pnlSol > 0).length / n) * 100) : 0,
      failedTx: this.failedTx,
      balance: +this.balance.toFixed(4),
    };
  }
}

/**
 * Orchestration : un PoolBook partagé, la règle A et son témoin aléatoire.
 * Le témoin entre au même instant que chaque signal, sur un pool éligible choisi au hasard.
 */
export class PumpSwapEngine {
  readonly book = new PoolBook();
  readonly momentum: PumpSwapTrader;
  readonly random: PumpSwapTrader;
  signals = 0;
  /** Trous du flux détectés (> 5 s sans swap). */
  gaps = 0;
  /** Swaps ignorés : sens du pool pas encore connu / pool non coté en SOL ; swaps remis dans le bon sens. */
  unresolved = 0;
  notSol = 0;
  flipped = 0;
  /** Règle C et témoins supplémentaires en direct (pré-enregistrés le 25/11, 18h) ; n'influent pas sur A. */
  shadow?: ShadowTraders;
  /** Plateforme v4 (stratégies du plan du 27/11 + portefeuille commun), sur le même flux. */
  platform?: Platform;
  /** false : la règle A et son témoin du hasard n'ouvrent plus de position (archivés le 29/11). */
  legacyA = true;
  private readonly rng: Rng;
  private lastPrune = 0;

  constructor(
    readonly rule: PumpSwapRule = RULE_A,
    exec: PumpSwapExec = ECO_EXEC,
    seed = 7,
    onTrade: (t: PumpSwapTrade) => void = () => {},
    /**
     * Sens de chaque pool (quel côté est le SOL). Sans lui (anciens scripts), tous les pools sont supposés
     * cotés en SOL — FAUX pour les pools « WSOL en base » (bug découvert le 25/11 à 09h).
     */
    private readonly mints?: OrientationLookup,
  ) {
    this.momentum = new PumpSwapTrader('pumpswap-A', this.book, rule, exec, seed, onTrade);
    this.random = new PumpSwapTrader('pumpswap-hasard', this.book, rule, exec, seed + 1, onTrade);
    this.rng = new Rng(seed + 2);
  }

  handle(raw: Swap): void {
    let s = raw;
    if (this.mints) {
      const o = this.mints.get(raw.pool);
      if (o === undefined) {
        this.unresolved++;
        return;
      }
      const n = orient(raw, o);
      if (!n) {
        this.notSol++;
        return;
      }
      if (o === 'base-sol') this.flipped++;
      s = n;
    }
    const prev = this.book.now;
    if (prev > 0 && chainMs(s) - prev > DATA_GAP_MS) {
      this.gaps++;
      this.momentum.onGap(prev);
      this.random.onGap(prev);
      this.shadow?.onGap(prev);
      this.platform?.onGap(prev, chainMs(s));
    }
    if (!this.book.apply(s)) return;
    const now = this.book.now;
    const aSignal = this.book.eligible(s.pool, this.rule) && this.book.netBuySol(s.pool, this.rule.windowMs) > this.rule.netBuySol;
    if (aSignal && this.legacyA && this.momentum.canEnter(s.pool, now)) {
      this.signals++;
      this.momentum.enter(s.pool, now);
      const pools = [...this.book.pools.keys()].filter((k) => this.book.eligible(k, this.rule) && this.random.canEnter(k, now));
      if (pools.length > 0) this.random.enter(this.rng.pick(pools), now);
    }
    this.momentum.onSwap(s);
    this.random.onSwap(s);
    this.shadow?.onSwap(s, now, aSignal);
    this.platform?.onSwap(s, now);
    if (now - this.lastPrune > 60_000) {
      this.lastPrune = now;
      this.book.prune(new Set([...this.momentum.holding(), ...this.random.holding(), ...(this.shadow?.holding() ?? []), ...(this.platform?.holding() ?? [])]));
      this.shadow?.forget((k) => this.book.pools.has(k));
      this.platform?.forget((k) => this.book.pools.has(k));
    }
  }

  finish(carry = false): void {
    this.momentum.closeAll();
    this.random.closeAll();
    this.shadow?.finish();
    this.platform?.finish(carry);
  }
}
