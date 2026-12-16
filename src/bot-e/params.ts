/**
 * Bot E (PumpSwap, sessions d'une heure) — paramètres PRÉ-ENREGISTRÉS le 25/11/2026 vers 18h, avant toute donnée
 * du 26/11, à partir du plan de l'utilisateur (« objectif +2 % net par session »). ARGENT FICTIF.
 * Aucun seuil n'est réglé sur des données : ce sont les valeurs du plan, figées telles quelles.
 * Ne touche ni à A, ni à B, ni à C, ni à D : Bot E les lit seulement.
 */
export interface SessionParams {
  /** Capital fictif au début de chaque session d'une heure. */
  startSol: number;
  /** Objectif : +2 % de PnL RÉALISÉ net (frais, slippage, tx ratées) → plus aucune entrée. */
  targetPct: number;
  /** Stop de session : réalisé + latent ≤ −1 % → tout est vendu, plus aucune entrée. */
  stopPct: number;
  maxOpen: number;
  /** Risque visé par position (% du capital) : taille = risque / stop-loss … */
  riskPerTradePct: number;
  /** … plafonnée à ce % du capital, car un rug (−99 %) passe à travers le stop : la vraie perte possible = la mise. */
  maxPositionPct: number;
  /** Après N pertes de suite : pause. */
  lossStreak: number;
  pauseMs: number;
  /** Même pool : pas de nouvelle entrée avant (comme la Règle A). */
  poolCooldownMs: number;
  maxEntrySlippagePct: number;
  maxExitSlippagePct: number;
}

export const SESSION: SessionParams = {
  startSol: 10,
  targetPct: 2,
  stopPct: 1,
  maxOpen: 2,
  riskPerTradePct: 0.25,
  maxPositionPct: 1,
  lossStreak: 2,
  pauseMs: 10 * 60_000,
  poolCooldownMs: 10 * 60_000,
  maxEntrySlippagePct: 5,
  maxExitSlippagePct: 15,
};

/** Entrée : filtre anti-rug de la Règle C D'ABORD, puis les critères du plan. Fenêtres en temps chaîne. */
export const ENTRY = {
  // Règle C (identique à src/3-strategy/pumpswap-shadow.ts)
  relNetBuyPct: 1,
  minPoolAgeMs: 15 * 60_000,
  cMinBuyers60s: 5,
  cMaxTopBuyerShare: 0.5,
  // plan
  netBuySol60s: 5,
  minBuyers60s: 8,
  minBuyers10s: 3,
  minBuyShare60s: 0.65,
  maxWalletShare60s: 0.3,
  /** Liquidité stable : réserve SOL ≥ 95 % de son maximum des 10 dernières secondes. */
  liquidityStableMinRatio: 0.95,
  /** Vente importante récente (10 s) : ≥ max(1 SOL, 0,5 % de la réserve SOL). */
  bigSellMinSol: 1,
  bigSellPoolPct: 0.5,
  /** Slippage estimé à la revente immédiate de la position (impact de prix, hors frais) < 1 %. */
  maxResaleImpactPct: 1,
  // pools éligibles : mêmes bornes que la Règle A
  feeTierBps: 30,
  minSwaps: 50,
  minQuoteSol: 10,
  maxQuoteSol: 100_000,
} as const;

export interface ExitParams {
  name: string;
  stopLossPct: number;
  /** Vente partielle : à +partialPct, vendre partialFraction de la position (0 = pas de vente partielle). */
  partialPct: number;
  partialFraction: number;
  takeProfitPct: number;
  /** Trailing : armé quand le plus haut atteint +trailArmPct, vend si le prix recule de trailPct depuis le plus haut (0 = aucun). */
  trailArmPct: number;
  trailPct: number;
  maxHoldMs: number;
}

/** Deux versions, deux bilans séparés (jamais mélangés). */
export const EXITS: ExitParams[] = [
  { name: 'E-réf (sorties actuelles : SL 5 / TP 10 / 10 min)', stopLossPct: 5, partialPct: 0, partialFraction: 0, takeProfitPct: 10, trailArmPct: 0, trailPct: 0, maxHoldMs: 10 * 60_000 },
  { name: 'E-var (SL 5 / ½ à +6 / TP 12 / trailing 4 après +7 / 5 min)', stopLossPct: 5, partialPct: 6, partialFraction: 0.5, takeProfitPct: 12, trailArmPct: 7, trailPct: 4, maxHoldMs: 5 * 60_000 },
];

/** Taille d'une position : min(risque / stop, plafond) du capital de départ. */
export const positionSol = (s: SessionParams, stopLossPct: number): number =>
  Math.min((s.startSol * s.riskPerTradePct) / 100 / (stopLossPct / 100), (s.startSol * s.maxPositionPct) / 100);

export const N_RANDOM = 10;
