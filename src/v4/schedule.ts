/**
 * Horaires adaptatifs (ARGENT FICTIF) — décision du 30/11/2026.
 *
 * Chaque stratégie a SON calendrier (24 créneaux d'une heure, HEURE DE NEW YORK depuis le 30/11 au soir — demande de
 * l'utilisateur : les créneaux suivent les flux américains ; été/hiver gérés par Intl, aucun décalage codé en dur), calculé
 * uniquement à partir des trades de SON compte de recherche (jamais ses témoins, jamais le portefeuille, jamais
 * les autres stratégies). Trois niveaux :
 *   1 = priorité élevée : règles normales de la stratégie, dans les limites de risque existantes ;
 *   2 = activité réduite : entrée seulement si le signal passe AUSSI les filtres renforcés (C-STRICT + vendeurs),
 *       et moitié moins de positions simultanées ; la mise ne change JAMAIS ;
 *   3 = suspendu : aucune nouvelle entrée.
 *
 * Ce qui est filtré : le compte « <stratégie>@horaire » (jumeau qui suit le calendrier) et le portefeuille commun.
 * Les comptes de recherche et leurs témoins continuent à TOUTES les heures : ils servent d'observation, et c'est
 * avec eux que le calendrier est recalculé (pas de boucle : un créneau suspendu continue d'être mesuré).
 *
 * Garde-fous contre les faux signaux :
 *  - un « jour » ne compte que s'il a ≥ MIN_TRADES_DAY trades dans le créneau ;
 *  - réduire / suspendre : ≥ 3 jours et ≥ 60 trades ; promouvoir : ≥ 4 jours et ≥ 60 trades (plus facile de
 *    réduire le risque que de l'augmenter) ;
 *  - promotion seulement si la borne basse de l'IC90 de la marge moyenne est > 0, profit factor ≥ 1,2,
 *    ≥ 2/3 des jours positifs ET les 3 derniers jours positifs (deux périodes différentes) ;
 *  - un taux de réussite élevé ne suffit jamais : seuls le PnL net, l'IC et le profit factor décident ;
 *  - échantillon insuffisant → niveau de départ (configuration du 30/11), créneaux « tests contrôlés » = expérimental.
 * Réversible : V4_HORAIRE=off (aucun filtre, comme avant), V4_HORAIRE=fixe (configuration de départ seulement),
 * V4_HORAIRE=adaptatif (défaut). Le fichier d'état est recalculé de zéro à chaque bilan ; l'historique est conservé.
 */
import { existsSync, readFileSync } from 'node:fs';

export type Level = 1 | 2 | 3;
export type BaseTag = 'priorité maximale' | 'priorité élevée' | 'activité réduite' | 'tests contrôlés';
export type Mode = 'off' | 'fixe' | 'adaptatif';
export const TZ = 'Europe/Paris';
/** Fuseau des créneaux horaires (calendrier, bilan horaire). L'affichage donne aussi l'heure de Paris. */
export const SLOT_TZ = 'America/New_York';

/** Configuration de départ décidée le 30/11, telle qu'elle a été exprimée : heure de PARIS. */
export const BASE_PARIS: readonly BaseTag[] = Array.from({ length: 24 }, (_, h): BaseTag => {
  if (h >= 3 && h <= 5) return 'priorité maximale';
  if ((h >= 6 && h <= 8) || h === 10 || h === 12) return 'priorité élevée';
  if (h >= 16) return 'tests contrôlés';
  return 'activité réduite'; // 00h, 01h–02h, 09h, 11h, 13h–15h
});
/** Écart Paris − New York le 30/11 (hiver) : sert seulement à traduire la configuration de départ et les anciens fichiers. */
export const PARIS_MINUS_NY_30_11 = 6;
/** Configuration de départ en heure de NEW YORK (index = heure NY) : mêmes créneaux réels que le 30/11 (Paris = NY + 6 h). */
export const BASE: readonly BaseTag[] = Array.from({ length: 24 }, (_, h) => BASE_PARIS[(h + PARIS_MINUS_NY_30_11) % 24] as BaseTag);
export const baseLevel = (h: number): Level => (BASE[h] === 'priorité maximale' || BASE[h] === 'priorité élevée' ? 1 : 2);

/** Seuils (choisis le 30/11, avant de voir l'effet sur les rejeux). */
export const HORAIRE = {
  minTradesDay: 10,
  minTrades: 60,
  minDaysDown: 3,
  minDaysUp: 4,
  recentDays: 3,
  z: 1.645, // IC90
  pfGood: 1.2,
  pfBad: 0.8,
  goodDayShare: 2 / 3,
  rugPct: -50, // même définition que le tableau de bord (report.ts)
  minRugs: 3,
  rugRateFloor: 0.03,
  rugRateMult: 2,
  capitalSol: 10,
  ddLimitPct: 3, // pire recul dans le créneau, sur une journée, en % du capital de 10 SOL (= limite journalière)
  ddDays: 2,
  level2OpenFactor: 0.5,
};

// ─────────────────────────── heure de Paris ───────────────────────────
const fmt = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function parisParts(ms: number): { day: string; hour: number; minute: number } {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, minute: Number(p.minute) };
}
export const parisHour = (ms: number): number => parisParts(ms).hour;

// ─────────────────────────── heure de New York (créneaux) ───────────────────────────
const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: SLOT_TZ, hour: '2-digit', hourCycle: 'h23' });
/** Créneau (0–23) = heure de New York de l'instant `ms`. */
export const slotHour = (ms: number): number => Number(nyFmt.formatToParts(new Date(ms)).find((x) => x.type === 'hour')?.value) % 24;
/** Heure de Paris correspondant au créneau NY `h` le jour de `refMs` (affichage seulement ; 5 ou 6 h d'écart selon la saison). */
export function parisHourOfSlot(h: number, refMs = Date.now()): number {
  const base = refMs - (((slotHour(refMs) - h) % 24) + 24) % 24 * 3600_000;
  return parisHour(base);
}
/** « 18h NY (00h Paris) » */
export const slotLabel = (h: number, refMs = Date.now()): string => `${String(h).padStart(2, '0')}h NY (${String(parisHourOfSlot(h, refMs)).padStart(2, '0')}h Paris)`;

/** Instant (ms) correspondant à `day` `hh:mm` heure de Paris (gère le changement d'heure). */
export function parisToEpoch(day: string, hour: number, minute = 0): number {
  const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
  const want = Date.UTC(y, mo - 1, d, hour, minute);
  let t = want - 3600_000;
  for (let i = 0; i < 3; i++) {
    const p = parisParts(t);
    const [py, pm, pd] = p.day.split('-').map(Number) as [number, number, number];
    t += want - Date.UTC(py, pm - 1, pd, p.hour, p.minute);
  }
  return t;
}

// ─────────────────────────── statistiques par créneau ───────────────────────────
export interface HTrade {
  day: string;
  hour: number;
  pnlSol: number;
  pnlPct: number;
  solIn: number;
  exitMs: number;
  reserveSol?: number;
  dataGap?: boolean;
}

export interface HourStats {
  hour: number;
  n: number;
  days: number;
  pnlSol: number;
  stakedSol: number;
  returnPct: number;
  winRate: number;
  pf: number;
  avgWinPct: number;
  avgLossPct: number;
  meanPct: number;
  lo: number;
  hi: number;
  rugs: number;
  rugRate: number;
  worstDdSol: number;
  ddBreachDays: number;
  posDays: number;
  negDays: number;
  recentPnlSol: number;
  medianReserveSol: number;
  gapShare: number;
  witnessMeanPct: number;
  edgePt: number;
  perDay: Record<string, { n: number; pnlSol: number; ddSol: number; rugs: number }>;
}

const mean = (x: number[]) => (x.length ? x.reduce((a, v) => a + v, 0) / x.length : Number.NaN);
const median = (x: number[]) => {
  const s = [...x].sort((a, b) => a - b);
  return s.length ? (s[s.length >> 1] as number) : Number.NaN;
};

export function hourStats(hour: number, ts: HTrade[], witnessPct: number[] = []): HourStats {
  const byDay = new Map<string, HTrade[]>();
  for (const t of ts) (byDay.get(t.day) ?? byDay.set(t.day, []).get(t.day))?.push(t);
  const perDay: HourStats['perDay'] = {};
  for (const [d, xs] of [...byDay].sort()) {
    let c = 0;
    let pk = 0;
    let dd = 0;
    for (const x of [...xs].sort((a, b) => a.exitMs - b.exitMs)) {
      c += x.pnlSol;
      pk = Math.max(pk, c);
      dd = Math.min(dd, c - pk);
    }
    perDay[d] = { n: xs.length, pnlSol: c, ddSol: dd, rugs: xs.filter((x) => x.pnlPct <= HORAIRE.rugPct).length };
  }
  const full = Object.entries(perDay).filter(([, v]) => v.n >= HORAIRE.minTradesDay);
  const wins = ts.filter((t) => t.pnlSol > 0);
  const losses = ts.filter((t) => t.pnlSol <= 0);
  const gw = wins.reduce((a, t) => a + t.pnlSol, 0);
  const gl = -losses.reduce((a, t) => a + t.pnlSol, 0);
  const pcts = ts.map((t) => t.pnlPct);
  const m = mean(pcts);
  const sd = pcts.length > 1 ? Math.sqrt(pcts.reduce((a, v) => a + (v - m) ** 2, 0) / (pcts.length - 1)) : Number.NaN;
  const half = (HORAIRE.z * sd) / Math.sqrt(pcts.length);
  const pnl = ts.reduce((a, t) => a + t.pnlSol, 0);
  const staked = ts.reduce((a, t) => a + t.solIn, 0);
  const rugs = ts.filter((t) => t.pnlPct <= HORAIRE.rugPct).length;
  const ddLimit = -(HORAIRE.capitalSol * HORAIRE.ddLimitPct) / 100;
  const wm = mean(witnessPct);
  return {
    hour,
    n: ts.length,
    days: full.length,
    pnlSol: pnl,
    stakedSol: staked,
    returnPct: staked > 0 ? (pnl / staked) * 100 : Number.NaN,
    winRate: ts.length ? wins.length / ts.length : Number.NaN,
    pf: gl > 0 ? gw / gl : gw > 0 ? Number.POSITIVE_INFINITY : Number.NaN,
    avgWinPct: mean(wins.map((t) => t.pnlPct)),
    avgLossPct: mean(losses.map((t) => t.pnlPct)),
    meanPct: m,
    lo: m - half,
    hi: m + half,
    rugs,
    rugRate: ts.length ? rugs / ts.length : 0,
    worstDdSol: Math.min(0, ...Object.values(perDay).map((v) => v.ddSol)),
    ddBreachDays: Object.values(perDay).filter((v) => v.ddSol <= ddLimit).length,
    posDays: full.filter(([, v]) => v.pnlSol > 0).length,
    negDays: full.filter(([, v]) => v.pnlSol < 0).length,
    recentPnlSol: full.slice(-HORAIRE.recentDays).reduce((a, [, v]) => a + v.pnlSol, 0),
    medianReserveSol: median(ts.map((t) => t.reserveSol ?? Number.NaN).filter(Number.isFinite)),
    gapShare: ts.length ? ts.filter((t) => t.dataGap).length / ts.length : Number.NaN,
    witnessMeanPct: wm,
    edgePt: m - wm,
    perDay,
  };
}

export type Verdict = 'insuffisant' | 'bon' | 'mitigé' | 'dangereux';
export interface Slot {
  hour: number;
  base: BaseTag;
  baseLevel: Level;
  verdict: Verdict;
  level: Level;
  reasons: string[];
}

/**
 * Classe un créneau. `globalRugRate` = taux de rugs de la stratégie toutes heures confondues (pour repérer une
 * augmentation ANORMALE des rugs dans ce créneau, pas un niveau normal).
 */
export function classify(s: HourStats, globalRugRate: number): Slot {
  const base = BASE[s.hour] as BaseTag;
  const bl = baseLevel(s.hour);
  const H = HORAIRE;
  const enoughDown = s.days >= H.minDaysDown && s.n >= H.minTrades;
  const enoughUp = s.days >= H.minDaysUp && s.n >= H.minTrades;
  const out = (verdict: Verdict, level: Level, reasons: string[]): Slot => ({ hour: s.hour, base, baseLevel: bl, verdict, level, reasons });
  if (!enoughDown) return out('insuffisant', bl, [`échantillon insuffisant (${s.days} j ≥ ${H.minTradesDay} trades, ${s.n} trades ; il faut ${H.minDaysDown} j et ${H.minTrades} trades)`]);
  const danger: string[] = [];
  if ((s.hi < 0 || s.pf < H.pfBad) && s.pnlSol < 0 && s.negDays >= Math.ceil(s.days / 2))
    danger.push(`performance dégradée (PF ${s.pf.toFixed(2)}, IC90 [${s.lo.toFixed(2)} ; ${s.hi.toFixed(2)}] %, ${s.negDays}/${s.days} jours négatifs)`);
  const rugAlert = Math.max(H.rugRateFloor, H.rugRateMult * globalRugRate);
  if (s.rugs >= H.minRugs && s.rugRate >= rugAlert && s.pnlSol < 0)
    danger.push(`rugs anormaux (${(s.rugRate * 100).toFixed(1)} % des trades, seuil ${(rugAlert * 100).toFixed(1)} %)`);
  // drawdown au-delà de la limite : suspension si le créneau ne gagne pas d'argent, sinon plafonné au niveau 2
  const ddBreach = s.ddBreachDays >= H.ddDays;
  const ddWhy = `drawdown ≤ −${H.ddLimitPct} % du capital sur ${s.ddBreachDays} jours`;
  if (ddBreach && s.pnlSol <= 0) danger.push(ddWhy);
  if (danger.length) return out('dangereux', 3, danger);
  if (ddBreach) return out('mitigé', 2, [`${ddWhy} malgré un PnL de ${s.pnlSol >= 0 ? '+' : ''}${s.pnlSol.toFixed(3)} SOL : plafonné au niveau 2`]);
  const good = s.lo > 0 && s.pf >= H.pfGood && s.posDays / s.days >= H.goodDayShare && s.recentPnlSol > 0 && s.rugRate < rugAlert;
  if (good) {
    const why = `rentable et régulier (IC90 [${s.lo.toFixed(2)} ; ${s.hi.toFixed(2)}] %, PF ${s.pf.toFixed(2)}, ${s.posDays}/${s.days} jours positifs)`;
    if (enoughUp || bl === 1) return out('bon', 1, [why]);
    return out('bon', bl, [why, `promotion attendue : il faut ${H.minDaysUp} jours (${s.days} pour l'instant)`]);
  }
  const why: string[] = [];
  if (!(s.lo > 0)) why.push(`marge non démontrée (IC90 [${s.lo.toFixed(2)} ; ${s.hi.toFixed(2)}] %)`);
  if (!(s.pf >= H.pfGood)) why.push(`PF ${s.pf.toFixed(2)} < ${H.pfGood}`);
  if (s.posDays / s.days < H.goodDayShare) why.push(`${s.posDays}/${s.days} jours positifs seulement`);
  if (!(s.recentPnlSol > 0)) why.push(`derniers jours négatifs (${s.recentPnlSol.toFixed(3)} SOL)`);
  return out('mitigé', 2, why);
}

// ─────────────────────────── état et filtre en direct ───────────────────────────
export interface ScheduleState {
  computedAt: string;
  /** Fuseau des créneaux. Absent = ancien fichier en heure de Paris (converti au chargement). */
  tz?: string;
  /** Jours utilisés (complets, jour du calcul exclu). */
  days: string[];
  strategies: Record<string, Slot[]>;
}

export const LEVEL_NAME: Record<Level, string> = { 1: 'N1 priorité élevée', 2: 'N2 activité réduite', 3: 'N3 suspendu' };

/**
 * Horloge murale de la séance : en direct, l'horloge de la machine ; en rejeu, début de la séance rejouée + temps
 * chaîne écoulé depuis le premier swap. Partagée par le calendrier horaire et le mode « jour de New York ».
 */
export class SessionClock {
  /** Temps chaîne du premier swap de la séance (origine de l'horloge en rejeu). */
  origin?: number;
  constructor(
    /** Rejeu : instant (ms) du début de la séance rejouée ; absent = direct (horloge de la machine). */
    readonly replayStartMs?: number,
  ) {}

  /** À appeler à chaque swap (seul le premier compte). */
  mark(chainNow: number): void {
    this.origin ??= chainNow;
  }

  wallMs(chainNow: number): number {
    return this.replayStartMs === undefined ? Date.now() : this.replayStartMs + (chainNow - (this.origin ?? chainNow));
  }
}

export class HourGate extends SessionClock {
  readonly state?: ScheduleState;
  constructor(
    readonly mode: Mode,
    state?: ScheduleState,
    replayStartMs?: number,
  ) {
    super(replayStartMs);
    this.state = state && toSlotTz(state);
  }

  static load(mode: Mode, file: string | undefined, replayStartMs?: number): HourGate {
    const state = mode === 'adaptatif' && file && existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as ScheduleState) : undefined;
    return new HourGate(mode, state && toSlotTz(state), replayStartMs);
  }

  /** Créneau courant = heure de New York. */
  hourAt(chainNow: number): number {
    return slotHour(this.wallMs(chainNow));
  }

  /** Niveau de `strategy` au créneau courant. */
  level(strategy: string, chainNow: number): Level {
    if (this.mode === 'off') return 1;
    const h = this.hourAt(chainNow);
    if (this.mode === 'fixe') return baseLevel(h);
    return this.state?.strategies[strategy]?.[h]?.level ?? baseLevel(h);
  }

  /** Nombre maximal de positions simultanées à ce niveau (la mise ne change jamais). */
  static maxOpen(level: Level, normal: number): number {
    return level === 3 ? 0 : level === 2 ? Math.max(1, Math.ceil(normal * HORAIRE.level2OpenFactor)) : normal;
  }
}

/**
 * Ancien calendrier (sans `tz`, index = heure de Paris) → index = heure de New York, avec l'écart du 30/11 (6 h).
 * Le fichier est recalculé chaque nuit en heure de New York ; ce passage ne sert qu'à la transition.
 */
export function toSlotTz(state: ScheduleState): ScheduleState {
  if (state.tz === SLOT_TZ) return state;
  const strategies: Record<string, Slot[]> = {};
  for (const [id, slots] of Object.entries(state.strategies))
    strategies[id] = Array.from({ length: 24 }, (_, h) => ({ ...(slots[(h + PARIS_MINUS_NY_30_11) % 24] as Slot), hour: h }));
  return { ...state, tz: SLOT_TZ, strategies };
}
