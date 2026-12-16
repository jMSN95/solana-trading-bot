/**
 * GARDE M5 — protection contre les pertes et disjoncteur général. État gardé d'une séance à l'autre (même jour).
 *
 * Niveaux indépendants :
 *   - stop-loss adapté à la volatilité : k × σ(1 s) × √60, borné [3 % ; 8 %] (et mise réduite si stop × mise
 *     dépasse la perte max par position, voir capital.ts) ;
 *   - perte d'une stratégie dans la journée ≥ 1 % du capital → stratégie suspendue jusqu'au lendemain ;
 *   - perte globale de la journée ≥ 3 % → aucune entrée jusqu'au lendemain ;
 *   - série de pertes → mise réduite (capital.ts) et pause (règles du compte) ;
 *   - stratégie dégradée (8 derniers trades : PF < 0,7 et espérance < 0) → suspendue 60 min ;
 *   - 2 pertes en 60 min sur des tokens « similaires » (même créateur, ou même profil liquidité / âge) → profil bloqué 2 h.
 * Toutes les durées sont en temps chaîne (slot × 400 ms), continu d'une séance à l'autre.
 *
 * Disjoncteur en 5 étapes (voir Garde.breakerTick) : 1. bloquer les entrées ; 2. lister les positions exposées ;
 * 3. évaluer leur liquidité de sortie réelle ; 4. protéger le capital (sortie prioritaire des plus exposées, stop au
 * seuil de rentabilité pour les autres) ; 5. reprise seulement quand flux, marché et pertes sont redevenus sains.
 */
import { GARDE, type GardeParams } from './config';

export interface GuardState {
  realized: number;
  byTag: Record<string, number>;
  tagHist: Record<string, number[]>;
  tagSuspendedUntil: Record<string, number>;
  similar: Array<{ key: string; tc: number }>;
  blockedKeys: Record<string, number>;
  lossTimes: number[];
  lossRun: number;
  peakEquity: number;
  breaker: BreakerState;
}

export interface BreakerState {
  tripped: boolean;
  trippedAt: number;
  reason: string;
  resumedAt: number;
  badFeedSince: number | null;
  goodFeedSince: number | null;
}

export const newGuardState = (): GuardState => ({
  realized: 0,
  byTag: {},
  tagHist: {},
  tagSuspendedUntil: {},
  similar: [],
  blockedKeys: {},
  lossTimes: [],
  lossRun: 0,
  peakEquity: 0,
  breaker: { tripped: false, trippedAt: 0, reason: '', resumedAt: -Infinity, badFeedSince: null, goodFeedSince: null },
});

export function volatilityStopPct(volPct: number, p: GardeParams = GARDE): number {
  const L = p.losses;
  if (!Number.isFinite(volPct) || volPct <= 0) return 5;
  return Math.min(L.slMaxPct, Math.max(L.slMinPct, L.slVolK * volPct * Math.sqrt(60)));
}

/** Profit factor (gains / pertes) ; Infinity sans perte, 0 sans gain. */
export function profitFactor(pnls: number[]): number {
  const g = pnls.filter((x) => x > 0).reduce((a, x) => a + x, 0);
  const l = -pnls.filter((x) => x < 0).reduce((a, x) => a + x, 0);
  return l > 0 ? g / l : g > 0 ? Number.POSITIVE_INFINITY : 0;
}

export class LossGuard {
  constructor(
    readonly capital: number,
    readonly st: GuardState = newGuardState(),
    readonly p: GardeParams = GARDE,
  ) {}

  /** Refus lié aux pertes passées (null = permis). `tag` = stratégie, `key` = profil de token. */
  entryVeto(tag: string, key: string, now: number): string | null {
    const L = this.p.losses;
    if (this.st.realized <= -(this.capital * L.dayLossPct) / 100) return `perte journalière ≥ ${L.dayLossPct} % : plus d'entrée aujourd'hui`;
    if ((this.st.byTag[tag] ?? 0) <= -(this.capital * L.strategyDayLossPct) / 100) return `stratégie ${tag} : perte du jour ≥ ${L.strategyDayLossPct} %`;
    if (now < (this.st.tagSuspendedUntil[tag] ?? -Infinity)) return `stratégie ${tag} dégradée : suspendue`;
    if (now < (this.st.blockedKeys[key] ?? -Infinity)) return 'profil de token bloqué (pertes répétées sur des tokens similaires)';
    return null;
  }

  onTrade(pnl: number, tag: string, key: string, now: number): string[] {
    const L = this.p.losses;
    const events: string[] = [];
    this.st.realized += pnl;
    this.st.byTag[tag] = (this.st.byTag[tag] ?? 0) + pnl;
    const h = [...(this.st.tagHist[tag] ?? []), pnl].slice(-L.degradedN);
    this.st.tagHist[tag] = h;
    this.st.lossRun = pnl < 0 ? this.st.lossRun + 1 : 0;
    if (h.length >= L.degradedN && profitFactor(h) < L.degradedPF && h.reduce((a, x) => a + x, 0) < 0) {
      this.st.tagSuspendedUntil[tag] = now + L.degradedPauseMs;
      this.st.tagHist[tag] = [];
      events.push(`stratégie ${tag} dégradée (PF < ${L.degradedPF}, espérance < 0 sur ${L.degradedN} trades) : suspendue ${L.degradedPauseMs / 60_000} min`);
    }
    if (pnl < 0) {
      this.st.lossTimes = [...this.st.lossTimes.filter((t) => t >= now - 3600_000), now];
      this.st.similar = [...this.st.similar.filter((x) => x.tc >= now - L.similarWindowMs), { key, tc: now }];
      if (this.st.similar.filter((x) => x.key === key).length >= L.similarLosses) {
        this.st.blockedKeys[key] = now + L.similarBlockMs;
        events.push(`profil « ${key} » bloqué ${L.similarBlockMs / 3600_000} h (${L.similarLosses} pertes en ${L.similarWindowMs / 60_000} min)`);
      }
    }
    if (this.st.realized <= -(this.capital * L.dayLossPct) / 100) events.push(`perte journalière ≥ ${L.dayLossPct} % atteinte`);
    if ((this.st.byTag[tag] ?? 0) <= -(this.capital * L.strategyDayLossPct) / 100) events.push(`stratégie ${tag} : perte du jour ≥ ${L.strategyDayLossPct} %, suspendue jusqu'au lendemain`);
    return events;
  }
}

export interface BreakerInput {
  now: number;
  /** Réalisé du jour + latent de la séance (SOL). */
  equity: number;
  feedOk: boolean;
  /** Effondrements de pools (retrait ≥ 30 % ou −50 %) vus dans la fenêtre. */
  collapses: number;
}

/** Étapes 1 (déclenchement) et 5 (reprise) du disjoncteur ; les étapes 2–4 agissent sur les positions (garde.ts). */
export class CircuitBreaker {
  constructor(
    readonly capital: number,
    readonly g: GuardState,
    readonly p: GardeParams = GARDE,
  ) {}

  get tripped(): boolean {
    return this.g.breaker.tripped;
  }

  /** Raison du déclenchement, ou null. Ne fait rien si déjà déclenché. */
  check(i: BreakerInput): string | null {
    const B = this.p.breaker;
    const b = this.g.breaker;
    if (i.feedOk) {
      b.badFeedSince = null;
      b.goodFeedSince ??= i.now;
    } else {
      b.goodFeedSince = null;
      b.badFeedSince ??= i.now;
    }
    this.g.peakEquity = Math.max(this.g.peakEquity, i.equity);
    if (b.tripped) return null;
    const dd = this.g.peakEquity - i.equity;
    const why =
      dd >= (this.capital * B.drawdownPct) / 100
        ? `repli de ${dd.toFixed(4)} SOL depuis le plus haut (≥ ${B.drawdownPct} %)`
        : i.collapses >= B.rugEvents
          ? `${i.collapses} pools effondrés en ${B.rugWindowMs / 60_000} min (marché dangereux)`
          : b.badFeedSince !== null && i.now - b.badFeedSince >= B.badFeedMs
            ? `flux de mauvaise qualité depuis ${((i.now - b.badFeedSince) / 1000).toFixed(0)} s`
            : this.g.lossTimes.filter((t) => t >= i.now - B.lossBurstMs).length >= B.lossBurst
              ? `${B.lossBurst} pertes en ${B.lossBurstMs / 60_000} min`
              : null;
    if (why) {
      b.tripped = true;
      b.trippedAt = i.now;
      b.reason = why;
    }
    return why;
  }

  /** Étape 5 : null tant que la reprise n'est pas permise, sinon le motif de la reprise. */
  resume(i: BreakerInput, openPositions: number): string | null {
    const B = this.p.breaker;
    const b = this.g.breaker;
    if (!b.tripped) return null;
    const ok =
      i.now - b.trippedAt >= B.minPauseMs &&
      b.goodFeedSince !== null &&
      i.now - b.goodFeedSince >= B.healthyFeedMs &&
      i.collapses < B.rugEvents &&
      openPositions === 0 &&
      !this.g.lossTimes.some((t) => t > b.trippedAt) &&
      this.g.realized > -(this.capital * this.p.losses.dayLossPct) / 100;
    if (!ok) return null;
    b.tripped = false;
    b.resumedAt = i.now;
    this.g.peakEquity = i.equity; // nouveau plus haut de référence après la reprise
    return `reprise : pause ≥ ${B.minPauseMs / 60_000} min, flux sain ≥ ${B.healthyFeedMs / 60_000} min, marché calme, plus de position exposée, aucune nouvelle perte`;
  }
}
