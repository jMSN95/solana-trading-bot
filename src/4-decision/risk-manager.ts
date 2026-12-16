/**
 * RiskManager — veto absolu, entièrement déterministe (aucun appel réseau ni LLM).
 *
 * Entrée refusée si : coupe-circuit actif, ordre déjà en vol, mint déjà tradé, créateur en
 * liste noire ou ayant déjà vendu, courbe terminée, trop de positions, réserve insuffisante,
 * trop d'entrées dans la dernière minute, budget de perte dépassé (perte réalisée + pire cas des
 * positions ouvertes + pire cas de la nouvelle > perte max de session).
 * Sorties : migration, vente du créateur, stop-loss, take-profit, trailing stop, durée max.
 */
import type { RiskConfig } from '../../config/risk';

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
import type { SimulatedPosition, TokenView } from '../types';

export type Verdict = { ok: true; sizeSol: number; maxSlippagePct: number } | { ok: false; reason: string };

export interface EntryRequest {
  token: TokenView;
  balanceSol: number;
  openPositions: number;
  alreadyTraded: boolean;
  inFlight: boolean;
  now: number;
  /** Retard du flux mesuré (ms), null si inconnu (simulation). */
  feedLagMs?: number | null;
  /** Flux coupé, en rattrapage ou incomplet (cf. FeedHealth) : raison de suspendre les achats, null si sain. */
  feedBlockReason?: string | null;
  /** Capital de départ de la session (SOL). Absent : pas de contrôle du budget de perte. */
  startSol?: number;
  /** SOL engagé dans les positions ouvertes et les achats en vol (coût d'entrée). */
  committedSol?: number;
}

export interface LossBudget {
  budgetSol: number;
  realizedLossSol: number;
  atRiskSol: number;
  /** Ce qui reste avant d'atteindre la perte max (négatif = dépassé). */
  roomSol: number;
}

export class RiskManager {
  private haltReason: string | null = null;
  private readonly banned: Set<string>;
  private recentEntries: number[] = [];

  constructor(readonly cfg: RiskConfig) {
    this.banned = new Set(cfg.creatorBlacklist);
  }

  get halted(): string | null {
    return this.haltReason;
  }

  ban(creator: string): void {
    if (creator) this.banned.add(creator);
  }

  isBanned(creator: string): boolean {
    return this.banned.has(creator);
  }

  approve(r: EntryRequest): Verdict {
    const c = this.cfg;
    const t = r.token;
    const no = (reason: string): Verdict => ({ ok: false, reason });
    if (this.haltReason) return no(`coupe-circuit : ${this.haltReason}`);
    if (r.feedBlockReason) return no(`données non garanties à jour : ${r.feedBlockReason}`);
    if (r.feedLagMs != null && r.feedLagMs > c.maxFeedLagMs) {
      return no(`flux en retard de ${(r.feedLagMs / 1000).toFixed(1)} s (max ${(c.maxFeedLagMs / 1000).toFixed(1)} s) : marché vu trop tard`);
    }
    if (!t.solQuoted) return no(t.quoteMint ? `courbe cotée en ${t.quoteMint.slice(0, 6)}… (pas en SOL) : non supportée` : 'réserves incohérentes');
    if (t.mayhemMode && !c.allowMayhem) return no('courbe « mayhem » : réserves pilotées par le programme');
    if (r.inFlight) return no('ordre déjà en cours');
    if (r.alreadyTraded) return no('déjà tradé cette session');
    if (this.banned.has(t.creator)) return no('créateur en liste noire');
    if (t.creatorSold) return no('le créateur a déjà vendu');
    if (t.migrated || t.curve.complete) return no('courbe terminée');
    if (t.progressPct > c.maxEntryProgressPct) return no(`trop près de la migration (${t.progressPct.toFixed(0)} % > ${c.maxEntryProgressPct} %)`);
    if (r.openPositions >= c.maxOpenPositions) return no(`déjà ${c.maxOpenPositions} positions`);
    if ((t.sameSlotBuyShare ?? 0) > c.maxSameSlotBuyShare) return no(`bundle probable : ${((t.sameSlotBuyShare ?? 0) * 100).toFixed(0)} % achetés dans le slot de création`);
    if ((t.earlyTop3Share ?? 0) > c.maxEarlyTop3Share) return no(`premiers acheteurs trop concentrés : top 3 = ${((t.earlyTop3Share ?? 0) * 100).toFixed(0)} %`);
    if ((t.microBuyCluster ?? 0) >= c.maxMicroBuyCluster) return no(`${t.microBuyCluster} wallets aux achats identiques`);
    if (c.exitMode !== 'fixed' && this.entryNervosity(t) === null) return no(`nervosité non mesurable (${t.tradesInWindow ?? 0} trades < ${c.minTradesForEntry})`);
    if (r.balanceSol - c.positionSol < c.minReserveSol) return no('réserve minimale');
    const b = this.lossBudget(r);
    if (b && b.roomSol < 0) {
      return no(`budget de perte : ${b.realizedLossSol.toFixed(3)} SOL perdus + ${b.atRiskSol.toFixed(3)} SOL en jeu > ${b.budgetSol.toFixed(3)} SOL`);
    }
    this.recentEntries = this.recentEntries.filter((ts) => r.now - ts < 60_000);
    if (this.recentEntries.length >= c.maxEntriesPerMinute) return no('trop d’entrées cette minute');
    this.recentEntries.push(r.now);
    return { ok: true, sizeSol: c.positionSol, maxSlippagePct: c.entrySlippagePct };
  }

  /**
   * Budget de perte si on ouvrait une position de plus. Le solde passé exclut déjà les achats en vol,
   * donc solde + engagé − départ = PnL réalisé (frais des transactions ratées compris).
   */
  lossBudget(r: Pick<EntryRequest, 'balanceSol' | 'startSol' | 'committedSol'>): LossBudget | null {
    const c = this.cfg;
    if (!c.lossBudget || r.startSol == null) return null;
    const committed = r.committedSol ?? 0;
    const budgetSol = (r.startSol * c.maxSessionLossPct) / 100;
    const realizedLossSol = r.startSol - r.balanceSol - committed;
    const atRiskSol = ((committed + c.positionSol) * c.worstLossPct) / 100;
    return { budgetSol, realizedLossSol, atRiskSol, roomSol: budgetSol - realizedLossSol - atRiskSol };
  }

  /**
   * Nervosité à l'entrée : mesurée si assez de trades dans la fenêtre, sinon repli prudente
   * max(0,12 ; 2 × SOL moyen par trade / SOL virtuels de la courbe) si autorisé, sinon null (pas d'achat).
   */
  entryNervosity(t: TokenView): number | null {
    const c = this.cfg;
    if ((t.tradesInWindow ?? 0) >= c.minTradesForEntry && t.nervosity30s != null) return t.nervosity30s;
    if (!c.nervosityFallback) return null;
    return Math.max(0.12, ((t.avgTradeSol ?? 0) / Math.max(1e-9, t.curve.virtualSol)) * 2);
  }

  /** Stop et objectif figés à l'entrée (modes adaptive / hybrid). */
  entryExits(nEntry: number): { slPct: number; tpPct: number } {
    const c = this.cfg;
    const slPct = clamp(c.slK * nEntry * 100, c.slMinPct, c.slMaxPct);
    const tpPct = c.exitMode === 'hybrid' ? Math.max(c.tp1Mult * slPct, c.tp1FloorPct) : c.tpM * slPct;
    return { slPct, tpPct };
  }

  exitReason(p: SimulatedPosition, t: TokenView | undefined, now: number): string | null {
    const c = this.cfg;
    if (t?.migrated) return 'migration';
    if (c.exitOnCreatorSell && t?.creatorSold) return 'le créateur vend';
    const px = t?.price ?? p.lastPrice;
    const change = (px / p.entryPrice - 1) * 100;
    if (c.exitMode !== 'fixed' && p.slPct != null && p.tpPct != null) return this.adaptiveExit(p, t, px, change, now);
    if (change <= -c.stopLossPct) return 'stop-loss';
    if (change >= c.takeProfitPct) return 'take-profit';
    const peak = (p.peakPrice / p.entryPrice - 1) * 100;
    if (peak >= c.trailingArmPct && px <= p.peakPrice * (1 - c.trailingStopPct / 100)) return 'trailing-stop';
    if ((now - p.openedAt) / 1000 >= c.maxHoldSec) return 'durée max';
    return null;
  }

  /** TP1 = vente partielle : le bot ne vend alors que `tp1Fraction` de la position. */
  static readonly TP1 = 'TP1 (vente partielle)';

  private adaptiveExit(p: SimulatedPosition, t: TokenView | undefined, px: number, change: number, now: number): string | null {
    const c = this.cfg;
    const sl = p.slPct ?? c.stopLossPct;
    const tp = p.tpPct ?? c.takeProfitPct;
    if (c.exitMode === 'adaptive' || !p.tp1Done) {
      if (change <= -sl) return 'stop adaptatif';
      if (change >= tp) return c.exitMode === 'hybrid' ? RiskManager.TP1 : 'objectif adaptatif';
    } else {
      // après TP1 : le reste ne peut plus finir en perte (stop au breakeven), puis trailing adaptatif
      if (change <= c.breakevenPct) return 'stop breakeven';
      const n = t?.nervosity30s ?? p.nEntry ?? 0;
      const trail = clamp(c.trailK * n * 100, c.trailMinPct, c.trailMaxPct);
      if (px <= p.peakPrice * (1 - trail / 100)) return 'trailing adaptatif';
    }
    if ((now - p.openedAt) / 1000 >= c.maxHoldSec) return 'durée max';
    return null;
  }

  /** Coupe-circuit de session. Renvoie true au moment où il se déclenche. */
  checkSession(equitySol: number, startSol: number): boolean {
    if (this.haltReason) return false;
    const loss = (1 - equitySol / startSol) * 100;
    if (loss < this.cfg.maxSessionLossPct) return false;
    this.haltReason = `perte de session ${loss.toFixed(1)} % ≥ ${this.cfg.maxSessionLossPct} %`;
    return true;
  }
}
