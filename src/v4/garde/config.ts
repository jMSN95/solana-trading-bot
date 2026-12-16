/**
 * GARDE — modules de protection et de gestion du capital (mission du 30/11 au soir). ARGENT FICTIF UNIQUEMENT.
 *
 * Principe : aucune stratégie, aucun horaire, aucun compte existant n'est modifié. GARDE ajoute des comptes
 * SÉPARÉS (« GARDE[…] ») qui reçoivent exactement les mêmes signaux que le PORTEFEUILLE (même ordre de priorité,
 * mêmes règles horaires et jour de New York) et y appliquent les modules ci-dessous. Tout est désactivé par défaut :
 * V4_GARDE=off (défaut) → aucun objet créé, aucun calcul, rejeu identique au bit près.
 *
 *   M1 rug       Score de risque de rug 0–100 (100 = critique), avant l'entrée et pendant la position
 *   M2 wallets   Score des portefeuilles acheteurs 0–100 (100 = sain)
 *   M3 organique Score de volume organique 0–100 (100 = organique)
 *   M4 capital   Taille adaptative + plafonds d'exposition (réserve 25 %, exposition 60 %, corrélés 15 %)
 *   M5 pertes    Stop adapté à la volatilité, limites par stratégie / jour, suspension, disjoncteur en 5 étapes
 *   M6 gains     Sorties dynamiques (partielle, seuil de rentabilité net, trailing, retournement, distribution)
 *   M7 qualité   Score global 0–100, liquidité de sortie, anomalies (≥ 2 → refus)
 *   M8 fiabilité Données périmées / incohérentes / doublons / soldes ; rendement net réel et diagnostic post-trade
 *
 * Les seuils ci-dessous sont des VALEURS DE DÉPART fixées a priori (pas réglées sur nos données). Tout changement
 * se fait un paramètre à la fois et se juge sur le rendement net ajusté au risque, jamais sur le taux de réussite.
 */
import { env } from '../../shared/env';

export const MODULES = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8'] as const;
export type ModuleId = (typeof MODULES)[number];
export type ModuleSet = Record<ModuleId, boolean>;

export const MODULE_NAME: Record<ModuleId, string> = {
  M1: 'rug intelligence',
  M2: 'wallet intelligence',
  M3: 'volume organique',
  M4: 'gestion du capital',
  M5: 'protection contre les pertes',
  M6: 'protection des gains',
  M7: 'qualité / liquidité / anomalies',
  M8: 'fiabilité technique',
};

/** Rappel obligatoire dans les journaux et alertes. */
export const SL_DISCLAIMER = "Un stop-loss ne garantit pas le prix de sortie : en cas de manque de liquidité ou de choc brutal (rug), la vente peut se faire bien plus bas, voire être impossible.";

export const GARDE = {
  /** Capital simulé des comptes GARDE (SOL) — même échelle que le PORTEFEUILLE (10 SOL) pour comparer à l'identique. */
  capitalSol: 10,
  /** Capital de référence de la mission : tous les plafonds sont des POURCENTAGES, affichés aussi sur cette base. */
  referenceCapital: 500,

  // ── M1 rug ──
  rug: {
    reduce: 35, // 35–59 : mise ÷ 2 + surveillance rapprochée
    block: 60, // 60–79 : aucune entrée
    critical: 80, // ≥ 80 : sortie de protection immédiate des positions ouvertes
    /** Données on-chain absentes (rejeu, sonde non faite) : « inconnu » n'est jamais « sûr ». */
    unknownPenalty: 10,
    liqThreshold: 0.03, // variation de √k considérée comme un retrait / dépôt (même seuil que la sonde du 30/11)
    liqWindowMs: 30 * 60_000,
  },
  // ── M2 wallets ──
  wallets: {
    earlyBuyers: 20, // premiers acheteurs distincts suivis par pool
    goodEarlyRise: 1.3, // un acheteur précoce est « pertinent » si le prix monte de +30 % après son achat
    dumpDrop: 0.5, // chute ≥ 50 % depuis le plus haut (ou retrait de liquidité) = pool « effondré »
    soldBeforeMs: 120_000, // vente dans les 2 min avant l'effondrement = « vendeur avant les autres »
    clusterMs: 2_000, // achats / ventes de portefeuilles distincts dans la même fenêtre de 2 s
    clusterMin: 3,
    /** Indices indépendants requis pour classer un portefeuille comme suspect (jamais un seul). */
    minIndices: 2,
    memoryDays: 7,
    maxWallets: 50_000,
  },
  // ── M3 / M7 ──
  quality: {
    min: 50, // score global minimum pour entrer
    maxExitImpactPct: 1, // liquidité de sortie : impact de revente estimé maximal
    maxRoundTripLossPct: 3.5, // achat + revente immédiate (frais du pool inclus) : perte maximale
    maxAnomalies: 1, // ≥ 2 anomalies simultanées → refus
    recentWithdrawalMs: 10 * 60_000, // retrait de liquidité récent → refus
    minWallet: 40, // M2 : score des acheteurs minimal
    minOrganic: 40, // M3 : score de volume organique minimal (et jamais de wash trading probable)
  },
  // ── M4 capital (profil BALANCED) ──
  capital: {
    basePct: 2, // mise de base = 2 % du capital (0,2 SOL sur 10 ; 10 sur une base de 500)
    maxPositionPct: 5, // plafond par position (25 sur 500)
    maxExposurePct: 60, // exposition totale (300 sur 500)
    minCashPct: 25, // réserve liquide permanente (125 sur 500)
    maxCorrelatedPct: 15, // tokens corrélés (même créateur / mêmes premiers acheteurs) (75 sur 500)
    minSizeSol: 0.02,
    boost: 1.25, // augmentation encadrée, seulement si tout est au vert
    targetVolPct: 1, // volatilité 1 s visée (écart-type des rendements, %)
  },
  // ── M5 pertes ──
  losses: {
    slMinPct: 3,
    slMaxPct: 8,
    slVolK: 4, // SL = k × σ(1 s) × √60, borné [slMin ; slMax]
    maxLossPerPositionPct: 0.5, // perte max par position (% du capital) : réduit la mise si SL × mise dépasse
    strategyDayLossPct: 1, // perte d'une stratégie dans la journée → suspendue jusqu'au lendemain
    dayLossPct: 3, // perte globale journalière → aucune entrée jusqu'au lendemain
    sessionLossPct: 1.5,
    lossStreak: 2,
    pauseMs: 10 * 60_000,
    degradedN: 8, // stratégie dégradée : sur ses 8 derniers trades GARDE …
    degradedPF: 0.7, // … profit factor < 0,7 et espérance < 0 → suspendue 60 min
    degradedPauseMs: 60 * 60_000,
    similarLosses: 2, // 2 pertes sur des tokens « similaires » en 60 min → profil bloqué 2 h
    similarWindowMs: 60 * 60_000,
    similarBlockMs: 2 * 3600_000,
  },
  breaker: {
    drawdownPct: 2, // repli depuis le plus haut de la journée (réalisé + latent)
    rugEvents: 3, // ≥ 3 pools en score critique en 10 min (marché dangereux)
    rugWindowMs: 10 * 60_000,
    badFeedMs: 60_000, // flux de mauvaise qualité en continu
    lossBurst: 3, // 3 pertes en 15 min
    lossBurstMs: 15 * 60_000,
    minPauseMs: 15 * 60_000,
    healthyFeedMs: 2 * 60_000,
    /**
     * « Marché dangereux » : seuls comptent les effondrements de pools comparables à ceux qu'on trade (réserve ≥ 50 SOL
     * à son plus haut, suivi ≥ 15 min). Rejeu du 30/11 8h : compter tous les tokens (des milliers de petits pools qui
     * meurent chaque heure) déclenchait le disjoncteur en permanence.
     */
    minPoolSol: 50,
    minPoolAgeMs: 15 * 60_000,
  },
  // ── M6 gains ──
  exits: {
    partialPct: 6,
    partialFraction: 0.4,
    breakevenArmPct: 4,
    trailArmPct: 8,
    trailMinPct: 3,
    trailMaxPct: 10,
    tpCapPct: 50, // plafond haut : on laisse respirer, mais pas indéfiniment
    baseHoldMs: 10 * 60_000,
    extendedHoldMs: 20 * 60_000,
    earlySellJump: 0.3, // les premiers acheteurs ont revendu 30 points de % de plus depuis l'entrée
    distributionSellers: 4,
    distributionPct: 3, // ventes ≥ 3 % de la réserve en 30 s par ≥ 4 vendeurs
  },
  // ── M8 fiabilité ──
  reliability: {
    maxLagMs: 10_000,
    maxChainSkewMs: 30_000,
    priceJumpPct: 30,
    maxErrorsPerMin: 3,
  },
  /** Suivi après la sortie (sortie trop précoce ?). */
  postExitMs: 5 * 60_000,
  postExitRisePct: 15,
};

export type GardeParams = typeof GARDE;

export const allOn = (): ModuleSet => Object.fromEntries(MODULES.map((m) => [m, true])) as ModuleSet;
export const allOff = (): ModuleSet => Object.fromEntries(MODULES.map((m) => [m, false])) as ModuleSet;

export interface GardeVariant {
  /** Nom du compte (« GARDE », « GARDE[seul:M1] », « GARDE[aucun] »). */
  name: string;
  modules: ModuleSet;
}

/**
 * Comptes à créer. V4_GARDE :
 *   off (défaut)  aucun
 *   on            GARDE (modules de GARDE_MODULES, défaut tous) + GARDE[aucun] (même compte, mise fixe, sans module)
 *   variantes     on + un compte par module SEUL (GARDE[seul:Mx]) : chaque module se juge contre GARDE[aucun]
 * GARDE_MODULES=M1,M4,M5 : modules du compte GARDE (les autres restent éteints) — retour arrière module par module.
 */
export function variantsFromEnv(): GardeVariant[] {
  const mode = env.str('V4_GARDE', 'off');
  if (!['off', 'on', 'variantes'].includes(mode)) throw new Error(`V4_GARDE=${mode} inconnu (off, on ou variantes)`);
  if (mode === 'off') return [];
  const list = env.list('GARDE_MODULES');
  for (const m of list) if (!(MODULES as readonly string[]).includes(m)) throw new Error(`GARDE_MODULES : module « ${m} » inconnu (${MODULES.join(', ')})`);
  const main = list.length ? (Object.fromEntries(MODULES.map((m) => [m, list.includes(m)])) as ModuleSet) : allOn();
  const out: GardeVariant[] = [{ name: 'GARDE', modules: main }, { name: 'GARDE[aucun]', modules: allOff() }];
  if (mode === 'variantes') for (const m of MODULES) out.push({ name: `GARDE[seul:${m}]`, modules: { ...allOff(), [m]: true } });
  return out;
}

/** Plafonds exprimés sur le capital de référence (affichage). */
export function referenceLimits(p: GardeParams = GARDE): Record<string, number> {
  const r = p.referenceCapital / 100;
  return {
    reserveMin: p.capital.minCashPct * r,
    expositionMax: p.capital.maxExposurePct * r,
    correlesMax: p.capital.maxCorrelatedPct * r,
    positionMax: p.capital.maxPositionPct * r,
    miseBase: p.capital.basePct * r,
    perteMaxPosition: p.losses.maxLossPerPositionPct * r,
    perteMaxStrategieJour: p.losses.strategyDayLossPct * r,
    perteMaxJour: p.losses.dayLossPct * r,
  };
}
