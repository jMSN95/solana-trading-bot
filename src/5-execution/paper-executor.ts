/**
 * PaperExecutor — argent fictif avec les coûts réels d'un bot pump.fun :
 *  - délai réaliste décision → exécution : retard du flux de données + atterrissage de la tx
 *    (mesuré le 24/11/2026 : flux WebSocket public ≈ 1,0 s de retard, p90 ≈ 2 s) ;
 *  - exécution sur la courbe du marché APRÈS ce délai (fournie par le bot) → slippage réel ;
 *  - contrôle de slippage par rapport au prix vu à la décision : au-delà, la tx échoue
 *    et la priority fee est quand même payée ;
 *  - frais de protocole, priority fee, tip Jito, rent ATA (rendue à la vente) ;
 *  - impact de notre propre ordre (formule de la courbe), échecs réseau aléatoires ;
 *  - dérive défavorable synthétique optionnelle (0 par défaut : le vrai marché la fournit).
 */
import { ATA_RENT_SOL } from '../../config/programs';
import { quoteBuy, quoteSell, withOurTokens } from '../2-parser/curve';
import { env } from '../shared/env';
import { Rng } from '../shared/rng';
import type { ExecResult } from '../types';
import type { Executor, OrderRequest } from './executor';

export interface PaperConfig {
  startBalanceSol: number;
  feeBps: number;
  priorityFeeSol: number;
  jitoTipSol: number;
  ataRentSol: number;
  /** Retard du flux (ms) utilisé tant qu'il n'est pas mesuré en direct (simulation : pas de mesure). */
  feedLagMs: number;
  /** Temps d'atterrissage de la transaction (ms). */
  txLatencyMs: number;
  latencyJitterMs: number;
  /** Dérive défavorable synthétique supplémentaire (%/s). */
  adversePctPerSec: number;
  failureRate: number;
  seed: number;
}

/**
 * Profils d'exécution :
 *  - standard : priority fee 0,0002 + tip Jito 0,001 SOL par transaction, atterrissage ~450 ms ;
 *  - eco      : sans tip Jito, priority fee 0,00005 SOL, atterrissage plus lent (~800 ms ± 300).
 *    Adapté à nos entrées 8-120 s après le lancement, où la course au bloc 0 ne se joue pas.
 *    Économie : ~0,0023 SOL par aller-retour, soit ~0,9 % d'une position de 0,25 SOL.
 * Les variables PAPER_* restent prioritaires sur le profil.
 */
const PROFILES = {
  standard: { priorityFeeSol: 0.0002, jitoTipSol: 0.001, txLatencyMs: 450, latencyJitterMs: 300 },
  eco: { priorityFeeSol: 0.00005, jitoTipSol: 0, txLatencyMs: 800, latencyJitterMs: 300 },
} as const;

export function loadPaperConfig(): PaperConfig {
  const prof = PROFILES[env.oneOf('PAPER_PROFILE', ['standard', 'eco'] as const, 'standard')];
  return {
    startBalanceSol: env.num('START_BALANCE_SOL', 10),
    feeBps: env.num('PAPER_FEE_BPS', 125),
    priorityFeeSol: env.num('PAPER_PRIORITY_FEE_SOL', prof.priorityFeeSol),
    jitoTipSol: env.num('PAPER_JITO_TIP_SOL', prof.jitoTipSol),
    ataRentSol: env.num('PAPER_ATA_RENT_SOL', ATA_RENT_SOL),
    feedLagMs: env.num('PAPER_FEED_LAG_MS', 1000),
    txLatencyMs: env.num('PAPER_TX_LATENCY_MS', prof.txLatencyMs),
    latencyJitterMs: env.num('PAPER_LATENCY_JITTER_MS', prof.latencyJitterMs),
    adversePctPerSec: env.num('PAPER_ADVERSE_PCT_PER_SEC', 0),
    failureRate: env.num('PAPER_FAILURE_RATE', 0.05),
    seed: env.num('PAPER_SEED', 42),
  };
}

export class PaperExecutor implements Executor {
  readonly mode = 'paper' as const;
  private balance: number;
  private readonly rng: Rng;

  constructor(private readonly cfg: PaperConfig) {
    this.balance = cfg.startBalanceSol;
    this.rng = new Rng(cfg.seed);
  }

  balanceSol(): number {
    return this.balance;
  }

  nextDelayMs(measuredFeedLagMs?: number | null): number {
    const c = this.cfg;
    const feedLag = measuredFeedLagMs ?? c.feedLagMs;
    return Math.max(100, feedLag + c.txLatencyMs + c.latencyJitterMs * this.rng.normal());
  }

  private get txCost(): number {
    return this.cfg.priorityFeeSol + this.cfg.jitoTipSol;
  }

  /** Dérive synthétique (fraction) pendant le délai — 0 par défaut. */
  private extraAdverse(ms: number): number {
    if (this.cfg.adversePctPerSec <= 0) return 0;
    return Math.min(0.95, (this.cfg.adversePctPerSec / 100) * (ms / 1000) * this.rng.logNormal(1, 0.8));
  }

  private failed(reason: string): ExecResult {
    this.balance -= this.cfg.priorityFeeSol;
    return { ok: false, reason, costSol: this.cfg.priorityFeeSol };
  }

  async buy(o: OrderRequest): Promise<ExecResult> {
    const c = this.cfg;
    const debit = o.amount + this.txCost + c.ataRentSol;
    if (o.amount <= 0) return { ok: false, reason: 'montant nul', costSol: 0 };
    if (this.balance < debit) return { ok: false, reason: 'solde insuffisant', costSol: 0 };
    if (this.rng.chance(c.failureRate)) return this.failed('tx échouée (réseau)');
    const fee = (o.amount * (o.feeBps ?? c.feeBps)) / 10_000;
    const raw = quoteBuy(o.curve, o.amount - fee);
    if (raw <= 0) return { ok: false, reason: 'courbe terminée', costSol: 0 };
    const tokens = raw / (1 + this.extraAdverse(o.delayMs));
    // slippage = prix moyen payé (hors frais) vs prix spot vu à la décision
    const slippagePct = ((o.amount - fee) / tokens / o.refPrice - 1) * 100;
    if (slippagePct > o.maxSlippagePct) return this.failed(`slippage ${slippagePct.toFixed(1)} % > ${o.maxSlippagePct} %`);
    this.balance -= debit;
    return {
      ok: true,
      fill: { side: 'buy', mint: o.mint, ts: o.ts, sol: debit, tokens, price: o.amount / tokens, feesSol: fee + this.txCost + c.ataRentSol, slippagePct, latencyMs: o.delayMs },
    };
  }

  async sell(o: OrderRequest): Promise<ExecResult> {
    const c = this.cfg;
    if (o.amount <= 0) return { ok: false, reason: 'quantité nulle', costSol: 0 };
    if (this.balance < this.txCost) return { ok: false, reason: 'solde insuffisant pour les frais', costSol: 0 };
    if (this.rng.chance(c.failureRate)) return this.failed('tx échouée (réseau)');
    // on vend dans la courbe qui contient nos propres tokens (sinon ils seraient artificiellement invendables)
    const partial = o.heldTokens != null && o.heldTokens > o.amount;
    const gross = quoteSell(withOurTokens(o.curve, partial ? (o.heldTokens ?? o.amount) : o.amount), o.amount) * (1 - this.extraAdverse(o.delayMs));
    const slippagePct = (1 - gross / o.amount / o.refPrice) * 100;
    if (slippagePct > o.maxSlippagePct) return this.failed(`slippage ${slippagePct.toFixed(1)} % > ${o.maxSlippagePct} %`);
    const fee = (gross * (o.feeBps ?? c.feeBps)) / 10_000;
    const rent = partial ? 0 : c.ataRentSol; // fermeture de l'ATA : rent rendue (pas sur une vente partielle)
    const credit = gross - fee - this.txCost + rent;
    this.balance += credit;
    return {
      ok: true,
      fill: { side: 'sell', mint: o.mint, ts: o.ts, sol: credit, tokens: o.amount, price: (gross - fee) / o.amount, feesSol: fee + this.txCost - rent, slippagePct, latencyMs: o.delayMs },
    };
  }
}
