/**
 * GARDE — orchestrateur (ARGENT FICTIF). Voir config.ts pour le principe et les interrupteurs.
 *
 * Chaque compte GARDE reçoit les MÊMES signaux que le PORTEFEUILLE (mêmes stratégies, même ordre de priorité,
 * mêmes règles horaires et jour de New York appliquées par la plateforme, même facteur de mise du dimanche) et y
 * applique ses modules. Ses trades vont dans garde-trades-JOUR.jsonl (jamais dans trades-JOUR.jsonl : les bilans
 * existants, le calendrier horaire et les verdicts ne les voient pas). Journal des décisions : garde-JOUR.jsonl.
 * Les comptes de recherche, leurs témoins, les jumeaux @horaire et le PORTEFEUILLE ne sont pas touchés.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ammSell, type Swap, withOurBase } from '../../2-parser/pumpswap';
import type { PoolBook } from '../../3-strategy/pumpswap-momentum';
import type { ExitParams, SessionParams } from '../../bot-e/params';
import { type ETrade, type Pos, EXEC, SessionAccount } from '../../bot-e/trader';
import type { Market } from '../market';
import { GARDE, type GardeParams, type GardeVariant, type ModuleSet, MODULES, SL_DISCLAIMER } from './config';
import { maxSizeByImpact, sizeFor } from './capital';
import { balanceOk, Reliability } from './fiabilite';
import { GardeMemory, type ProbeInfo } from './memory';
import { CircuitBreaker, type GuardState, LossGuard, newGuardState, volatilityStopPct } from './protection';
import { type Diagnosis, diagnose, netBreakdown, riskStats } from './rendement';
import { organicScore, qualityScore, rugLevel, rugScore, walletScore } from './scores';
import { exitDecision } from './sorties';

export interface GardeOptions {
  variants: GardeVariant[];
  /** Ordre de priorité des stratégies (celui du PORTEFEUILLE). */
  members: Array<[string, number]>;
  seed?: number;
  params?: GardeParams;
  label?: string;
  day?: string;
  stateFile?: string;
  memoryFile?: string;
  onTrade?: (t: ETrade) => void;
  journal?: (row: Record<string, unknown>) => void;
  sessionsFile?: string;
  /** Demande de sonde on-chain d'un pool candidat (en direct seulement). */
  onProbeRequest?: (pool: string) => void;
}

interface PosCtx {
  tag: string;
  key: string;
  slPct: number;
  breakevenPct: number;
  earlySoldAtEntry: number;
  anomalies: string[];
  scores: Record<string, number>;
  protect: 'aucune' | 'sortie' | 'serrer';
  peakPct: number;
}

interface PostExit {
  trade: ETrade;
  ctx: PosCtx;
  exitPx: number;
  maxPx: number;
}

export interface GardeAccount {
  v: GardeVariant;
  acct: SessionAccount;
  guard: LossGuard;
  breaker: CircuitBreaker;
  ctx: Map<string, PosCtx>;
  vetos: Record<string, Set<string>>;
  signals: Set<string>;
  events: string[];
  diags: Diagnosis[];
  post: PostExit[];
  /** Réalisé du jour avant cette séance (SOL). */
  priorRealized: number;
}

interface Scores {
  wallet: number;
  suspectShare: number;
  organic: number;
  wash: boolean;
  rug: number;
  rugParts: Record<string, number>;
  quality: ReturnType<typeof qualityScore>;
  vol: number;
}

const ratio = (a: number, b: number) => (b > 0 ? a / b : 0);

export class Garde {
  readonly mem: GardeMemory;
  readonly rel: Reliability;
  readonly accounts: GardeAccount[];
  readonly p: GardeParams;
  private cache = new Map<string, Scores>();
  private rugCache = new Map<string, number>();
  private cacheNow = -1;
  private lastTick = 0;
  private readonly journal: (row: Record<string, unknown>) => void;
  private readonly states: Record<string, GuardState>;

  constructor(
    readonly book: PoolBook,
    readonly market: Market,
    readonly o: GardeOptions,
  ) {
    this.p = o.params ?? GARDE;
    this.mem = new GardeMemory(book, market, this.p);
    this.rel = new Reliability(this.p);
    this.journal = o.journal ?? (() => {});
    if (o.memoryFile && existsSync(o.memoryFile))
      try {
        this.mem.load(JSON.parse(readFileSync(o.memoryFile, 'utf8')));
      } catch {
        /* mémoire illisible : on repart de zéro (n'affecte que la qualité des scores) */
      }
    this.states = o.stateFile && existsSync(o.stateFile) ? (JSON.parse(readFileSync(o.stateFile, 'utf8')) as Record<string, GuardState>) : {};
    const L = this.p.losses;
    const cap = this.p.capitalSol;
    this.accounts = o.variants.map((v, i) => {
      const st = this.states[v.name] ?? newGuardState();
      this.states[v.name] = st;
      const session: SessionParams = {
        startSol: cap,
        targetPct: Number.POSITIVE_INFINITY,
        stopPct: L.sessionLossPct,
        maxOpen: 4,
        riskPerTradePct: 100,
        maxPositionPct: this.p.capital.basePct,
        lossStreak: L.lossStreak,
        pauseMs: L.pauseMs,
        poolCooldownMs: 10 * 60_000,
        maxEntrySlippagePct: 5,
        maxExitSlippagePct: 15,
      };
      const exit: ExitParams = { name: 'GARDE (sorties dynamiques)', stopLossPct: 5, partialPct: 0, partialFraction: 0, takeProfitPct: 10, trailArmPct: 0, trailPct: 0, maxHoldMs: 10 * 60_000 };
      const ga: GardeAccount = {
        v,
        acct: new SessionAccount(v.name, book, exit, session, (o.seed ?? 4000) + 20_000 + 10 * i, (t) => this.onClose(ga, t)),
        guard: new LossGuard(cap, st, this.p),
        breaker: new CircuitBreaker(cap, st, this.p),
        ctx: new Map(),
        vetos: {},
        signals: new Set(),
        events: [],
        diags: [],
        post: [],
        priorRealized: st.realized,
      };
      // même budget que le PORTEFEUILLE : la séance s'arrête au premier des deux plafonds (séance, jour)
      const dayLeft = (cap * L.dayLossPct) / 100 + st.realized;
      ga.acct.stopSol = Math.min((cap * L.sessionLossPct) / 100, Math.max(0, dayLeft));
      if (dayLeft <= 0) ga.acct.blocked = true;
      ga.acct.exitPolicy = (pos, now, px) => this.exitFor(ga, pos, now, px);
      return ga;
    });
    this.journal({ type: 'séance', label: o.label, day: o.day, comptes: this.accounts.map((a) => ({ nom: a.v.name, modules: MODULES.filter((m) => a.v.modules[m]) })), rappel: SL_DISCLAIMER });
  }

  get all(): SessionAccount[] {
    return this.accounts.map((a) => a.acct);
  }

  /** Pour CHAQUE swap, après market.add : mémoire et fiabilité. */
  observe(s: Swap, now: number): void {
    if (now !== this.cacheNow) {
      this.cache.clear();
      this.cacheNow = now;
    }
    this.mem.onSwap(s, now);
    this.rel.observe(s, now, this.market);
  }

  reportError(now: number): void {
    this.rel.reportError(now);
  }

  ingestProbe(pool: string, info: ProbeInfo): void {
    this.mem.ingestProbe(pool, info);
  }

  private baseSize(): number {
    return (this.p.capitalSol * this.p.capital.basePct) / 100;
  }

  scores(pool: string, now: number): Scores {
    const c = this.cache.get(pool);
    if (c) return c;
    const w = walletScore(this.mem, this.market, pool, now);
    const o = organicScore(this.market, pool, now);
    const r = rugScore(this.mem, this.market, pool, now, w.suspectShare, this.p);
    const q = qualityScore(this.mem, this.market, pool, now, this.baseSize(), { rug: r.score, wallet: w.score, organic: o.score }, this.p);
    const s: Scores = { wallet: w.score, suspectShare: w.suspectShare, organic: o.score, wash: o.wash, rug: r.score, rugParts: r.parts, quality: q, vol: this.mem.volPct(pool, now) };
    this.cache.set(pool, s);
    return s;
  }

  /** Score de rug d'une position ouverte, recalculé au plus une fois par seconde et par pool. */
  private rugNow(pool: string, now: number): number {
    const k = `${pool}:${Math.floor(now / 1000)}`;
    const v = this.rugCache.get(k);
    if (v !== undefined) return v;
    if (this.rugCache.size > 5000) this.rugCache.clear();
    const r = rugScore(this.mem, this.market, pool, now, walletScore(this.mem, this.market, pool, now).suspectShare, this.p).score;
    this.rugCache.set(k, r);
    return r;
  }

  private similarityKey(pool: string, now: number): string {
    const c = this.mem.pools.get(pool)?.creator;
    if (c) return `créateur:${c}`;
    const q = (this.book.get(pool)?.quote ?? 0) / 1e9;
    const age = this.market.ageMs(pool, now) / 60_000;
    return `profil:liq${q < 50 ? '<50' : q < 150 ? '50-150' : q < 500 ? '150-500' : '>500'}|âge${age < 30 ? '<30m' : age < 120 ? '30m-2h' : '>2h'}`;
  }

  /** Tokens corrélés : même créateur (sonde) ou ≥ 3 premiers acheteurs en commun. */
  private correlated(a: string, b: string): boolean {
    const pa = this.mem.pools.get(a);
    const pb = this.mem.pools.get(b);
    if (!pa || !pb) return false;
    if (pa.creator && pa.creator === pb.creator) return true;
    let n = 0;
    for (const w of pa.firstBuyers.keys()) if (pb.firstBuyers.has(w) && ++n >= 3) return true;
    return false;
  }

  private exposure(a: SessionAccount, pool?: string): number {
    let e = 0;
    for (const p of a.open.values()) if (!pool || this.correlated(pool, p.pool)) e += p.size;
    for (const o of a.orders) if (o.side === 'buy' && (!pool || this.correlated(pool, o.pool))) e += o.size ?? a.size;
    return e;
  }

  private dangerous(now: number): boolean {
    return this.mem.collapses.filter((c) => c.tc >= now - this.p.breaker.rugWindowMs).length >= 2;
  }

  /**
   * Décision d'un compte GARDE pour un signal. `level` : 'stratégie' = le signal peut passer à la stratégie suivante
   * (comme un refus horaire du PORTEFEUILLE) ; 'pool' = le pool est refusé pour ce swap.
   */
  decide(ga: GardeAccount, pool: string, tag: string, now: number, dayFactor: number): { ok: true; size: number; ctx: PosCtx; factors: Record<string, number> } | { ok: false; level: 'stratégie' | 'pool'; why: string } {
    const m: ModuleSet = ga.v.modules;
    const a = ga.acct;
    const P = this.p;
    if (a.open.has(pool) || a.orders.some((o) => o.pool === pool)) return { ok: false, level: 'pool', why: 'déjà en position sur ce pool (jamais de renfort ni de moyenne à la baisse)' };
    if (m.M8 && this.rel.current) return { ok: false, level: 'pool', why: `fiabilité : ${this.rel.current}` };
    if (m.M8 && !balanceOk(a)) return { ok: false, level: 'pool', why: 'fiabilité : soldes incohérents' };
    const key = this.similarityKey(pool, now);
    if (m.M5) {
      if (ga.breaker.tripped) return { ok: false, level: 'pool', why: 'disjoncteur déclenché : entrées bloquées' };
      const v = ga.guard.entryVeto(tag, key, now);
      if (v) return { ok: false, level: v.startsWith('stratégie') ? 'stratégie' : 'pool', why: v };
    }
    if (!this.mem.probes.has(pool)) this.o.onProbeRequest?.(pool);
    const s = this.scores(pool, now);
    if (m.M1 && s.rug >= P.rug.block) return { ok: false, level: 'pool', why: `rug ${rugLevel(s.rug, P)} (score ≥ ${P.rug.block})` };
    if (m.M2 && s.wallet < P.quality.minWallet) return { ok: false, level: 'pool', why: `acheteurs douteux (score wallets < ${P.quality.minWallet})` };
    if (m.M3 && (s.organic < P.quality.minOrganic || s.wash)) return { ok: false, level: 'pool', why: s.wash ? 'wash trading probable' : `volume peu organique (score < ${P.quality.minOrganic})` };
    if (m.M7 && s.quality.block) return { ok: false, level: 'pool', why: s.quality.block };
    const slPct = m.M5 ? volatilityStopPct(s.vol, P) : 5;
    const sizing = sizeFor(
      {
        capital: P.capitalSol,
        balance: a.balance,
        exposure: this.exposure(a),
        correlatedExposure: this.exposure(a, pool),
        quality: s.quality.score,
        rug: s.rug,
        wallet: s.wallet,
        organic: s.organic,
        volPct: s.vol,
        roundTripLossPct: s.quality.roundTripLossPct,
        maxSizeByImpact: maxSizeByImpact((x) => this.market.resaleImpactPct(pool, x), P.quality.maxExitImpactPct, (P.capitalSol * P.capital.maxPositionPct) / 100),
        slPct,
        lossRun: ga.guard.st.lossRun,
        dangerous: this.dangerous(now),
        recentPnls: ga.guard.st.tagHist[tag] ?? [],
        dayFactor,
      },
      m,
      P,
    );
    if (sizing.refused) return { ok: false, level: 'pool', why: sizing.refused };
    if (!a.canEnter(pool, now, sizing.size)) return { ok: false, level: 'pool', why: a.blocked || a.stopHit ? 'limite de perte du compte atteinte' : 'compte plein, en pause ou pool en attente' };
    const pm = this.mem.pools.get(pool);
    const prio = (2 * EXEC.priorityFeeSol) / sizing.size;
    return {
      ok: true,
      size: sizing.size,
      factors: sizing.factors,
      ctx: {
        tag,
        key,
        slPct,
        breakevenPct: (Number.isFinite(s.quality.roundTripLossPct) ? s.quality.roundTripLossPct : 1) + prio * 100 + 0.2,
        earlySoldAtEntry: ratio(pm?.earlySold ?? 0, pm?.earlyBought ?? 0),
        anomalies: s.quality.anomalies,
        scores: { rug: s.rug, wallets: s.wallet, organique: s.organic, qualite: s.quality.score, volatilite: s.vol },
        protect: 'aucune',
        peakPct: 0,
      },
    };
  }

  /**
   * Signaux qui ont passé les filtres de leur stratégie sur ce swap. `ruleVeto` = règles horaires / jour de New York
   * de la plateforme (exactement celles du PORTEFEUILLE).
   */
  onSignals(pool: string, now: number, passed: Set<string>, dayFactor: number, ruleVeto: (a: SessionAccount, id: string, size: number) => string | null): void {
    for (const ga of this.accounts)
      for (const [id] of this.o.members) {
        if (!passed.has(id)) continue;
        ga.signals.add(pool);
        const hv = ruleVeto(ga.acct, id, this.baseSize() * dayFactor);
        if (hv) {
          (ga.vetos[hv] ??= new Set()).add(pool);
          continue;
        }
        const d = this.decide(ga, pool, id, now, dayFactor);
        if (!d.ok) {
          (ga.vetos[d.why] ??= new Set()).add(pool);
          if (d.level === 'stratégie') continue;
          break;
        }
        ga.acct.enter(pool, now, { size: d.size, tag: id });
        ga.ctx.set(pool, d.ctx);
        this.journal({ type: 'entrée', compte: ga.v.name, pool, strategie: id, tc: now, mise: Number(d.size.toFixed(4)), stopPct: Number(d.ctx.slPct.toFixed(2)), facteurs: d.factors, scores: d.ctx.scores, anomalies: d.ctx.anomalies, profil: d.ctx.key });
        break;
      }
  }

  private exitFor(ga: GardeAccount, pos: Readonly<Pos>, now: number, px: number): { fraction: number; reason: string; slipPct?: number } | null {
    const c = ga.ctx.get(pos.pool);
    const pm = this.mem.pools.get(pos.pool);
    const st = this.book.get(pos.pool);
    const peakPct = (pos.peakPx / pos.entryPx - 1) * 100;
    if (c) c.peakPct = Math.max(c.peakPct, peakPct);
    const m = ga.v.modules;
    const sells = this.market.window(pos.pool, now, 30_000).filter((t) => !t.isBuy);
    return exitDecision(
      {
        now,
        px,
        entryPx: pos.entryPx,
        peakPx: pos.peakPx,
        entryTc: pos.entryTc,
        partialDone: pos.partialDone,
        slPct: c?.slPct ?? 5,
        breakevenPct: c?.breakevenPct ?? 1,
        volPct: m.M6 ? this.mem.volPct(pos.pool, now) : Number.NaN,
        exitImpactPct: m.M6 ? this.market.resaleImpactPct(pos.pool, pos.size) : Number.NaN,
        rug: m.M1 ? this.rugNow(pos.pool, now) : 0,
        protect: c?.protect ?? 'aucune',
        flow15: this.market.stats(pos.pool, now, 15_000),
        flow60: this.market.stats(pos.pool, now, 60_000),
        earlySoldNow: ratio(pm?.earlySold ?? 0, pm?.earlyBought ?? 0),
        earlySoldAtEntry: c?.earlySoldAtEntry ?? 0,
        sellers30: new Set(sells.map((t) => t.user)).size,
        sellSol30: sells.reduce((a, t) => a + t.sol, 0),
        reserveSol: (st?.quote ?? 0) / 1e9,
      },
      m,
      this.p,
    );
  }

  private onClose(ga: GardeAccount, t: ETrade): void {
    const c = ga.ctx.get(t.pool) ?? { tag: t.tag ?? '?', key: '?', slPct: 5, breakevenPct: 1, earlySoldAtEntry: 0, anomalies: [], scores: {}, protect: 'aucune' as const, peakPct: 0 };
    ga.ctx.delete(t.pool);
    const events = ga.guard.onTrade(t.pnlSol, c.tag, c.key, t.exitTc);
    for (const e of events) {
      ga.events.push(e);
      this.journal({ type: 'protection', compte: ga.v.name, tc: t.exitTc, evenement: e });
    }
    this.o.onTrade?.(t);
    const st = this.book.get(t.pool);
    const px = st ? st.quote / st.base : 0;
    ga.post.push({ trade: t, ctx: c, exitPx: px, maxPx: px });
  }

  private settlePost(ga: GardeAccount, now: number, force = false): void {
    for (let i = ga.post.length - 1; i >= 0; i--) {
      const x = ga.post[i];
      if (!x) continue;
      const st = this.book.get(x.trade.pool);
      if (st) x.maxPx = Math.max(x.maxPx, st.quote / st.base);
      if (!force && now - x.trade.exitTc < this.p.postExitMs) continue;
      ga.post.splice(i, 1);
      const postMaxPct = x.exitPx > 0 ? (x.maxPx / x.exitPx - 1) * 100 : undefined;
      const d = diagnose(x.trade, { peakPct: x.ctx.peakPct, postMaxPct, anomaliesAtEntry: x.ctx.anomalies.length });
      ga.diags.push(d);
      this.journal({ type: 'sortie', compte: ga.v.name, pool: x.trade.pool, strategie: x.ctx.tag, pnlSol: Number(x.trade.pnlSol.toFixed(5)), pnlPct: Number(x.trade.pnlPct.toFixed(2)), raisons: x.trade.reasons, plusHautPct: Number(x.ctx.peakPct.toFixed(2)), apresSortieMaxPct: postMaxPct === undefined ? null : Number(postMaxPct.toFixed(2)), diagnostic: d, suiviComplet: !force || now - x.trade.exitTc >= this.p.postExitMs });
    }
  }

  /** Après le traitement d'un swap par les comptes (et une fois par seconde) : disjoncteur, suivi après sortie. */
  afterSwap(s: Swap | undefined, now: number): void {
    for (const a of this.all) a.onSwap(s);
    if (now - this.lastTick < 1000) return;
    this.lastTick = now;
    for (const a of this.all) if (a.holding().length) a.onSwap(undefined);
    const feedOk = this.market.quality(now, { gapCooldownMs: 15_000, maxLagMs: this.p.reliability.maxLagMs }) === null;
    const collapses = this.mem.collapses.filter((c) => c.tc >= now - this.p.breaker.rugWindowMs).length;
    for (const ga of this.accounts) {
      this.settlePost(ga, now);
      if (!ga.v.modules.M5) continue;
      // repli mesuré sur le réalisé du jour + les pertes latentes seulement : un pic latent passager (prix qui flambe une seconde) ne crée pas un faux « plus haut »
      const realized = ga.priorRealized + ga.acct.realizedPnl();
      const input = { now, equity: realized + Math.min(0, ga.acct.equityPnl() - ga.acct.realizedPnl()), feedOk, collapses };
      const why = ga.breaker.check(input);
      if (why) this.trip(ga, why, now);
      const back = ga.breaker.resume(input, ga.acct.open.size);
      if (back) {
        ga.events.push(back);
        this.journal({ type: 'disjoncteur', etape: 5, compte: ga.v.name, tc: now, motif: back });
      }
    }
  }

  /** Étapes 1 à 4 du disjoncteur. */
  private trip(ga: GardeAccount, why: string, now: number): void {
    ga.events.push(`disjoncteur : ${why}`);
    this.journal({ type: 'disjoncteur', etape: 1, compte: ga.v.name, tc: now, motif: why, action: 'nouvelles entrées bloquées', rappel: SL_DISCLAIMER });
    for (let i = ga.acct.orders.length - 1; i >= 0; i--) if (ga.acct.orders[i]?.side === 'buy') ga.acct.orders.splice(i, 1);
    const rows = [...ga.acct.open.values()].map((p) => {
      const st = this.book.get(p.pool);
      const fee = this.book.feeTier(p.pool) ?? 30;
      const sellable = st ? ammSell(withOurBase(st.base, st.quote, p.tokens).base, withOurBase(st.base, st.quote, p.tokens).quote, p.tokens, fee) / 1e9 : 0;
      const impact = this.market.resaleImpactPct(p.pool, p.size);
      const rug = this.rugNow(p.pool, now);
      const pnl = sellable + p.solOut - p.solIn;
      return { pool: p.pool, mise: p.size, revendable: sellable, pnl, impact, rug, risque: rug + (Number.isFinite(impact) ? impact * 10 : 50) + (pnl < 0 ? 20 : 0) };
    });
    this.journal({ type: 'disjoncteur', etape: 2, compte: ga.v.name, tc: now, positions: rows.map((r) => r.pool) });
    this.journal({ type: 'disjoncteur', etape: 3, compte: ga.v.name, tc: now, liquiditeSortie: rows.map((r) => ({ pool: r.pool, revendableSol: Number(r.revendable.toFixed(4)), impactPct: Number.isFinite(r.impact) ? Number(r.impact.toFixed(2)) : null, rug: r.rug })) });
    const actions: Array<{ pool: string; action: string }> = [];
    for (const r of rows.sort((a, b) => b.risque - a.risque)) {
      const c = ga.ctx.get(r.pool);
      const exit = r.rug >= this.p.rug.block || !Number.isFinite(r.impact) || r.impact > 2 * this.p.quality.maxExitImpactPct || r.pnl < 0;
      if (c) c.protect = exit ? 'sortie' : 'serrer';
      actions.push({ pool: r.pool, action: exit ? 'sortie prioritaire' : 'stop au seuil de rentabilité' });
    }
    this.journal({ type: 'disjoncteur', etape: 4, compte: ga.v.name, tc: now, actions });
    ga.acct.onSwap(undefined);
  }

  onGap(prev: number, lagMs: number): void {
    for (const a of this.all) {
      a.lagMs = lagMs;
      a.onGap(prev);
    }
  }

  setLag(lagMs: number): void {
    for (const a of this.all) a.lagMs = lagMs;
  }

  holding(): string[] {
    return [...this.all.flatMap((a) => a.holding()), ...this.accounts.flatMap((g) => g.post.map((x) => x.trade.pool))];
  }

  forget(keep: (pool: string) => boolean): void {
    this.mem.forget(keep);
  }

  finish(): void {
    for (const a of this.all) a.closeAll();
    const now = this.book.now;
    for (const ga of this.accounts) {
      this.settlePost(ga, now, true);
      const row = {
        label: this.o.label,
        day: this.o.day,
        compte: ga.v.name,
        modules: MODULES.filter((m) => ga.v.modules[m]),
        signaux: ga.signals.size,
        refus: Object.fromEntries(Object.entries(ga.vetos).map(([k, v]) => [k, v.size])),
        achatsRates: ga.acct.failedTx,
        pnlCompteSol: ga.acct.realizedPnl(),
        risque: riskStats(ga.acct.trades),
        net: netBreakdown(ga.acct.trades),
        diagnostics: ga.diags,
        evenements: ga.events,
      };
      if (this.o.sessionsFile) writeFileSync(this.o.sessionsFile, `${JSON.stringify(row)}\n`, { flag: 'a' });
      // le réalisé « jour » de l'état inclut les achats ratés (priority fee sans position) : budget journalier exact
      ga.guard.st.realized = ga.priorRealized + ga.acct.realizedPnl();
    }
    if (this.o.stateFile) writeFileSync(this.o.stateFile, JSON.stringify(this.states));
    if (this.o.memoryFile) writeFileSync(this.o.memoryFile, JSON.stringify(this.mem.toJSON(now)));
  }
}
