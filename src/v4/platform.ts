/**
 * Plateforme v4 (ARGENT FICTIF) : un flux, un moteur de mesures, plusieurs stratégies, un gestionnaire de risque.
 *
 *  1. Comptes de RECHERCHE : chaque stratégie a son compte (10 SOL par heure) et 10 témoins du hasard (mêmes
 *     instants, pool éligible au hasard, mêmes règles de compte, même retard) → on juge chaque stratégie seule.
 *  2. PORTEFEUILLE commun : exécute les signaux de C, E-réf, C-STRICT et MOMENTUM (dans cet ordre de priorité)
 *     sous un gestionnaire de risque central : 4 positions au total, 1 seule par pool toutes stratégies confondues,
 *     mises fixes, pause après 2 pertes, perte max −1,5 % par session et −3 % par jour (état gardé entre les heures).
 *     D n'y entre jamais (observation seulement).
 *  3. Règles appliquées (30/11) : calendrier horaire (schedule.ts) et mode du jour de New York (jours-us.ts) filtrent
 *     les jumeaux « @horaire » et le portefeuille, jamais les comptes de recherche ni les témoins. Elles ne font que
 *     refuser des entrées ou réduire la mise (dimanche) : sorties, stop-loss et limites de perte inchangés.
 *
 * Exécution : même simulateur pour tous (SessionAccount) — délai = retard RÉEL du flux sur le swap déclencheur
 * + 800 ± 300 ms, frais du pool, priority fee, 5 % de tx ratées, slippage max, exécution prudente après un trou.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Swap } from '../2-parser/pumpswap';
import type { PoolBook } from '../3-strategy/pumpswap-momentum';
import type { ExitParams, SessionParams } from '../bot-e/params';
import { type ETrade, SessionAccount } from '../bot-e/trader';
import { Rng } from '../shared/rng';
import { Market } from './market';
import { type DayInfo, DayPolicy, JOURS } from './jours-us';
import { HourGate, type Level } from './schedule';
import { catalogue, QUALITY, REINFORCED, type StrategyDef } from './strategies';
import { Garde, type GardeOptions } from './garde/garde';

export const N_WITNESSES = 10;

/** Gestionnaire de risque central (valeurs de départ du plan, pas issues de l'audit). */
export const RISK = {
  capitalSol: 10,
  maxOpen: 4,
  sessionLossPct: 1.5,
  dailyLossPct: 3,
  lossStreak: 2,
  pauseMs: 10 * 60_000,
  poolCooldownMs: 10 * 60_000,
  /**
   * Ordre de priorité et mise fixe de chaque stratégie dans le portefeuille (aucune augmentation de mise).
   * Le signal le plus sélectif passe d'abord : E-réf et C-STRICT sont des sous-ensembles de C (avec C en premier,
   * elles n'entraient jamais). E-réf et C-STRICT ont les mêmes filtres d'entrée : le trade est attribué à E-réf.
   */
  members: [
    ['E-réf', 0.1],
    ['C-STRICT', 0.1],
    ['MOMENTUM', 0.1],
    ['C', 0.25],
  ] as Array<[string, number]>,
};

const PF_EXIT: ExitParams = { name: 'SL 5 / TP 10 / 10 min', stopLossPct: 5, partialPct: 0, partialFraction: 0, takeProfitPct: 10, trailArmPct: 0, trailPct: 0, maxHoldMs: 10 * 60_000 };
const PF_SESSION: SessionParams = {
  startSol: RISK.capitalSol,
  targetPct: Number.POSITIVE_INFINITY,
  stopPct: RISK.sessionLossPct,
  maxOpen: RISK.maxOpen,
  riskPerTradePct: 100,
  maxPositionPct: 2.5,
  lossStreak: RISK.lossStreak,
  pauseMs: RISK.pauseMs,
  poolCooldownMs: RISK.poolCooldownMs,
  maxEntrySlippagePct: 5,
  maxExitSlippagePct: 15,
};

export interface Group {
  def: StrategyDef;
  acct: SessionAccount;
  witnesses: SessionAccount[];
  /** Générateur propre aux témoins de ce groupe (StrategyDef.ownWitnessRng) ; sinon le générateur commun. */
  rng?: Rng;
  signals: number;
  /** Refus par filtre : pools distincts refusés (le premier filtre qui dit non). */
  vetos: Record<string, Set<string>>;
  /** Jumeau « <id>@horaire » : mêmes signaux, mêmes règles, mais suit le calendrier horaire (pas de témoins). */
  twin?: SessionAccount;
  twinVetos: Record<string, Set<string>>;
}

export interface PlatformOptions {
  firstSeenFile?: string;
  seed?: number;
  onTrade?: (t: ETrade) => void;
  /** État journalier du portefeuille (PnL réalisé des sessions précédentes de la journée). */
  dailyFile?: string;
  defs?: StrategyDef[];
  /** false : pas de portefeuille (tests hors ligne de variantes). */
  portfolio?: boolean;
  /**
   * Horaires adaptatifs (30/11) : filtre les jumeaux « @horaire » et le portefeuille. Absent ou mode « off » :
   * comportement d'avant, à l'identique. Les comptes de recherche et leurs témoins ne sont JAMAIS filtrés.
   */
  gate?: HourGate;
  /**
   * Mode selon le jour de New York (02/12) : s'applique aux mêmes comptes que le calendrier horaire (jumeaux et
   * portefeuille). Absent ou désactivé : comportement d'avant, à l'identique.
   */
  days?: DayPolicy;
  /**
   * Modules GARDE (30/11 au soir) : comptes séparés qui reçoivent les signaux du portefeuille. Absent : rien n'est
   * créé ni calculé, comportement d'avant à l'identique. `members` est fourni par la plateforme (ordre du portefeuille).
   */
  garde?: Omit<GardeOptions, 'members'>;
}

export class Platform {
  readonly market: Market;
  readonly groups: Group[];
  readonly portfolio?: SessionAccount;
  /** Pools distincts signalés au portefeuille, par stratégie, et signaux non pris, par raison. */
  readonly pfSignals: Record<string, Set<string>> = {};
  readonly pfVetos: Record<string, Set<string>> = {};
  /** PnL réalisé du portefeuille sur les sessions précédentes de la même journée (SOL). */
  readonly priorDailySol: number;
  gaps = 0;
  swaps = 0;
  private readonly rng: Rng;
  private lastTick = 0;
  private readonly dailyFile?: string;
  readonly gate?: HourGate;
  readonly days?: DayPolicy;
  /** Jour de New York et mode au premier swap de la séance (pour les bilans par jour). */
  sessionDay?: DayInfo;
  readonly garde?: Garde;

  constructor(
    readonly book: PoolBook,
    o: PlatformOptions = {},
  ) {
    this.market = new Market(book, o.firstSeenFile);
    const seed = o.seed ?? 4000;
    this.rng = new Rng(seed);
    const onTrade = o.onTrade ?? (() => {});
    // désactivée, la politique reste lue pour dater les séances (jour de New York) mais son mode est toujours « normal »
    this.days = o.days;
    const twins = (o.gate && o.gate.mode !== 'off') || !!o.days?.enabled;
    this.groups = (o.defs ?? catalogue()).map((def, gi) => ({
      def,
      acct: new SessionAccount(def.id, book, def.exit, def.session, seed + 10 * gi, onTrade),
      witnesses: Array.from({ length: N_WITNESSES }, (_, i) => new SessionAccount(`${def.id}-hasard-${i + 1}`, book, def.exit, def.session, seed + 1000 + 100 * gi + i, onTrade)),
      ...(def.ownWitnessRng ? { rng: new Rng(seed + 7000 + gi) } : {}),
      signals: 0,
      vetos: {},
      twinVetos: {},
      ...(twins ? { twin: new SessionAccount(`${def.id}@horaire`, book, def.exit, def.session, seed + 10 * gi + 5, onTrade) } : {}),
    }));
    for (const g of this.groups) {
      if (!g.def.policy) continue;
      for (const a of [g.acct, ...g.witnesses, ...(g.twin ? [g.twin] : [])]) a.exitPolicy = g.def.policy(this.market);
    }
    this.gate = o.gate && o.gate.mode !== 'off' ? o.gate : undefined;
    this.dailyFile = o.dailyFile;
    this.priorDailySol = o.dailyFile && existsSync(o.dailyFile) ? (JSON.parse(readFileSync(o.dailyFile, 'utf8')) as { realizedSol: number }).realizedSol : 0;
    if (o.portfolio !== false) {
      const pf = new SessionAccount('PORTEFEUILLE', book, PF_EXIT, PF_SESSION, seed + 9000, onTrade);
      // budget journalier restant : la session s'arrête au premier des deux plafonds (−1,5 % session, −3 % jour)
      const dayLeft = (RISK.capitalSol * RISK.dailyLossPct) / 100 + this.priorDailySol;
      pf.stopSol = Math.min((RISK.capitalSol * RISK.sessionLossPct) / 100, Math.max(0, dayLeft));
      if (dayLeft <= 0) {
        pf.blocked = true;
        pf.events.push(`perte journalière −${RISK.dailyLossPct} % déjà atteinte (${this.priorDailySol.toFixed(4)} SOL) : aucune entrée`);
      }
      this.portfolio = pf;
    }
    if (o.garde && o.garde.variants.length) this.garde = new Garde(book, this.market, { ...o.garde, members: RISK.members, seed: o.garde.seed ?? seed });
  }

  get accounts(): SessionAccount[] {
    return [...this.groups.flatMap((g) => [g.acct, ...g.witnesses, ...(g.twin ? [g.twin] : [])]), ...(this.portfolio ? [this.portfolio] : [])];
  }

  /** Trou global du flux détecté par le moteur (avant d'appliquer le swap qui le termine). */
  onGap(prev: number, now: number): void {
    this.gaps++;
    this.market.gap(now - prev, now);
    for (const a of this.accounts) a.onGap(prev);
    this.garde?.onGap(prev, this.market.lagMs);
  }

  /** À appeler après book.apply(s) accepté ; `now` = temps chaîne du carnet. */
  onSwap(s: Swap, now: number): void {
    this.swaps++;
    this.gate?.mark(now);
    this.days?.clock.mark(now);
    const day = this.days?.at(now);
    if (day) this.sessionDay ??= day;
    const m = this.market;
    m.add(s, now);
    const accts = this.accounts;
    for (const a of accts) a.lagMs = m.lagMs;
    if (this.garde) {
      this.garde.observe(s, now);
      this.garde.setLag(m.lagMs);
    }
    for (const g of this.groups) g.def.observe?.(s, now);
    const pool = s.pool;
    const quality = m.quality(now, QUALITY);
    const passed = new Set<string>();
    let eligible: string[] | undefined;
    for (const g of this.groups) {
      const d = g.def;
      if (!d.trigger(m, pool, now)) continue;
      if (quality) {
        (g.vetos[quality] ??= new Set()).add(pool);
        continue;
      }
      let refused: string | null = null;
      for (const [name, check] of d.checks)
        if (check(m, pool, now, d.size) !== null) {
          refused = name;
          break;
        }
      if (refused) {
        (g.vetos[refused] ??= new Set()).add(pool);
        continue;
      }
      passed.add(d.id);
      if (g.twin) {
        const f = day ? DayPolicy.sizeFactor(day.mode) : 1;
        const size = g.twin.size * f;
        const why = this.ruleVeto(g.twin, this.levelOf(d.id, now), day, pool, now, d.session.maxOpen, size);
        if (why) (g.twinVetos[why] ??= new Set()).add(pool);
        else g.twin.enter(pool, now, f === 1 ? {} : { size });
      }
      const own = d.sizeFor?.(m, pool);
      if (!g.acct.canEnter(pool, now, own)) continue;
      g.acct.enter(pool, now, own === undefined ? {} : { size: own });
      g.signals++;
      eligible ??= [...this.book.pools.keys()];
      const elig = eligible.filter((k) => d.eligible(m, k));
      for (const w of g.witnesses) {
        const free = elig.filter((k) => w.canEnter(k, now));
        if (free.length) w.enter((g.rng ?? this.rng).pick(free), now);
      }
    }
    // portefeuille : 1 position par pool, priorité C > E-réf > C-STRICT > MOMENTUM, mises fixes
    const pf = this.portfolio;
    if (pf && passed.size)
      for (const [id, normalSize] of RISK.members) {
        if (!passed.has(id)) continue;
        (this.pfSignals[id] ??= new Set()).add(pool);
        // dimanche (New York) : mise × 0,5 simulée ; les limites de perte du portefeuille ne changent pas
        const size = normalSize * (day ? DayPolicy.sizeFactor(day.mode) : 1);
        // horaires / jour : créneau suspendu ou réduit, ou filtres du jour non passés → le signal passe à la suivante
        const hv = this.gate || this.days ? this.ruleVeto(pf, this.levelOf(id, now), day, pool, now, RISK.maxOpen, size) : null;
        if (hv) {
          (this.pfVetos[hv] ??= new Set()).add(pool);
          continue;
        }
        if (pf.canEnter(pool, now, size)) {
          pf.enter(pool, now, { size, tag: id });
        } else {
          const why = pf.blocked || pf.stopHit ? 'limite de perte atteinte' : pf.open.has(pool) ? 'pool déjà en position' : 'portefeuille plein, en pause ou pool en attente';
          (this.pfVetos[why] ??= new Set()).add(pool);
        }
        break;
      }
    // GARDE : mêmes signaux, mêmes règles horaires / jour que le portefeuille, puis ses propres modules
    if (this.garde && passed.size) {
      const f = day ? DayPolicy.sizeFactor(day.mode) : 1;
      this.garde.onSignals(pool, now, passed, f, (a, id, size) => (this.gate || this.days ? this.ruleVeto(a, this.levelOf(id, now), day, pool, now, RISK.maxOpen, size) : null));
    }
    this.garde?.afterSwap(s, now);
    for (const a of accts) a.onSwap(s);
    if (now - this.lastTick >= 1000) {
      this.lastTick = now;
      for (const a of accts) if (a.holding().length) a.onSwap(undefined);
    }
  }

  levelOf(strategy: string, now: number): Level {
    return this.gate?.level(strategy, now) ?? 1;
  }

  /**
   * null = l'entrée est permise (calendrier horaire ET jour de New York) ; sinon la raison du refus.
   * Chaque règle ne peut que refuser : aucune n'élargit les limites de la stratégie ou du portefeuille.
   */
  private ruleVeto(a: SessionAccount, level: Level, day: DayInfo | undefined, pool: string, now: number, normalMax: number, size: number): string | null {
    if (level === 3) return 'horaire : créneau suspendu (N3)';
    if (level === 2) {
      if (a.openCount() >= HourGate.maxOpen(2, normalMax)) return 'horaire : N2, positions simultanées réduites';
      for (const [, check] of REINFORCED) if (check(this.market, pool, now, size) !== null) return 'horaire : N2, filtres renforcés';
    }
    if (day && day.mode !== 'normal') {
      const tag = day.mode === 'prudent' ? 'dimanche (NY)' : 'samedi (NY)';
      if (this.market.quality(now, JOURS.quality)) return `${tag} : données instables, aucune entrée`;
      for (const [, check] of DayPolicy.checks(day.mode)) if (check(this.market, pool, now, size) !== null) return `${tag} : filtres de sécurité du jour`;
    }
    return null;
  }

  holding(): string[] {
    return [...this.accounts.flatMap((a) => a.holding()), ...(this.garde?.holding() ?? [])];
  }

  forget(keep: (pool: string) => boolean): void {
    this.market.forget(keep);
    this.garde?.forget(keep);
  }

  /** Comptes dont les positions passent d'une séance à l'autre (stratégies avec `carry`, leurs témoins et jumeaux). */
  carryAccounts(): SessionAccount[] {
    return this.groups.filter((g) => g.def.carry).flatMap((g) => [g.acct, ...g.witnesses, ...(g.twin ? [g.twin] : [])]);
  }

  /** `carry` = false : tout est vendu (comportement d'avant). Sinon les positions des comptes `carry` sont gardées. */
  finish(carry = false): void {
    const keep = new Set(carry ? this.carryAccounts() : []);
    for (const a of this.accounts) a.closeAll(keep.has(a) ? () => true : undefined);
    this.garde?.finish();
    if (this.portfolio && this.dailyFile) writeFileSync(this.dailyFile, JSON.stringify({ realizedSol: this.priorDailySol + this.portfolio.realizedPnl(), at: new Date().toISOString() }));
  }
}
