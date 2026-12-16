/**
 * Plateforme v4 — stratégies (ARGENT FICTIF). Plan de restructuration du 27/11.
 *
 *  Référence : C (inchangée) et E-réf (paramètres historiques du Bot E).
 *  Variantes de C, UNE règle ajoutée à la fois : +liquidité, +pression vendeuse, les deux, +revente estimée.
 *  Expérimental : C-STRICT (C + filtres d'E-réf) et MOMENTUM (accélération de la demande).
 *  Benchmark : D, en observation seulement (jamais dans le portefeuille).
 *  A : retirée de la plateforme (le bot historique la garde pour la continuité).
 *
 * Mêmes sorties pour C, ses variantes, C-STRICT et MOMENTUM (SL −5 / TP +10 / 10 min) : on ne compare que les entrées.
 * Mise de recherche identique (0,25 SOL) pour ces stratégies, pour que seul le filtre change ; le portefeuille
 * commun, lui, mise 0,10 SOL sur les stratégies expérimentales (voir risk.ts).
 */
import { RULE_A } from '../3-strategy/pumpswap-momentum';
import { RULE_C_FILTER, RULE_D, RULE_D_MIN_BUYERS } from '../3-strategy/pumpswap-shadow';
import { EXITS, SESSION, type ExitParams, type SessionParams } from '../bot-e/params';
import type { Market } from './market';

/** Un contrôle : null = passe, sinon la raison du refus (comptée dans le tableau de bord). */
export type Check = (m: Market, pool: string, now: number, size: number) => string | null;

export interface StrategyDef {
  id: string;
  role: 'référence' | 'variante de C' | 'expérimental' | 'benchmark';
  description: string;
  /** Déclencheur bon marché, évalué à chaque swap du pool ; les refus ne sont comptés qu'une fois le déclencheur vrai. */
  trigger: (m: Market, pool: string, now: number) => boolean;
  checks: Array<[string, Check]>;
  exit: ExitParams;
  session: SessionParams;
  size: number;
  /** Pools éligibles pour les témoins du hasard (mêmes bornes que la stratégie). */
  eligible: (m: Market, pool: string) => boolean;
  /** Mise propre à chaque entrée du compte (10/12, PN-30-A) ; absente = `size`. Les témoins gardent `size`. */
  sizeFor?: (m: Market, pool: string) => number;
  /** Paramètres affichés dans le rapport (et utilisés par les contrôles). */
  params: Record<string, number>;
  /**
   * Témoins tirés avec leur PROPRE générateur (comptes ajoutés après coup) : sans ça, leurs tirages décaleraient
   * ceux des témoins des stratégies existantes (générateur commun de la plateforme).
   */
  ownWitnessRng?: boolean;
  /** Politique de sortie libre (compte test G4, 03/12) : remplace SL/TP/trailing fixes, pour le compte, ses témoins et son jumeau. */
  policy?: (m: Market) => NonNullable<import('../bot-e/trader').SessionAccount['exitPolicy']>;
  /** Mesures propres à la stratégie (compte MIG-X5, 10/12), appelées à chaque swap accepté AVANT les déclencheurs. */
  observe?: (s: import('../2-parser/pumpswap').Swap, now: number) => void;
  /** 11/12 : positions gardées d'une séance à l'autre au lieu d'être vendues à l'heure pleine (V4_CARRY). */
  carry?: boolean;
}

/** Qualité du flux commune à TOUTES les stratégies de la plateforme : pas d'entrée sur des données périmées. */
export const QUALITY = { gapCooldownMs: 15_000, maxLagMs: 10_000 };

// ─────────────────────────── sorties et comptes ───────────────────────────
const C_EXIT: ExitParams = { name: 'SL 5 / TP 10 / 10 min', stopLossPct: 5, partialPct: 0, partialFraction: 0, takeProfitPct: 10, trailArmPct: 0, trailPct: 0, maxHoldMs: 10 * 60_000 };
const D_EXIT: ExitParams = { name: 'SL 8 / TP 16 / 15 min', stopLossPct: 8, partialPct: 0, partialFraction: 0, takeProfitPct: 16, trailArmPct: 0, trailPct: 0, maxHoldMs: 15 * 60_000 };
/** Compte de recherche « comme C » : 10 SOL par heure, 0,25 SOL, 4 positions, 10 min entre deux entrées sur un pool, arrêt à −20 %. */
const C_ACCOUNT: SessionParams = {
  startSol: 10,
  targetPct: Number.POSITIVE_INFINITY,
  stopPct: 20,
  maxOpen: 4,
  riskPerTradePct: 100,
  maxPositionPct: 2.5,
  lossStreak: Number.POSITIVE_INFINITY,
  pauseMs: 0,
  poolCooldownMs: 10 * 60_000,
  maxEntrySlippagePct: 5,
  maxExitSlippagePct: 15,
};

// ─────────────────────────── briques ───────────────────────────
const eligibleA = (m: Market, pool: string) => m.book.eligible(pool, RULE_A);
const eligibleD = (m: Market, pool: string) => m.book.eligible(pool, RULE_D);
const reserveSol = (m: Market, pool: string) => (m.book.get(pool)?.quote ?? 0) / 1e9;

/** Signal A : pool éligible et achats nets > 5 SOL sur 60 s (même calcul que le bot historique). */
const triggerA = (m: Market, pool: string) => eligibleA(m, pool) && m.book.netBuySol(pool, RULE_A.windowMs) > RULE_A.netBuySol;

/** Filtre anti-rug de la Règle C, à l'identique. */
const C_CHECKS: Array<[string, Check]> = [
  ['C : achats nets < 1 % de la réserve', (m, pool) => (m.book.netBuySol(pool, RULE_A.windowMs) < (RULE_C_FILTER.relNetBuyPct / 100) * reserveSol(m, pool) ? 'x' : null)],
  ['C : pool vu depuis < 15 min', (m, pool, now) => (m.ageMs(pool, now) < RULE_C_FILTER.minPoolAgeMs ? 'x' : null)],
  ['C : < 5 acheteurs ou un acheteur > 50 %', (m, pool, now) => {
    const f = m.stats(pool, now, 60_000);
    return f.buyers < RULE_C_FILTER.minBuyers60s || f.topShare > RULE_C_FILTER.maxTopBuyerShare ? 'x' : null;
  }],
];

const liquidity = (dropPct: number, windowMs: number): [string, Check] => [
  `liquidité : réserve SOL < ${100 - dropPct} % du max sur ${windowMs / 1000} s`,
  (m, pool, now) => (m.reserveRatio(pool, now, windowMs) < 1 - dropPct / 100 ? 'x' : null),
];
const sellPressure = (windowMs: number, minSol: number, poolPct: number): [string, Check] => [
  `pression vendeuse : vente ≥ max(${minSol} SOL ; ${poolPct} % de la réserve) sur ${windowMs / 1000} s`,
  (m, pool, now) => (m.bigSell(pool, now, windowMs, minSol, poolPct) ? 'x' : null),
];
const resale = (maxPct: number): [string, Check] => [
  `revente estimée ≥ ${maxPct} % de slippage`,
  (m, pool, _now, size) => {
    const r = m.resaleImpactPct(pool, size);
    return !Number.isFinite(r) || r >= maxPct ? 'x' : null;
  },
];

// ─────────────────────────── C-STRICT ───────────────────────────
/** Seuils de départ = filtres historiques d'E-réf. Les grilles du plan se testent hors ligne, une variable à la fois. */
export const C_STRICT_BASE = {
  minBuyers60s: 8,
  minBuyers10s: 3,
  minBuyShare60s: 0.65,
  maxWalletShare60s: 0.3,
  liqDropPct: 5,
  stabilityWindowMs: 10_000,
  maxResaleImpactPct: 1,
  bigSellMinSol: 1,
  bigSellPoolPct: 0.5,
};
export const C_STRICT_GRID: Partial<Record<keyof typeof C_STRICT_BASE, number[]>> = {
  minBuyers60s: [8, 10, 12],
  minBuyShare60s: [0.65, 0.7, 0.75],
  liqDropPct: [5, 3, 2],
  stabilityWindowMs: [10_000, 20_000, 30_000],
  maxResaleImpactPct: [0.5, 0.75, 1],
  maxWalletShare60s: [0.3, 0.25, 0.2],
};

function strictChecks(p: typeof C_STRICT_BASE): Array<[string, Check]> {
  return [
    [`< ${p.minBuyers60s} acheteurs sur 60 s`, (m, pool, now) => (m.stats(pool, now, 60_000).buyers < p.minBuyers60s ? 'x' : null)],
    [`< ${p.minBuyers10s} acheteurs sur 10 s`, (m, pool, now) => (m.stats(pool, now, 10_000).buyers < p.minBuyers10s ? 'x' : null)],
    [`achats < ${p.minBuyShare60s * 100} % du volume sur 60 s`, (m, pool, now) => {
      const f = m.stats(pool, now, 60_000);
      return f.buySol + f.sellSol <= 0 || f.buySol / (f.buySol + f.sellSol) < p.minBuyShare60s ? 'x' : null;
    }],
    [`un wallet > ${p.maxWalletShare60s * 100} % des achats`, (m, pool, now) => (m.stats(pool, now, 60_000).topShare > p.maxWalletShare60s ? 'x' : null)],
    liquidity(p.liqDropPct, p.stabilityWindowMs),
    sellPressure(10_000, p.bigSellMinSol, p.bigSellPoolPct),
    resale(p.maxResaleImpactPct),
  ];
}

/**
 * Filtres renforcés des créneaux « activité réduite » (horaires adaptatifs, 30/11) : un signal doit AUSSI passer les
 * filtres de C-STRICT et le filtre anti-vendeurs. Filtres existants réutilisés tels quels, aucun seuil nouveau.
 */
export const REINFORCED: Array<[string, Check]> = [...strictChecks(C_STRICT_BASE), sellPressure(10_000, 1, 0.5)];

/**
 * Surveillance renforcée du SAMEDI (jour de New York, 02/12) : les trois filtres déjà testés seuls comme variantes
 * de C (liquidité, vendeurs, revente), mêmes seuils. Le DIMANCHE utilise REINFORCED (qui les contient tous).
 */
export const SURVEILLANCE: Array<[string, Check]> = [liquidity(5, 10_000), sellPressure(10_000, 1, 0.5), resale(1)];

/**
 * Qualité du flux exigée le samedi et le dimanche (New York) avant une nouvelle entrée : retard ≤ 5 s (au lieu de
 * 10 s) et 30 s après un trou (au lieu de 15 s). S'ajoute à QUALITY, ne la remplace pas.
 */
export const QUALITY_WEEKEND = { gapCooldownMs: 30_000, maxLagMs: 5_000 };

// ─────────────────────────── MOMENTUM-ACCELERATION ───────────────────────────
/**
 * Hypothèse à tester (pas un avantage démontré). Base pré-enregistrée :
 *  - acheteurs distincts en hausse sur 2 fenêtres de 10 s successives ([−30,−20] < [−20,−10] < [−10,0]) ;
 *  - flux net positif sur 10 s ET sur 30 s, et rythme sur 10 s > rythme moyen sur 30 s (accélération) ;
 *  - flux net ≥ minNetSol30s sur 30 s (sans quoi « accélération » = bruit) — seuil choisi par moi, pas par l'audit ;
 *  - achats/ventes (SOL) ≥ 2 sur 30 s ; aucun wallet > 25 % des achats sur 30 s ; ≥ 3 acheteurs distincts sur 10 s
 *    (jamais sur une seule grosse transaction) ;
 *  - réserve SOL ≥ 95 % de son max sur 30 s ; revente estimée < 1 % ;
 *  - confirmation : conditions vraies sur 2 observations successives du pool, à ≥ 1 s d'écart.
 */
export const MOMENTUM_BASE = {
  minNetSol30s: 2,
  buySellRatio30s: 2,
  maxWalletShare30s: 0.25,
  minBuyers10s: 3,
  liqDropPct: 5,
  maxResaleImpactPct: 1,
  confirmMs: 1000,
};
export const MOMENTUM_GRID: Partial<Record<keyof typeof MOMENTUM_BASE, number[]>> = {
  buySellRatio30s: [1.5, 2, 2.5],
  maxWalletShare30s: [0.2, 0.25, 0.3],
  liqDropPct: [3, 5],
};

function momentum(id: string, p: typeof MOMENTUM_BASE): StrategyDef {
  const firstTrue = new Map<string, number>();
  const core: Array<[string, Check]> = [
    ['momentum : acheteurs distincts sans accélération sur 2 fenêtres', (m, pool, now) => {
      const a = m.stats(pool, now, 30_000, 20_000).buyers;
      const b = m.stats(pool, now, 20_000, 10_000).buyers;
      const c = m.stats(pool, now, 10_000).buyers;
      return a < b && b < c ? null : 'x';
    }],
    ['momentum : flux net qui n\'accélère pas (10 s vs 30 s)', (m, pool, now) => {
      const n10 = m.stats(pool, now, 10_000).net;
      const n30 = m.stats(pool, now, 30_000).net;
      return n10 > 0 && n30 > 0 && n10 > n30 / 3 ? null : 'x';
    }],
    [`momentum : achats/ventes < ${p.buySellRatio30s} sur 30 s`, (m, pool, now) => {
      const f = m.stats(pool, now, 30_000);
      return f.sellSol > 0 && f.buySol / f.sellSol < p.buySellRatio30s ? 'x' : null;
    }],
    [`momentum : < ${p.minBuyers10s} acheteurs distincts sur 10 s`, (m, pool, now) => (m.stats(pool, now, 10_000).buyers < p.minBuyers10s ? 'x' : null)],
    [`momentum : un wallet > ${p.maxWalletShare30s * 100} % des achats sur 30 s`, (m, pool, now) => (m.stats(pool, now, 30_000).topShare > p.maxWalletShare30s ? 'x' : null)],
    liquidity(p.liqDropPct, 30_000),
    resale(p.maxResaleImpactPct),
  ];
  return {
    id,
    role: 'expérimental',
    description: 'accélération de la demande (acheteurs distincts et flux net), confirmée 2 fois',
    trigger: (m, pool, now) => eligibleA(m, pool) && m.stats(pool, now, 30_000).net >= p.minNetSol30s,
    checks: [
      ...core,
      ['momentum : pas encore confirmé (2ᵉ observation)', (_m, pool, now) => {
        // appelé seulement si tout le reste passe : 1ʳᵉ observation vraie → on attend la suivante, ≥ confirmMs plus tard
        const f = firstTrue.get(pool);
        if (f === undefined || now - f > 30_000) {
          firstTrue.set(pool, now);
          return 'x';
        }
        if (now - f < p.confirmMs) return 'x';
        firstTrue.delete(pool);
        return null;
      }],
    ],
    exit: C_EXIT,
    session: C_ACCOUNT,
    size: 0.25,
    eligible: eligibleA,
    params: p,
  };
}

// ─────────────────────────── catalogue ───────────────────────────
function cVariant(id: string, description: string, extra: Array<[string, Check]>, role: StrategyDef['role'] = 'variante de C'): StrategyDef {
  return { id, role, description, trigger: triggerA, checks: [...C_CHECKS, ...extra], exit: C_EXIT, session: C_ACCOUNT, size: 0.25, eligible: eligibleA, params: {} };
}

export function cStrict(id: string, p: typeof C_STRICT_BASE): StrategyDef {
  return { ...cVariant(id, 'C + filtres d\'entrée d\'E-réf (seuils historiques)', strictChecks(p), 'expérimental'), params: p };
}

/** E-réf : entrée et compte EXACTS du Bot E du 26/11 (C puis critères du plan, sessions d'une heure, 0,10 SOL). */
const E_REF: StrategyDef = {
  id: 'E-réf',
  role: 'référence',
  description: 'Bot E du 26/11 : C + filtres stricts, sessions d\'une heure (+2 % / −1 %), 0,10 SOL, 2 positions, pause après 2 pertes',
  trigger: triggerA,
  checks: [...C_CHECKS, ...strictChecks(C_STRICT_BASE)],
  exit: EXITS[0] as ExitParams,
  session: SESSION,
  size: 0.1,
  eligible: eligibleA,
  params: { ...C_STRICT_BASE },
};

const D_BENCH: StrategyDef = {
  id: 'D (observation)',
  role: 'benchmark',
  description: 'Règle D du 26/11, en observation seulement : achats nets > 3 SOL et ≥ 15 acheteurs sur 60 s',
  trigger: (m, pool) => eligibleD(m, pool) && m.book.netBuySol(pool, RULE_D.windowMs) > RULE_D.netBuySol,
  checks: [[`< ${RULE_D_MIN_BUYERS} acheteurs sur 60 s`, (m, pool, now) => (m.stats(pool, now, 60_000).buyers < RULE_D_MIN_BUYERS ? 'x' : null)]],
  exit: D_EXIT,
  session: C_ACCOUNT,
  size: 0.25,
  eligible: eligibleD,
  params: {},
};

/** Sélection officielle du 29/11 (V4_STRATEGIES=officiel). Les autres stratégies du catalogue sont archivées, pas supprimées. */
export const OFFICIELLES = ['C', 'C+vendeurs', 'C-STRICT'];

/** Les stratégies pré-enregistrées pour les journées de validation (dans cet ordre). */
export function catalogue(): StrategyDef[] {
  return [
    cVariant('C', 'Règle C inchangée (groupe témoin des variantes)', [], 'référence'),
    E_REF,
    cVariant('C+liquidité', 'C + réserve SOL ≥ 95 % de son max sur 10 s', [liquidity(5, 10_000)]),
    cVariant('C+vendeurs', 'C + aucune vente ≥ max(1 SOL ; 0,5 % de la réserve) sur 10 s', [sellPressure(10_000, 1, 0.5)]),
    cVariant('C+liq+vendeurs', 'C + les deux filtres précédents', [liquidity(5, 10_000), sellPressure(10_000, 1, 0.5)]),
    cVariant('C+revente', 'C + revente estimée < 1 % de slippage', [resale(1)]),
    cStrict('C-STRICT', C_STRICT_BASE),
    momentum('MOMENTUM', MOMENTUM_BASE),
    D_BENCH,
  ];
}

/**
 * Variantes « une variable à la fois » pour les tests hors ligne (jamais en direct sans pré-enregistrement) :
 * pour chaque paramètre de la grille, chaque valeur ≠ base donne une stratégie nommée « C-STRICT[clé=valeur] ».
 */
export function sweep(): StrategyDef[] {
  const out: StrategyDef[] = [];
  for (const [k, vals] of Object.entries(C_STRICT_GRID))
    for (const v of vals ?? []) if (v !== C_STRICT_BASE[k as keyof typeof C_STRICT_BASE]) out.push(cStrict(`C-STRICT[${k}=${v}]`, { ...C_STRICT_BASE, [k]: v }));
  for (const [k, vals] of Object.entries(MOMENTUM_GRID))
    for (const v of vals ?? []) if (v !== MOMENTUM_BASE[k as keyof typeof MOMENTUM_BASE]) out.push(momentum(`MOMENTUM[${k}=${v}]`, { ...MOMENTUM_BASE, [k]: v }));
  return out;
}

// ─────────────────────────── S1, S2, S3 (proposées le 30/11 au soir) ───────────────────────────
/**
 * Trois stratégies proposées par un assistant externe le 30/11/2026 (objectif de l'utilisateur : +7,5 à +10 % net
 * par trade). PRÉ-ENREGISTRÉES le 30/11 vers 19h, seuils recopiés à l'identique, sans réglage sur nos données.
 * Adaptations au code réel (le texte proposé utilisait des fonctions qui n'existent pas ici) :
 *  - « poolState » → m.book.get(pool) (réserve SOL, nombre de swaps vus) et m.book.feeTier(pool) ;
 *  - « lastSwap.isBuy » → sens du dernier swap enregistré pour le pool (celui qui vient d'arriver) ;
 *  - « eligible(m, pool, now) » (témoins) : l'âge du pool est mesuré au dernier swap vu de ce pool ;
 *  - comptes : 10 SOL par heure, arrêt à −20 %, comme C ; mise 0,25 SOL ; le reste = valeurs proposées.
 * Comptes de recherche + 10 témoins seulement : elles n'entrent PAS dans le portefeuille commun.
 */
const lastTick = (m: Market, pool: string, now: number) => m.window(pool, now, 5_000).at(-1);
const quoteSolOf = (m: Market, pool: string) => (m.book.get(pool)?.quote ?? 0) / 1e9;
/** Âge du pool au dernier swap vu de ce pool (les témoins sont tirés au même instant). */
const ageAtLast = (m: Market, pool: string) => {
  const t = m.window(pool, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER).at(-1);
  return t ? m.ageMs(pool, t.tc) : 0;
};

const poolBase = (minAgeMs: number, minSwaps: number, minQ: number, maxQ: number): Check => (m, pool, now) => {
  if (m.ageMs(pool, now) < minAgeMs) return 'pool_trop_jeune';
  const st = m.book.get(pool);
  if (!st) return 'pool_inconnu';
  if ((m.book.feeTier(pool) ?? 30) !== 30) return 'frais_hors_030';
  if (st.swaps < minSwaps) return 'trop_peu_de_swaps';
  const q = st.quote / 1e9;
  if (q < minQ) return 'liquidite_trop_faible';
  if (q > maxQ) return 'liquidite_trop_elevee';
  return null;
};

const reservesEtRevente = (windowMs: number, minRatio: number, maxImpactPct: number): Check => (m, pool, now, size) => {
  if (m.reserveRatio(pool, now, windowMs) < minRatio) return 'chute_reserve_sol';
  if (m.tokenReserveRatio(pool, now, windowMs) < minRatio) return 'chute_reserve_token';
  const impact = m.resaleImpactPct(pool, size);
  if (!Number.isFinite(impact) || impact > maxImpactPct) return 'impact_revente_eleve';
  return null;
};

const buyShare = (f: { buySol: number; sellSol: number }) => (f.buySol + f.sellSol > 0 ? f.buySol / (f.buySol + f.sellSol) : 0);

const S_ACCOUNT = (maxOpen: number, poolCooldownMs: number): SessionParams => ({
  ...C_ACCOUNT,
  maxOpen,
  poolCooldownMs,
  maxEntrySlippagePct: 4,
  maxExitSlippagePct: 12,
  lossStreak: 2,
  pauseMs: 600_000,
});

const S1: StrategyDef = {
  id: 'S1-SCALP-IMPULSION',
  role: 'expérimental',
  description: 'Scalping court sur impulsion acheteuse (60 s ≥ 8 SOL nets et 15 s ≥ 3,5), pools 150-700 SOL, SL −3,5 %, ½ à +8, TP +14, trailing 3 après +9, 4 min',
  trigger: (m, pool, now) =>
    lastTick(m, pool, now)?.isBuy === true && m.ageMs(pool, now) >= 900_000 && m.stats(pool, now, 60_000).net >= 8 && m.stats(pool, now, 15_000).net >= 3.5,
  checks: [
    ['S1 : pool (≥ 15 min, ≥ 60 swaps, 0,30 %, 150-700 SOL)', poolBase(900_000, 60, 150, 700)],
    ['S1 : flux acheteur (≥ 8 ach./60 s, ≥ 3/15 s, achats ≥ 70 %, wallet ≤ 30 %)', (m, pool, now) => {
      const s60 = m.stats(pool, now, 60_000);
      const s15 = m.stats(pool, now, 15_000);
      if (s60.buyers < 8 || s15.buyers < 3) return 'acheteurs_insuffisants';
      if (buyShare(s60) < 0.7) return 'ratio_achat_faible';
      if (s60.topShare > 0.3) return 'concentration_acheteur';
      return null;
    }],
    ['S1 : grosse vente sur 15 s', (m, pool, now) => (m.bigSell(pool, now, 15_000, 1.0, 0.5) ? 'grosse_vente_15s' : null)],
    ['S1 : réserves (97 % sur 15 s) ou revente > 0,8 %', reservesEtRevente(15_000, 0.97, 0.8)],
  ],
  exit: { name: 'SL 3,5 / ½ à +8 / TP 14 / trailing 3 après +9 / 4 min', stopLossPct: 3.5, partialPct: 8, partialFraction: 0.5, takeProfitPct: 14, trailArmPct: 9, trailPct: 3, maxHoldMs: 240_000 },
  session: S_ACCOUNT(3, 600_000),
  size: 0.25,
  eligible: (m, pool) => {
    const q = quoteSolOf(m, pool);
    return ageAtLast(m, pool) >= 900_000 && q >= 150 && q <= 700;
  },
  params: { net60: 8, net15: 3.5, minQ: 150, maxQ: 700 },
};

const S2: StrategyDef = {
  id: 'S2-SUIVI-VALIDATION',
  role: 'expérimental',
  description: 'Position suivie sur pool vu ≥ 20 min (180-800 SOL) après respiration saine, SL −4,5 %, 40 % à +10, TP +22, trailing 4,5 après +11, 10 min',
  trigger: (m, pool, now) => {
    if (lastTick(m, pool, now)?.isBuy !== true || m.ageMs(pool, now) < 1_200_000) return false;
    const s60 = m.stats(pool, now, 60_000);
    return s60.net >= 10 && s60.buyers >= 10;
  },
  checks: [
    ['S2 : pool (≥ 20 min, ≥ 100 swaps, 0,30 %, 180-800 SOL)', poolBase(1_200_000, 100, 180, 800)],
    ['S2 : dispersion (≥ 10 ach./60 s, wallet ≤ 25 %, achats ≥ 65 %)', (m, pool, now) => {
      const s60 = m.stats(pool, now, 60_000);
      if (s60.buyers < 10) return 'acheteurs_insuffisants';
      if (s60.topShare > 0.25) return 'concentration_acheteur';
      if (buyShare(s60) < 0.65) return 'ratio_achat_faible';
      return null;
    }],
    ['S2 : respiration (flux net [−30 s ; −5 s] ≤ 0 ou grosse vente sur 20 s)', (m, pool, now) => {
      if (m.stats(pool, now, 30_000, 5_000).net <= 0) return 'flux_precedent_negatif';
      if (m.bigSell(pool, now, 20_000, 1.5, 0.5)) return 'grosse_vente_20s';
      return null;
    }],
    ['S2 : réserves (96 % sur 60 s) ou revente > 0,7 %', reservesEtRevente(60_000, 0.96, 0.7)],
  ],
  exit: { name: 'SL 4,5 / 40 % à +10 / TP 22 / trailing 4,5 après +11 / 10 min', stopLossPct: 4.5, partialPct: 10, partialFraction: 0.4, takeProfitPct: 22, trailArmPct: 11, trailPct: 4.5, maxHoldMs: 600_000 },
  session: S_ACCOUNT(3, 900_000),
  size: 0.25,
  eligible: (m, pool) => {
    const q = quoteSolOf(m, pool);
    return ageAtLast(m, pool) >= 1_200_000 && q >= 180 && q <= 800;
  },
  params: { net60: 10, buyers60: 10, minQ: 180, maxQ: 800 },
};

const S3: StrategyDef = {
  id: 'S3-HYBRIDE-ABSORPTION',
  role: 'expérimental',
  description: 'Absorption des ventes sur 10 s + réserves SOL/token stables, pools 200-500 SOL, SL −4 %, ½ à +7, TP +16, trailing 3,5 après +9, 6 min',
  trigger: (m, pool, now) => {
    if (lastTick(m, pool, now)?.isBuy !== true || m.ageMs(pool, now) < 900_000 || !m.book.get(pool)) return false;
    const net = m.stats(pool, now, 60_000).net;
    return net >= 6 && net >= 0.015 * quoteSolOf(m, pool);
  },
  checks: [
    ['S3 : pool (≥ 15 min, ≥ 50 swaps, 0,30 %, 200-500 SOL)', poolBase(900_000, 50, 200, 500)],
    ['S3 : flux acheteur (≥ 6 ach./60 s, wallet ≤ 35 %, achats ≥ 68 %)', (m, pool, now) => {
      const s60 = m.stats(pool, now, 60_000);
      if (s60.buyers < 6) return 'acheteurs_insuffisants';
      if (s60.topShare > 0.35) return 'concentration_acheteur';
      if (buyShare(s60) < 0.68) return 'ratio_achat_faible';
      return null;
    }],
    ['S3 : absorption (grosse vente sur 10 s ou achats < 2 × ventes)', (m, pool, now) => {
      if (m.bigSell(pool, now, 10_000, 1.0, 0.5)) return 'grosse_vente_10s';
      const s10 = m.stats(pool, now, 10_000);
      return s10.buySol < s10.sellSol * 2 ? 'absorption_insuffisante' : null;
    }],
    ['S3 : réserves (96 % sur 10 s) ou revente > 0,8 %', reservesEtRevente(10_000, 0.96, 0.8)],
  ],
  exit: { name: 'SL 4 / ½ à +7 / TP 16 / trailing 3,5 après +9 / 6 min', stopLossPct: 4, partialPct: 7, partialFraction: 0.5, takeProfitPct: 16, trailArmPct: 9, trailPct: 3.5, maxHoldMs: 360_000 },
  session: S_ACCOUNT(3, 600_000),
  size: 0.25,
  eligible: (m, pool) => {
    const q = quoteSolOf(m, pool);
    return ageAtLast(m, pool) >= 900_000 && q >= 200 && q <= 500;
  },
  params: { net60: 6, relNetPct: 1.5, minQ: 200, maxQ: 500 },
};

/** Les 3 nouvelles stratégies (V4_STRATEGIES=officiel les fait tourner à côté de C, C+vendeurs et C-STRICT). */
export const NOUVELLES = [S1, S2, S3];

// ─────────────────────────── compte test C+vendeurs-âge90×2 (01/12/2026 au soir) ───────────────────────────
/** Âge des pools toutes séances confondues (src/v4/pool-age.ts). Interface minimale pour les tests. */
export interface PoolAgeSource {
  ageMs(pool: string, now: number): number;
}

/**
 * Compte TEST demandé par l'utilisateur le 01/12 (objectif : moins de rugs, viser ~7 %/h) — ARGENT FICTIF.
 * = C+vendeurs à l'identique + (1) pas d'entrée si le pool est vu depuis plus de 90 min (toutes séances confondues),
 *   + (2) mise 0,5 SOL au lieu de 0,25 (plafond de position 5 % du capital au lieu de 2,5 %).
 * Étude du 01/12 sur 27/11 → 01/12 : âge ≤ 90 min → rugs 82 → 43, pire heure −0,64 → −0,37 SOL, mais rendement
 * 3,84 → 3,44 %/h à mise égale ; la mise doublée double aussi le risque. À juger sur ≥ 30 séances, rien de garanti.
 * C+vendeurs lui-même n'est PAS modifié. Ajouté en DERNIER : les tirages aléatoires des comptes existants sont inchangés.
 */
export function cVendeursAge(age: PoolAgeSource, maxAgeMin = 90, size = 0.5, id = 'C+vendeurs-âge90×2'): StrategyDef {
  const base = cVariant(id, `C+vendeurs + pool vu depuis ≤ ${maxAgeMin} min (toutes séances) + mise ${size} SOL`, [
    sellPressure(10_000, 1, 0.5),
    [`âge du pool > ${maxAgeMin} min (toutes séances)`, (_m, pool, now) => (age.ageMs(pool, now) > maxAgeMin * 60_000 ? 'x' : null)],
  ], 'expérimental');
  return { ...base, size, session: { ...C_ACCOUNT, maxPositionPct: (size / C_ACCOUNT.startSol) * 100 }, params: { maxAgeMin, size }, ownWitnessRng: true };
}

// ─────────────────────────── étude mises / positions (01/12/2026, hors ligne seulement) ───────────────────────────
/**
 * V4_STRATEGIES=mises : C+vendeurs à l'identique, en faisant varier UNE chose à la fois — le nombre de positions
 * simultanées (mise 0,25) ou la mise (4 positions). Rejeu seulement, ARGENT FICTIF ; aucune de ces variantes ne tourne
 * en direct. Le plafond de position (maxPositionPct) suit la mise ; l'impact de prix est celui du simulateur (réserves).
 */
export function mises(): StrategyDef[] {
  const cv = (id: string, size: number, maxOpen: number): StrategyDef => ({
    ...cVariant(id, `C+vendeurs, mise ${size} SOL, ${maxOpen} positions`, [sellPressure(10_000, 1, 0.5)], 'expérimental'),
    size,
    session: { ...C_ACCOUNT, maxOpen, maxPositionPct: (size / C_ACCOUNT.startSol) * 100 },
    params: { size, maxOpen },
    ownWitnessRng: true,
  });
  return [
    cv('CV[0.25×4]', 0.25, 4),
    cv('CV[0.25×6]', 0.25, 6),
    cv('CV[0.25×8]', 0.25, 8),
    cv('CV[0.25×12]', 0.25, 12),
    cv('CV[0.5×4]', 0.5, 4),
    cv('CV[0.75×4]', 0.75, 4),
    cv('CV[1×4]', 1, 4),
    cv('CV[0.5×8]', 0.5, 8),
  ];
}

/**
 * Compte TEST C+vendeurs-0,5×8 (01/12 au soir, demande de l'utilisateur après l'étude mises / positions) — ARGENT FICTIF.
 * = C+vendeurs à l'identique, mise 0,5 SOL au lieu de 0,25 et 8 positions simultanées au lieu de 4 (V4_CV_MISES=on).
 * Rejeu 25/11 → 01/12 (122 séances) : meilleur rapport gain / pire séance, normal et +2 s ; 7 journées seulement,
 * sandwichs non simulés, pertes de rug ×2 par trade. Ajouté en DERNIER, témoins avec leur propre générateur.
 */
export function cVendeursMises(size = 0.5, maxOpen = 8, id = 'C+vendeurs-0,5×8'): StrategyDef {
  const base = cVariant(id, `C+vendeurs, mise ${size} SOL, ${maxOpen} positions`, [sellPressure(10_000, 1, 0.5)], 'expérimental');
  return { ...base, size, session: { ...C_ACCOUNT, maxOpen, maxPositionPct: (size / C_ACCOUNT.startSol) * 100 }, params: { size, maxOpen }, ownWitnessRng: true };
}

// ─────────────────────────── étude durée de détention (02/12/2026, hors ligne seulement) ───────────────────────────
/**
 * V4_STRATEGIES=durees : C+vendeurs à l'identique (mise 0,25, 4 positions, SL 5 / TP 10), en ne faisant varier QUE la
 * durée de détention maximale. Question : sortir plus tôt évite-t-il une partie des rugs (médiane ≈ 168 s après
 * l'entrée, étude du 01/12) sans trop coûter en rendement ? Rejeu seulement, ARGENT FICTIF ; rien ne tourne en direct.
 * Les durées sont en temps chaîne du code (slot × 400 ms) : « 10 min » ≈ 5,35 min réelles (slots à ~214 ms).
 */
export function durees(): StrategyDef[] {
  const cv = (min: number): StrategyDef => {
    const base = cVariant(`CV[${min} min]`, `C+vendeurs, durée max ${min} min (temps chaîne du code)`, [sellPressure(10_000, 1, 0.5)], 'expérimental');
    return { ...base, exit: { ...C_EXIT, name: `SL 5 / TP 10 / ${min} min`, maxHoldMs: min * 60_000 }, params: { maxHoldMin: min }, ownWitnessRng: true };
  };
  return [10, 7, 5, 4, 3, 2, 1].map(cv);
}

// ─────────────────────────── compte test C+vendeurs-G4 (03/12/2026, demande de l'utilisateur) ───────────────────────────
/**
 * Sortie G4, issue de l'étude Gemini du 02/12 (rejeu 25/11 → 02/12, 149 séances : +108,4 SOL contre +57,6 pour
 * C+vendeurs, 8 jours sur 8 meilleurs). PRÉ-ENREGISTRÉE le 03/12 : entrée C+vendeurs à l'identique, mise 0,25 SOL,
 * 4 positions ; sortie : SL −5 % ; à 280 s (temps chaîne du code ≈ 150 s réelles) on sort, SAUF si le gain ou le plus
 * haut atteint +8 % : on garde alors avec un trailing de 2 % sous le plus haut ; durée max 10 min (code) ; pas de TP fixe.
 * ARGENT FICTIF, compte test hors portefeuille (V4_CV_G4=on), jamais recopié par le réel. Ne réduit pas les rugs.
 */
export interface PolicyCfg {
  sl: number;
  /** Paliers [gain %, part CUMULÉE de la position initiale vendue]. */
  levels?: Array<[number, number]>;
  /** Stop déplacé à ce gain (%) dès le 1er palier atteint (seuil de rentabilité). */
  beAfterFirst?: number;
  tp?: number;
  trailArm?: number;
  trail?: number;
  maxHoldMs?: number;
  /** Sortie si achats − ventes < −sol sur ms. */
  flowNet?: { ms: number; sol: number };
  /** Sortie si une vente ≥ sol est passée depuis l'entrée, dans les 5 dernières s. */
  whaleSol?: number;
  /** Sortie si après ms le plus haut n'a pas atteint +minPeak %. */
  stagnation?: { ms: number; minPeak: number };
  /** Après ms : sortie sauf si gain ≥ keepAbove % (alors trailing de trail %). */
  timeBox?: { ms: number; keepAbove: number; trail: number };
}

export function policyOf(c: PolicyCfg): (m: Market) => NonNullable<import('../bot-e/trader').SessionAccount['exitPolicy']> {
  const maxHold = c.maxHoldMs ?? 10 * 60_000;
  return (m) => (p, now, px) => {
    const r = (px / p.entryPx - 1) * 100;
    const peak = (p.peakPx / p.entryPx - 1) * 100;
    const sold = p.initialTokens > 0 ? 1 - p.tokens / p.initialTokens : 0;
    const firstHit = !!c.levels?.length && sold >= c.levels[0]![1] - 0.01;
    const stop = firstHit && c.beAfterFirst !== undefined ? c.beAfterFirst : -c.sl;
    const all = (reason: string) => ({ fraction: 1, reason });
    if (r <= stop) return all(firstHit && c.beAfterFirst !== undefined ? `stop relevé ${r.toFixed(1)} %` : `SL ${r.toFixed(1)} %`);
    if (c.flowNet && m.stats(p.pool, now, c.flowNet.ms).net < -c.flowNet.sol) return all('flux vendeur');
    if (c.whaleSol !== undefined && m.window(p.pool, now, 5_000).some((t) => !t.isBuy && t.tc >= p.entryTc && t.sol >= c.whaleSol!)) return all('grosse vente');
    if (c.tp !== undefined && r >= c.tp) return all(`TP +${r.toFixed(1)} %`);
    for (const [pct, cum] of c.levels ?? [])
      if (r >= pct && sold < cum - 0.01) return { fraction: cum >= 0.999 ? 1 : (cum - sold) / (1 - sold), reason: `palier +${pct} %` };
    if (c.trail && peak >= (c.trailArm ?? 0) && px <= p.peakPx * (1 - c.trail / 100)) return all(`trailing (plus haut +${peak.toFixed(1)} %)`);
    const held = now - p.entryTc;
    if (c.stagnation && held >= c.stagnation.ms && peak < c.stagnation.minPeak) return all('stagnation');
    if (c.timeBox && held >= c.timeBox.ms) {
      if (r < c.timeBox.keepAbove && peak < c.timeBox.keepAbove) return all('fenêtre de rug');
      if (px <= p.peakPx * (1 - c.timeBox.trail / 100)) return all('trailing après fenêtre');
    }
    if (held >= maxHold) return all('durée max');
    return null;
  };
}

export const G4_EXIT: PolicyCfg = { sl: 5, timeBox: { ms: 280_000, keepAbove: 8, trail: 2 } };

// ─────────────────────────── compte test C+vendeurs-G4-E6 (03/12/2026 au soir) ───────────────────────────
/**
 * Étude Gemini, 4e tour (côté ENTRÉE, rejeu 25/11 → 02/12, 149 séances, sortie G4 pour tous) : exiger des achats nets
 * sur 60 s ≥ 2 % de la réserve SOL (au lieu de 1 % dans le filtre C). Normal : +108,0 SOL contre +103,0 pour G4, 7 jours
 * sur 8 ; +2 s de délai : +110,1 contre +91,5, 7/8, rugs 165 contre 195, pire séance −0,95 contre −1,50. Seuil fragile
 * (1,5 % : 106,0 ; 3 % : 94,9) : d'où le compte test. PRÉ-ENREGISTRÉ (PARAMETRES section 25). ARGENT FICTIF, hors
 * portefeuille (V4_CV_G4E6=on), jamais recopié par le réel.
 */
export const E6_NET_PCT = 2;
export function cVendeursG4E6(id = 'C+vendeurs-G4-E6'): StrategyDef {
  const g4 = cVendeursG4(id);
  const e6: [string, Check] = [
    `E6 : achats nets 60 s < ${E6_NET_PCT} % de la réserve`,
    (m, pool) => (m.book.netBuySol(pool, RULE_A.windowMs) < (E6_NET_PCT / 100) * reserveSol(m, pool) ? 'x' : null),
  ];
  return { ...g4, description: `${g4.description} ; entrée E6 : achats nets 60 s ≥ ${E6_NET_PCT} % de la réserve`, checks: [...g4.checks, e6], params: { ...g4.params, e6NetPct: E6_NET_PCT } };
}

export function cVendeursG4(id = 'C+vendeurs-G4'): StrategyDef {
  const base = cVariant(id, 'C+vendeurs, sortie G4 : SL 5, fenêtre 280 s (garde si ≥ +8 %, trailing 2 %), 10 min', [sellPressure(10_000, 1, 0.5)], 'expérimental');
  return { ...base, exit: { ...C_EXIT, name: 'G4 : SL 5 / fenêtre 280 s, garde ≥ +8 % / trailing 2 % / 10 min' }, policy: policyOf(G4_EXIT), params: { slPct: 5, windowSec: 280, keepAbovePct: 8, trailPct: 2 }, ownWitnessRng: true };
}

// ─────────────────────────── comptes test « LP brûlé » (09/12/2026 au soir) ───────────────────────────
/**
 * PARAMETRES section 31. Mesure du 09/12 : 99,8 % des entrées G4-E6 se font sur des pools « base-sol » créés à la main
 * par des créateurs en série qui gardent le LP (réel : 17 rugs sur 43 trades). Échantillon de 200 pools au hasard :
 * 100/100 pools « quote-sol » créés par le programme pump.fun (migration), LP brûlé ; 100/100 « base-sol » créés
 * par un wallet, tous vidés depuis. Le sens du pool (déjà connu, logs/pool-mints.jsonl) sert donc de filtre, sans
 * aucune requête de plus. Stratégies inchangées, entrée ET témoins du hasard limités aux pools « quote-sol ».
 * ARGENT FICTIF (V4_LPB=on), jamais recopié par le réel.
 */
let orientationOf: ((pool: string) => string | undefined) | undefined;
export function setOrientationLookup(f: ((pool: string) => string | undefined) | undefined): void {
  orientationOf = f;
}
const isLpBurnedPool = (pool: string): boolean => orientationOf?.(pool) === 'quote-sol';
export function lpBurned(def: StrategyDef): StrategyDef {
  const check: [string, Check] = ['LP brûlé : pool non migré de pump.fun (base-sol ou sens inconnu)', (_m, pool) => (isLpBurnedPool(pool) ? null : 'x')];
  return { ...def, description: `${def.description} ; pools pump.fun migrés seulement (LP brûlé)`, checks: [check, ...def.checks], eligible: (m, pool) => isLpBurnedPool(pool) && def.eligible(m, pool), ownWitnessRng: true };
}
export function lpBurnedAccounts(): StrategyDef[] {
  return [lpBurned(cVendeursG4E6('LPB-G4-E6')), lpBurned(cStrict('LPB-C-STRICT', C_STRICT_BASE))];
}
