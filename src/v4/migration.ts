/**
 * Compte TEST « MIG-X5 » (10/12/2026, PARAMETRES section 34) — ARGENT FICTIF, recopiable par le réel via LIVE_ACCOUNT.
 *
 * Règle (étude hors ligne du 10/12 sur 16 jours de swaps bruts, 24/11 → 09/12, pools pump.fun migrés « quote-sol ») :
 *  1. le pool vient d'apparaître (vu pour la première fois il y a moins de 2 minutes, toutes séances confondues) ;
 *  2. une minute calendaire (heure des blocs) compte au moins 20 achats, et c'est la 1re ou la 2e minute du pool ;
 *  3. on achète à la clôture de la minute SUIVANTE (premier swap du pool après cette clôture) ;
 *  4. on vend quand le prix atteint ×5, sinon au prix du marché 15 minutes (réelles) après l'entrée. Pas de stop-loss.
 * Rejeu : 2 900 trades, +8,4 %/trade net (frais du pool, impact 0,5 SOL, 0,8 % de frais Solana), +9,3 % / +7,4 % sur
 * chaque moitié, 14 jours positifs sur 16. MAIS : médiane −2 %, gains portés par 2 % de trades à ×5, filtre d'âge
 * choisi APRÈS avoir vu les données, jamais testé en fictif ni en réel. 3 minutes de retard → ~+3 %, 5 min → négatif.
 *
 * Horloge : TOUTES les durées de ce module sont en temps RÉEL, lu dans l'heure des blocs (`chainTs`, précision 1 s),
 * et non dans le temps chaîne du code (slot × 400 ms, en réalité ~214 ms par slot : « 15 min » y vaudrait 8 min).
 *
 * Garde-fous propres au direct (séances d'une heure, processus relancé à chaque heure) :
 *  - échauffement de 3 min au début de chaque séance : un pool vu dans ces 3 minutes peut être ancien, il est ignoré ;
 *  - un pool déjà connu d'une séance précédente (V4_DIR/pool-age.jsonl, si disponible) n'est jamais « nouveau » ;
 *  - pas d'entrée dans les 5 dernières minutes de l'heure (la séance vendrait tout de suite à la fin) ;
 *  - pools pump.fun migrés seulement (sens « quote-sol », LP brûlé) ; sens inconnu = refus ;
 *  - une seule entrée par pool, jamais d'entrée en retard (plus d'une minute après l'instant prévu).
 */
import type { Swap } from '../2-parser/pumpswap';
import type { Pos } from '../bot-e/trader';
import type { ExitParams, SessionParams } from '../bot-e/params';
import type { StrategyDef } from './strategies';

export const MIG = {
  /** Achats dans une minute calendaire pour déclencher. */
  minBuys: 20,
  /** La minute du signal doit être la 1re (0) ou la 2e (1) minute du pool. */
  maxSignalMinute: 1,
  /** Délai d'entrée après le DÉBUT de la minute du signal : clôture de la minute suivante = 2 min. */
  entryAfterMs: 2 * 60_000,
  /** Fenêtre pour entrer après l'instant prévu ; au-delà, le signal est abandonné (jamais d'entrée en retard). */
  entryWindowMs: 60_000,
  /** Prix visé : ×5 (net de frais dans l'étude ; +1 % de marge ici pour les frais du pool). */
  tpMultiple: 5,
  tpCostPad: 1.01,
  /** Durée max de détention, en temps réel. */
  maxHoldRealMs: 15 * 60_000,
  /** Début de séance : pools vus dans ces premières minutes ignorés (ils peuvent être anciens). */
  warmupMs: 3 * 60_000,
  /** Pas d'entrée à partir de hh:55 (heure des blocs, UTC : les séances sont calées sur les heures pleines). */
  noEntryFromMinute: 55,
  /** Compte de recherche : mise de l'étude, positions simultanées. */
  size: 0.5,
  maxOpen: 8,
} as const;

type PoolState = {
  /** Minute calendaire (heure des blocs) de la première apparition. */
  firstMin: number;
  /** false : pool trop ancien ou vu pendant l'échauffement, jamais candidat. */
  fresh: boolean;
  buys: Map<number, number>;
  signalMin?: number;
  /** Instant réel de la dernière vue du pool. */
  lastReal: number;
  /** Signal déjà consommé (entrée tentée ou abandonnée). */
  done: boolean;
};

export interface MigrationWatchOptions {
  /** Sens du pool (logs/pool-mints) : seuls les « quote-sol » (pump.fun migrés) sont candidats. */
  orientation?: (pool: string) => string | undefined;
  /** true si le pool était déjà connu AVANT cette séance (âge des pools toutes séances). */
  knownBefore?: (pool: string) => boolean;
}

/** Mesures du compte MIG-X5, tenues sur l'heure des blocs. Une instance par séance. */
export class MigrationWatch {
  private readonly pools = new Map<string, PoolState>();
  /** Pools déjà vus dont le suivi est terminé (gardés comme simples noms, pour ne jamais les revoir « nouveaux »). */
  private readonly old = new Set<string>();
  private sinceClean = 0;
  /** Instant réel le plus récent (heure des blocs, ms). */
  realNow = 0;
  private startReal = 0;
  /** Compteurs de séance (bilan). */
  readonly counts = { pools: 0, ignoredWarmup: 0, ignoredKnown: 0, signals: 0, late: 0 };

  constructor(readonly o: MigrationWatchOptions = {}) {}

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
      const warm = t - this.startReal < MIG.warmupMs;
      const known = !warm && (this.o.knownBefore?.(s.pool) ?? false);
      st = { firstMin: min, fresh: !warm && !known, buys: new Map(), lastReal: t, done: false };
      this.pools.set(s.pool, st);
      this.counts.pools++;
      if (warm) this.counts.ignoredWarmup++;
      else if (known) this.counts.ignoredKnown++;
    }
    st.lastReal = t;
    if (!st.fresh || st.done || st.signalMin !== undefined) return;
    if (min - st.firstMin > MIG.maxSignalMinute) {
      st.done = true; // plus de signal possible : le pool n'est plus suivi
      st.buys.clear();
      return;
    }
    if (!s.isBuy) return;
    const n = (st.buys.get(min) ?? 0) + 1;
    st.buys.set(min, n);
    if (n >= MIG.minBuys) {
      st.signalMin = min;
      this.counts.signals++;
    }
  }

  /** Vrai une seule fois par pool : premier swap après la clôture de la minute suivant le signal. */
  due(pool: string): boolean {
    const st = this.pools.get(pool);
    if (!st || st.done || st.signalMin === undefined) return false;
    const at = st.signalMin * 60_000 + MIG.entryAfterMs;
    if (st.lastReal < at) return false;
    st.done = true;
    if (st.lastReal >= at + MIG.entryWindowMs) {
      this.counts.late++;
      return false;
    }
    return true;
  }

  /** Pool candidat pour les témoins du hasard : apparu dans cette séance hors échauffement, il y a moins de 3 min. */
  young(pool: string): boolean {
    const st = this.pools.get(pool);
    return !!st && st.fresh && this.realNow - st.firstMin * 60_000 < 3 * 60_000;
  }

  isQuoteSol(pool: string): boolean {
    return this.o.orientation?.(pool) === 'quote-sol';
  }

  /** Minute de l'heure (0-59) de l'instant réel courant. */
  minuteOfHour(): number {
    return Math.floor(this.realNow / 60_000) % 60;
  }

  /** Les pools sans signal possible deviennent de simples noms (mémoire bornée pendant une vague de pools). */
  private clean(): void {
    this.sinceClean = 0;
    for (const [p, st] of this.pools)
      if ((st.done || !st.fresh || Math.floor(this.realNow / 60_000) - st.firstMin > MIG.maxSignalMinute + 3) && this.realNow - st.lastReal > 2 * 60_000) {
        this.pools.delete(p);
        this.old.add(p);
      }
  }

  get tracked(): number {
    return this.pools.size;
  }
}

/**
 * Sortie MIG-X5 : ×5 ou 15 minutes RÉELLES. L'instant réel d'entrée est relevé la première fois que la position est vue
 * (au plus une seconde après l'achat simulé), pour le compte, ses témoins et son jumeau.
 */
export function migrationExit(w: MigrationWatch): NonNullable<StrategyDef['policy']> {
  return () => {
    const seen = new WeakMap<object, number>();
    return (p: Readonly<Pos>, _now: number, px: number) => {
      if (!seen.has(p)) seen.set(p, w.realNow);
      if (px >= p.entryPx * MIG.tpMultiple * MIG.tpCostPad) return { fraction: 1, reason: `TP ×${MIG.tpMultiple}` };
      if (w.realNow - (seen.get(p) ?? w.realNow) >= MIG.maxHoldRealMs) return { fraction: 1, reason: 'durée max (15 min réelles)' };
      return null;
    };
  };
}

const MIG_EXIT: ExitParams = { name: '×5 ou 15 min réelles, sans stop-loss', stopLossPct: 100, partialPct: 0, partialFraction: 0, takeProfitPct: 0, trailArmPct: 0, trailPct: 0, maxHoldMs: Number.POSITIVE_INFINITY };
const MIG_ACCOUNT: SessionParams = {
  startSol: 10,
  targetPct: Number.POSITIVE_INFINITY,
  stopPct: 20,
  maxOpen: MIG.maxOpen,
  riskPerTradePct: 100,
  maxPositionPct: (MIG.size / 10) * 100,
  lossStreak: Number.POSITIVE_INFINITY,
  pauseMs: 0,
  poolCooldownMs: 60 * 60_000,
  // pools de 2 minutes : prix très mobiles ; le réel a ses propres limites (LIVE_*)
  maxEntrySlippagePct: 10,
  maxExitSlippagePct: 30,
};

export function migrationX5(w: MigrationWatch, id = 'MIG-X5'): StrategyDef {
  return {
    id,
    role: 'expérimental',
    description: `pool pump.fun migré de < 2 min, ≥ ${MIG.minBuys} achats dans sa 1re ou 2e minute → achat à la clôture de la minute suivante, vente ×${MIG.tpMultiple} ou 15 min réelles, mise ${MIG.size} SOL, ${MIG.maxOpen} positions`,
    observe: (s) => w.observe(s),
    trigger: (_m, pool) => w.due(pool),
    checks: [
      ['pool non migré de pump.fun (base-sol ou sens inconnu)', (_m, pool) => (w.isQuoteSol(pool) ? null : 'x')],
      [`fin d'heure (à partir de hh:${MIG.noEntryFromMinute})`, () => (w.minuteOfHour() >= MIG.noEntryFromMinute ? 'x' : null)],
    ],
    exit: MIG_EXIT,
    session: MIG_ACCOUNT,
    size: MIG.size,
    eligible: (_m, pool) => w.young(pool) && w.isQuoteSol(pool),
    params: { minBuys: MIG.minBuys, tpMultiple: MIG.tpMultiple, maxHoldMin: MIG.maxHoldRealMs / 60_000, size: MIG.size, maxOpen: MIG.maxOpen },
    ownWitnessRng: true,
    policy: migrationExit(w),
  };
}
