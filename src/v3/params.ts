/**
 * V3 pump.fun — paramètres PRÉ-ENREGISTRÉS le 25/11/2026 vers 00h30 (JOURNAL.md), avant de voir les
 * données du 25/11. Ils remplacent l'ancien V3 (early + top 3 + sortie adaptative), supprimé.
 * Source : plan de l'utilisateur (« Plan complet de modification », phases 1 à 4). Aucun seuil n'est
 * optimisé sur les données : ce sont les « premières valeurs à tester » du plan, figées telles quelles.
 * Ce fichier n'est lu QUE par le moteur V3 (src/v3/engine.ts) : V2 n'en dépend pas.
 */
export interface V3Params {
  // ── entrée : filtres de base (plan §2.1) ──
  minAgeSec: number;
  maxAgeSec: number;
  minNetSol: number;
  maxNetSol: number;
  minUniqueBuyers: number;
  maxUniqueBuyers: number;
  maxProgressPct: number;
  // ── entrée : qualité (plan §2.2 à 2.5) ──
  /** Fenêtre du ratio achats / ventes et de la concentration (ms). */
  pressureWindowMs: number;
  minBuyRatio: number;
  /** Hausse brutale déjà faite : refus si le prix a pris plus que ça sur 20 s (%). */
  maxPump20sPct: number;
  /** « Vente importante » récente : au moins ce montant (SOL) dans les 5 dernières secondes. */
  bigSellSol: number;
  minBuyers10s: number;
  /** Part max du volume d'achat récent détenue par un seul acheteur. */
  maxTopBuyerShare: number;
  /** Achats répartis : au moins N secondes distinctes avec un achat sur les 10 dernières secondes. */
  minBuySeconds10s: number;
  /** Slippage estimé d'une vente immédiate de notre position (%). */
  maxSellImpactPct: number;
  /** Chute de liquidité (SOL réel) sur 10 s qui interdit l'entrée (%). */
  maxLiquidityDrop10sPct: number;
  // ── wallets liés (plan §3, approximation : premiers acheteurs) ──
  earlyBuyersTracked: number;
  /** Un premier acheteur qui a revendu au moins cette part de ses tokens bloque l'entrée. */
  earlySellerShare: number;
  // ── score (plan §8) ──
  minScore: number;
  // ── sorties (plan §4) ──
  stopLossPct: number;
  tp1Pct: number;
  tp1Fraction: number;
  tp2Pct: number;
  tp2Fraction: number;
  trailArmPct: number;
  trailPct: number;
  maxHoldSec: number;
  stagnationSec: number;
  stagnationRangePct: number;
  momentumExitAfterSec: number;
  liquidityExitDropPct: number;
  // ── risque (plan §5) ──
  positionSol: number;
  entrySlippagePct: number;
  exitSlippagePct: number;
  maxOpenPositions: number;
  maxEntriesPerMinute: number;
  cooldownAfterEntrySec: number;
  cooldownAfterLossSec: number;
  alertLossPct: number;
  stopEntriesLossPct: number;
  haltLossPct: number;
  minReserveSol: number;
}

export const V3: V3Params = {
  minAgeSec: 10,
  maxAgeSec: 60,
  minNetSol: 2,
  maxNetSol: 6,
  minUniqueBuyers: 5,
  maxUniqueBuyers: 15,
  maxProgressPct: 85,

  pressureWindowMs: 20_000,
  minBuyRatio: 0.65,
  maxPump20sPct: 50,
  bigSellSol: 0.5,
  minBuyers10s: 3,
  maxTopBuyerShare: 0.35,
  minBuySeconds10s: 3,
  maxSellImpactPct: 5,
  maxLiquidityDrop10sPct: 20,

  earlyBuyersTracked: 5,
  earlySellerShare: 0.5,

  minScore: 75,

  stopLossPct: 12,
  tp1Pct: 15,
  tp1Fraction: 0.5,
  tp2Pct: 30,
  tp2Fraction: 0.25,
  trailArmPct: 12,
  trailPct: 8,
  maxHoldSec: 90,
  stagnationSec: 15,
  stagnationRangePct: 3,
  momentumExitAfterSec: 10,
  liquidityExitDropPct: 25,

  positionSol: 0.1,
  entrySlippagePct: 3,
  exitSlippagePct: 60,
  maxOpenPositions: 2,
  maxEntriesPerMinute: 2,
  cooldownAfterEntrySec: 10,
  cooldownAfterLossSec: 30,
  alertLossPct: 3,
  stopEntriesLossPct: 5,
  haltLossPct: 7,
  minReserveSol: 1,
};
