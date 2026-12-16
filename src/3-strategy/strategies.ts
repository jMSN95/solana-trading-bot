/**
 * Couche 3 : détection d'entrées uniquement. Taille, sorties et veto = RiskManager (couche 4).
 */
import { env } from '../shared/env';
import { Rng } from '../shared/rng';
import type { TokenView, TradeSignal } from '../types';

export interface Strategy {
  readonly name: string;
  evaluate(t: TokenView): TradeSignal | null;
}

export interface MomentumParams {
  minAgeSec: number;
  maxAgeSec: number;
  minUniqueBuyers: number;
  minNetSol: number;
  minBuySellRatio: number;
  maxMultiple: number;
  maxProgressPct: number;
}

export function loadMomentumParams(): MomentumParams {
  return {
    minAgeSec: env.num('STRAT_MIN_AGE_SEC', 8),
    maxAgeSec: env.num('STRAT_MAX_AGE_SEC', 120),
    minUniqueBuyers: env.num('STRAT_MIN_UNIQUE_BUYERS', 15),
    minNetSol: env.num('STRAT_MIN_NET_SOL', 5),
    minBuySellRatio: env.num('STRAT_MIN_BUY_SELL_RATIO', 1.8),
    maxMultiple: env.num('STRAT_MAX_MULTIPLE', 3),
    maxProgressPct: env.num('STRAT_MAX_PROGRESS_PCT', 60),
  };
}

/** B — momentum de lancement : un jeune token qui attire de vrais acheteurs nets. */
export class MomentumStrategy implements Strategy {
  readonly name = 'momentum';
  constructor(private readonly p: MomentumParams) {}

  evaluate(t: TokenView): TradeSignal | null {
    const p = this.p;
    if (!t.seenCreation || t.migrated || t.creatorSold) return null;
    if (t.ageSec < p.minAgeSec || t.ageSec > p.maxAgeSec) return null;
    if (t.uniqueBuyers < p.minUniqueBuyers || t.netSol < p.minNetSol) return null;
    if (t.buys / Math.max(1, t.sells) < p.minBuySellRatio) return null;
    if (t.multiple > p.maxMultiple || t.progressPct > p.maxProgressPct) return null;
    return {
      mint: t.mint,
      strategy: this.name,
      reason: `${t.uniqueBuyers} acheteurs, +${t.netSol.toFixed(1)} SOL nets, x${t.multiple.toFixed(2)} à ${t.ageSec.toFixed(0)} s`,
    };
  }
}

/** C — témoin : même fenêtre d'âge, un seul tirage par token. Si B ne le bat pas, B n'a pas d'edge. */
export class RandomStrategy implements Strategy {
  readonly name = 'aléatoire';
  private readonly seen = new Set<string>();
  private readonly rng: Rng;

  constructor(
    private readonly probability: number,
    seed: number,
    private readonly minAgeSec = 8,
    private readonly maxAgeSec = 120,
  ) {
    this.rng = new Rng(seed);
  }

  evaluate(t: TokenView): TradeSignal | null {
    if (!t.seenCreation || t.migrated || t.ageSec < this.minAgeSec || t.ageSec > this.maxAgeSec) return null;
    if (this.seen.has(t.mint)) return null;
    this.seen.add(t.mint);
    return this.rng.chance(this.probability) ? { mint: t.mint, strategy: this.name, reason: 'tirage au sort' } : null;
  }
}

export interface EarlyParams {
  minAgeSec: number;
  maxAgeSec: number;
  minNetSol: number;
  maxNetSol: number;
  maxUniqueBuyers: number;
  /** v3 : exclure les tokens où l'acheteur moyen met trop de SOL (initiés). Infinity = pas de filtre. */
  maxSolPerBuyer?: number;
}

export function loadEarlyParams(): EarlyParams {
  return {
    minAgeSec: env.num('EARLY_MIN_AGE_SEC', 8),
    maxAgeSec: env.num('EARLY_MAX_AGE_SEC', 120),
    minNetSol: env.num('EARLY_MIN_NET_SOL', 1.2),
    maxNetSol: env.num('EARLY_MAX_NET_SOL', 6),
    maxUniqueBuyers: env.num('EARLY_MAX_UNIQUE_BUYERS', 15),
  };
}

/**
 * v2 « early » (24/11/2026, 03h00) — issue de l'étude research/features.py sur 1 h 35 de vrai marché :
 * entrer quand l'intérêt démarre (1,2 à 6 SOL nets, ≤ 15 acheteurs) et que le créateur n'a pas vendu,
 * plutôt qu'après la foule (la v1, qui exigeait ≥ 15 acheteurs et ≥ 5 SOL, achetait le sommet :
 * −19,8 % en moyenne dans l'étude).
 * En échantillon : +9,3 % ± 10,9 par trade sur 31 tokens — NON significatif, à valider hors échantillon.
 */
export class EarlyStrategy implements Strategy {
  constructor(
    private readonly p: EarlyParams,
    readonly name = 'early',
  ) {}

  evaluate(t: TokenView): TradeSignal | null {
    const p = this.p;
    if (!t.seenCreation || t.migrated || t.creatorSold) return null;
    if (t.ageSec < p.minAgeSec || t.ageSec > p.maxAgeSec) return null;
    if (t.netSol <= p.minNetSol || t.netSol > p.maxNetSol) return null;
    if (t.uniqueBuyers > p.maxUniqueBuyers) return null;
    if (t.solPerBuyer > (p.maxSolPerBuyer ?? Number.POSITIVE_INFINITY)) return null;
    return {
      mint: t.mint,
      strategy: this.name,
      reason: `début d'intérêt : +${t.netSol.toFixed(1)} SOL nets, ${t.uniqueBuyers} acheteurs, x${t.multiple.toFixed(2)} à ${t.ageSec.toFixed(0)} s`,
    };
  }
}
