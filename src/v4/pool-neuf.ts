/**
 * Compte TEST « PN-30 » (pool neuf, 10/12/2026, PARAMETRES section 35) — ARGENT FICTIF, recopiable par le réel via LIVE_ACCOUNT.
 *
 * Règle (étude hors ligne du 10/12, swap par swap, sans aucun filtre sur l'avenir, pools vidés compris) :
 *  1. le pool pump.fun vient de migrer (sens « quote-sol », vu pour la première fois dans cette séance hors échauffement) ;
 *  2. sa 1re ou 2e minute calendaire (heure des blocs) compte au moins 20 achats ;
 *  3. à la clôture de cette minute : réserve entre 20 et 80 SOL, et SOL vendus depuis le début ≤ 52,74 % des SOL achetés ;
 *  4. achat au premier swap du pool après la clôture ; vente à +30 % net, ou à −50 % net, ou 30 minutes RÉELLES après l'entrée.
 * Étude (0,1 SOL, vrais frais du pool 1,15-1,25 %, frais fixes, achat et ventes 2 s après la décision) :
 *  - choix 24/11-04/12 : 545 trades, +5,6 %/trade ; test 05-09/12 : 272 trades, +4,3 % ; données vierges 09/12 21h →
 *    10/12 13h : 23 trades, +10,9 % ; 11 jours positifs sur 16 ; IC 90 % (bootstrap par jour) +1,3 à +8,7 %.
 *  - 74 % de trades gagnants, mais 13 % perdent tout (pool vidé en quelques secondes) : la règle vit de la fréquence des
 *    petits gains ; une vague de rugs peut effacer une journée.
 *  - Seuil de 52,74 % = tertile de la période de choix ; le reste de la règle n'a pas été optimisé. Jamais testé en fictif
 *    direct ni en réel. Les séances d'une heure ferment tout à l'heure pleine : une entrée après hh:30 dure moins de 30 min
 *    (étude à 15 min : +4,7 %/trade).
 *
 * Horloge : durées en temps RÉEL (heure des blocs, `chainTs`), pas en temps chaîne du code (slot × 400 ms).
 */
import type { Swap } from '../2-parser/pumpswap';
import type { Pos } from '../bot-e/trader';
import type { ExitParams, SessionParams } from '../bot-e/params';
import type { StrategyDef } from './strategies';

export const PN = {
  minBuys: 20,
  /** La minute du signal doit être la 1re (0) ou la 2e (1) minute du pool. */
  maxSignalMinute: 1,
  minQuoteSol: 20,
  maxQuoteSol: 80,
  /** SOL vendus / SOL achetés depuis le début du pool, à la clôture de la minute du signal. */
  maxSellRatio: 0.5274,
  /** Fenêtre pour entrer après la clôture ; au-delà, le signal est abandonné. */
  entryWindowMs: 60_000,
  /** Gains et pertes NETS visés ; `costPad` convertit en prix (frais du pool ≈ 1,25 % à l'achat et à la vente). */
  takeProfitNet: 1.3,
  stopLossNet: 0.5,
  costPad: 1.025,
  maxHoldRealMs: 30 * 60_000,
  warmupMs: 3 * 60_000,
  noEntryFromMinute: 55,
  size: 0.1,
  maxOpen: 8,
} as const;

type PoolState = {
  firstMin: number;
  fresh: boolean;
  buys: Map<number, number>;
  /** SOL achetés / vendus depuis la première vue (lamports). */
  buyLamports: number;
  sellLamports: number;
  /** Réserve SOL APRÈS le dernier swap vu (lamports). */
  quoteAfter: number;
  signalMin?: number;
  /** État figé à la clôture de la minute du signal. */
  snap?: { quoteSol: number; sellRatio: number; topShare: number; smallShare: number; sellsInMinute: number; sigma: number };
  /** PN30z : log du dernier prix (réserve virtuelle comprise) et somme des carrés des variations depuis la première vue. */
  lastLogPx?: number;
  sumR2: number;
  /** Ventes par minute calendaire (minutes 0-1 du pool seulement), relevées dans l'instantané (sellsInMinute). */
  sells: Map<number, number>;
  /** PN-30-A : SOL achetés par portefeuille, nombre d'achats et d'achats < 0,01 SOL depuis la première vue. */
  buyers: Map<string, number>;
  nBuys: number;
  nSmall: number;
  lastReal: number;
  done: boolean;
};

export interface PoolNeufOptions {
  orientation?: (pool: string) => string | undefined;
  knownBefore?: (pool: string) => boolean;
  /** Réserve virtuelle d'un pool (lamports) quand le swap ne la porte pas (rejeu) ; 0 si inconnue. */
  vq?: (pool: string) => number | undefined;
  /** 11/12 : minute à partir de laquelle on n'entre plus (défaut PN.noEntryFromMinute ; 58 quand les positions passent à la séance suivante). */
  noEntryFromMinute?: number;
}

export class PoolNeufWatch {
  private readonly pools = new Map<string, PoolState>();
  private readonly old = new Set<string>();
  private sinceClean = 0;
  realNow = 0;
  private startReal = 0;
  readonly counts = { pools: 0, ignoredWarmup: 0, ignoredKnown: 0, signals: 0, refusedQuote: 0, refusedSells: 0, entries: 0, late: 0 };

  constructor(readonly o: PoolNeufOptions = {}) {}

  observe(s: Swap): void {
    const t = s.chainTs;
    if (!(t > 0)) return;
    if (!this.startReal) this.startReal = t;
    if (t > this.realNow) this.realNow = t;
    const min = Math.floor(t / 60_000);
    if (++this.sinceClean >= 5000) this.clean();
    if (this.old.has(s.pool)) return;
    let st = this.pools.get(s.pool);
    if (!st) {
      const warm = t - this.startReal < PN.warmupMs;
      const known = !warm && (this.o.knownBefore?.(s.pool) ?? false);
      st = { firstMin: min, fresh: !warm && !known, buys: new Map(), sells: new Map(), buyers: new Map(), nBuys: 0, nSmall: 0, sumR2: 0, buyLamports: 0, sellLamports: 0, quoteAfter: s.poolQuote, lastReal: t, done: false };
      this.pools.set(s.pool, st);
      this.counts.pools++;
      if (warm) this.counts.ignoredWarmup++;
      else if (known) this.counts.ignoredKnown++;
    }
    st.lastReal = t;
    if (!st.fresh || st.done) return;
    // clôture de la minute du signal : l'état d'avant ce swap est celui de la fin de la minute
    if (st.signalMin !== undefined && !st.snap && min > st.signalMin) {
      const top = st.buyers.size ? Math.max(...st.buyers.values()) : 0;
      st.snap = {
        quoteSol: st.quoteAfter / 1e9,
        sellRatio: st.buyLamports > 0 ? st.sellLamports / st.buyLamports : Number.POSITIVE_INFINITY,
        topShare: st.buyLamports > 0 ? top / st.buyLamports : 1,
        smallShare: st.nBuys > 0 ? st.nSmall / st.nBuys : 0,
        sellsInMinute: st.sells.get(st.signalMin) ?? 0,
        sigma: Math.sqrt(st.sumR2 / Math.max(1, st.signalMin + 1 - st.firstMin)),
      };
      st.sells.clear();
      st.buyers.clear();
    }
    if (s.isBuy) {
      st.buyLamports += s.quote;
      if (!st.snap) {
        st.buyers.set(s.user, (st.buyers.get(s.user) ?? 0) + s.quote);
        st.nBuys++;
        if (s.quote < 0.01e9) st.nSmall++;
      }
    } else {
      st.sellLamports += s.quote;
      if (!st.snap && min - st.firstMin <= PN.maxSignalMinute) st.sells.set(min, (st.sells.get(min) ?? 0) + 1);
    }
    st.quoteAfter = s.isBuy ? s.poolQuote + s.quote : s.poolQuote - s.quote;
    if (!st.snap) {
      // PN30z : volatilité réalisée du prix (réserve virtuelle comprise) depuis la première vue
      const baseAfter = s.isBuy ? s.poolBase - s.base : s.poolBase + s.base;
      const q = st.quoteAfter + (s.vq ?? this.o.vq?.(s.pool) ?? 0);
      if (baseAfter > 0 && q > 0) {
        const lp = Math.log(q / baseAfter);
        if (st.lastLogPx !== undefined) st.sumR2 += (lp - st.lastLogPx) ** 2;
        st.lastLogPx = lp;
      }
    }
    if (st.signalMin !== undefined) return;
    if (min - st.firstMin > PN.maxSignalMinute) {
      st.done = true;
      st.buys.clear();
      st.sells.clear();
      return;
    }
    if (!s.isBuy) return;
    const n = (st.buys.get(min) ?? 0) + 1;
    st.buys.set(min, n);
    if (n >= PN.minBuys) {
      st.signalMin = min;
      this.counts.signals++;
    }
  }

  /** Vrai une seule fois par pool : premier swap après la clôture de la minute du signal, si les conditions tiennent. */
  due(pool: string): boolean {
    const st = this.pools.get(pool);
    if (!st || st.done || st.signalMin === undefined || !st.snap) return false;
    st.done = true;
    const at = (st.signalMin + 1) * 60_000;
    if (st.lastReal >= at + PN.entryWindowMs) {
      this.counts.late++;
      return false;
    }
    if (!(st.snap.quoteSol > PN.minQuoteSol && st.snap.quoteSol <= PN.maxQuoteSol)) {
      this.counts.refusedQuote++;
      return false;
    }
    if (!(st.snap.sellRatio <= PN.maxSellRatio)) {
      this.counts.refusedSells++;
      return false;
    }
    this.counts.entries++;
    return true;
  }

  /** État figé à la clôture de la minute du signal (PN-30-A : mise). */
  snapshot(pool: string): PoolState['snap'] {
    return this.pools.get(pool)?.snap;
  }

  young(pool: string): boolean {
    const st = this.pools.get(pool);
    return !!st && st.fresh && this.realNow - st.firstMin * 60_000 < 3 * 60_000;
  }

  isQuoteSol(pool: string): boolean {
    return this.o.orientation?.(pool) === 'quote-sol';
  }

  /**
   * 11/12 : la séance d'une heure tourne encore 2-3 s après l'heure pleine (arrêt, bilan). Un signal tombé dans la
   * dernière minute donnait un achat à hh:00:00, revendu aussitôt « fin de session » (frais d'un aller-retour pour
   * rien ; vu en ombre le 10/12 à minuit). Heure de la séance = heure de la première vue + 30 min (robuste à un premier
   * swap daté de la fin de l'heure précédente).
   */
  sessionOver(): boolean {
    return this.startReal > 0 && Math.floor(this.realNow / 3_600_000) > Math.floor((this.startReal + 30 * 60_000) / 3_600_000);
  }

  minuteOfHour(): number {
    return Math.floor(this.realNow / 60_000) % 60;
  }

  private clean(): void {
    this.sinceClean = 0;
    for (const [p, st] of this.pools)
      if ((st.done || !st.fresh || Math.floor(this.realNow / 60_000) - st.firstMin > PN.maxSignalMinute + 3) && this.realNow - st.lastReal > 2 * 60_000) {
        this.pools.delete(p);
        this.old.add(p);
      }
  }

  get tracked(): number {
    return this.pools.size;
  }
}

/**
 * Heure réelle d'entrée d'une position : relevée à sa première vue et écrite dans la position (11/12 : elle passe ainsi à
 * la séance suivante avec la position, et la durée max de 30 min compte depuis l'achat, pas depuis la reprise).
 */
export function entryReal(p: Readonly<Pos>, w: PoolNeufWatch): number {
  const q = p as Pos;
  if (q.entryReal === undefined && w.realNow > 0) q.entryReal = w.realNow;
  return q.entryReal ?? w.realNow;
}

/** Sortie PN-30 : +30 % net, −50 % net ou 30 minutes réelles. L'instant d'entrée est relevé à la première vue de la position. */
export function poolNeufExit(w: PoolNeufWatch): NonNullable<StrategyDef['policy']> {
  return () => (p: Readonly<Pos>, _now: number, px: number) => {
    const at = entryReal(p, w);
    if (px >= p.entryPx * PN.takeProfitNet * PN.costPad) return { fraction: 1, reason: 'TP +30 % net' };
    if (px <= p.entryPx * PN.stopLossNet * PN.costPad) return { fraction: 1, reason: 'stop −50 % net' };
    if (w.realNow - at >= PN.maxHoldRealMs) return { fraction: 1, reason: 'durée max (30 min réelles)' };
    return null;
  };
}

const PN_EXIT: ExitParams = { name: '+30 % / −50 % net ou 30 min réelles', stopLossPct: 100, partialPct: 0, partialFraction: 0, takeProfitPct: 0, trailArmPct: 0, trailPct: 0, maxHoldMs: Number.POSITIVE_INFINITY };
const PN_ACCOUNT: SessionParams = {
  startSol: 10,
  targetPct: Number.POSITIVE_INFINITY,
  stopPct: 20,
  maxOpen: PN.maxOpen,
  riskPerTradePct: 100,
  maxPositionPct: (PN.size / 10) * 100,
  lossStreak: Number.POSITIVE_INFINITY,
  pauseMs: 0,
  poolCooldownMs: 60 * 60_000,
  maxEntrySlippagePct: 10,
  maxExitSlippagePct: 30,
};

export function poolNeuf30(w: PoolNeufWatch, id = 'PN-30'): StrategyDef {
  return {
    id,
    role: 'expérimental',
    description: `pool pump.fun migré, ≥ ${PN.minBuys} achats dans sa 1re ou 2e minute, réserve ${PN.minQuoteSol}-${PN.maxQuoteSol} SOL, ventes ≤ ${Math.round(PN.maxSellRatio * 1000) / 10} % des achats → achat à la clôture, vente +30 % / −50 % net ou 30 min réelles, mise ${PN.size} SOL`,
    observe: (s) => w.observe(s),
    trigger: (_m, pool) => w.due(pool),
    checks: [
      ['pool non migré de pump.fun (base-sol ou sens inconnu)', (_m, pool) => (w.isQuoteSol(pool) ? null : 'x')],
      [`fin d'heure (à partir de hh:${w.o.noEntryFromMinute ?? PN.noEntryFromMinute})`, () => (w.minuteOfHour() >= (w.o.noEntryFromMinute ?? PN.noEntryFromMinute) ? 'x' : null)],
      ['séance terminée (heure pleine passée)', () => (w.sessionOver() ? 'x' : null)],
    ],
    exit: PN_EXIT,
    session: PN_ACCOUNT,
    size: PN.size,
    eligible: (_m, pool) => w.young(pool) && w.isQuoteSol(pool),
    params: { minBuys: PN.minBuys, maxSellRatio: PN.maxSellRatio, takeProfitNet: PN.takeProfitNet, stopLossNet: PN.stopLossNet, maxHoldMin: PN.maxHoldRealMs / 60_000, size: PN.size, maxOpen: PN.maxOpen },
    ownWitnessRng: true,
    carry: true,
    policy: poolNeufExit(w),
  };
}

/**
 * Variante « PN-30-A » (10/12, PARAMETRES section 36) — ARGENT FICTIF. Même entrée que PN-30, deux ajouts trouvés par
 * l'étude du 10/12 (idées de Gemini, testées avec 10 autres) :
 *  - sortie : une fois +20 % net atteint, le stop remonte à +1,5 % net (point mort, frais couverts) ;
 *  - mise : 0,05 SOL au lieu de 0,1 si le plus gros acheteur pèse > 35 % des SOL achetés ou si moins de 10 % des achats
 *    font moins de 0,01 SOL (à la clôture de la minute du signal).
 * Étude : choix +6,0 %/SOL misé (base +5,5), test +5,8 (base +4,6), meilleure 10 jours sur 16, IC 90 % de l'écart par
 * jour +0,1 à +2,2 pts : à la limite du bruit, choisie parmi ~12 essais.
 */
export const PNA = { armNet: 1.2, floorNet: 1.015, maxTopShare: 0.35, minSmallShare: 0.1, smallSize: 0.05 } as const;

export function pnaSize(snap: PoolState['snap']): number {
  if (!snap) return PN.size;
  return snap.topShare > PNA.maxTopShare || snap.smallShare < PNA.minSmallShare ? PNA.smallSize : PN.size;
}

export function poolNeufExitA(w: PoolNeufWatch): NonNullable<StrategyDef['policy']> {
  // 11/12 : « +20 % déjà atteint » lu sur le plus haut de la position (peakPx, tenu par le compte avant chaque appel) : même
  // règle qu'avant, mais l'information passe à la séance suivante avec la position
  return () => (p: Readonly<Pos>, _now: number, px: number) => {
    const at = entryReal(p, w);
    if (px >= p.entryPx * PN.takeProfitNet * PN.costPad) return { fraction: 1, reason: 'TP +30 % net' };
    const armed = Math.max(p.peakPx, px) >= p.entryPx * PNA.armNet * PN.costPad;
    if (armed && px <= p.entryPx * PNA.floorNet * PN.costPad) return { fraction: 1, reason: 'point mort après +20 %' };
    if (px <= p.entryPx * PN.stopLossNet * PN.costPad) return { fraction: 1, reason: 'stop −50 % net' };
    if (w.realNow - at >= PN.maxHoldRealMs) return { fraction: 1, reason: 'durée max (30 min réelles)' };
    return null;
  };
}

/** PN-30-A : utiliser un PoolNeufWatch À PART (due() ne répond vrai qu'une fois par pool). */
export function poolNeuf30A(w: PoolNeufWatch, id = 'PN-30-A'): StrategyDef {
  const base = poolNeuf30(w, id);
  return {
    ...base,
    description: `${base.description.replace(/, mise .*$/, '')} ; stop remonté à +1,5 % net après +20 % ; mise ${PN.size} SOL, ${PNA.smallSize} si gros acheteur > 35 % ou petits achats < 10 %`,
    exit: { ...base.exit, name: '+30 % / −50 % net, stop au point mort après +20 %, ou 30 min réelles' },
    sizeFor: (_m, pool) => pnaSize(w.snapshot(pool)),
    policy: poolNeufExitA(w),
    params: { ...base.params, armNet: PNA.armNet, floorNet: PNA.floorNet, maxTopShare: PNA.maxTopShare, minSmallShare: PNA.minSmallShare, smallSize: PNA.smallSize },
  };
}


/**
 * Comptes test « -H » (12/12, PARAMETRES section 41) — ARGENT FICTIF. Même stratégie, deux limites en plus :
 *  - F1 : aucune entrée de 8h à 12h ni de 20h à 24h, heure de Paris (choisi sur les jours 03-07/12 du rejeu corrigé ;
 *    confirmé sur 08-10/12 et sur le direct du 11/12, mais n petit : à prouver en direct) ;
 *  - F2 : glissement d'entrée ≤ 3 %, comme le réel (le fictif PN acceptait jusqu'à 10 %).
 */
export const PNH = { offHours: [[8, 12], [20, 24]] as ReadonlyArray<readonly [number, number]>, maxEntrySlippagePct: 3 } as const;

// formatToParts : en fr-FR, format() donne « 08 h » (Number → NaN, le filtre ne bloquerait jamais rien)
const PARIS_HOUR = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Paris' });

/** Heure de Paris (0-23) d'un instant en ms. Pure (testée). */
export function parisHour(ms: number): number {
  return Number(PARIS_HOUR.formatToParts(ms).find((x) => x.type === 'hour')?.value ?? NaN);
}

/** true si l'heure de Paris tombe dans une tranche exclue de la section 41. Pure (testée). */
export function offHour(h: number): boolean {
  return PNH.offHours.some(([a, b]) => h >= a && h < b);
}

/** Ajoute F1 et F2 (section 41) à une stratégie PN ; `w` = la surveillance PROPRE de ce compte. */
export function withHoursFilter(def: StrategyDef, w: PoolNeufWatch): StrategyDef {
  return {
    ...def,
    description: `${def.description} ; §41 : pas d'entrée de 8h à 12h ni de 20h à 24h (Paris), glissement d'entrée ≤ ${PNH.maxEntrySlippagePct} %`,
    checks: [...def.checks, ['heure exclue (8h-12h ou 20h-24h, Paris)', () => (w.realNow > 0 && offHour(parisHour(w.realNow)) ? 'x' : null)]],
    session: { ...def.session, maxEntrySlippagePct: PNH.maxEntrySlippagePct },
    params: { ...def.params, maxEntrySlippagePct: PNH.maxEntrySlippagePct },
  };
}
