/**
 * Mode selon le jour AMÉRICAIN (ARGENT FICTIF) — demande du 30/11/2026, active le mercredi 02/12/2026 à 00h00, New York.
 *
 * Fuseau obligatoire : America/New_York (heure d'été/hiver gérée par Intl, aucun décalage codé en dur).
 * Le jour change à minuit, heure de New York (= 06h00 à Paris la plupart de l'année, 05h00 quelques semaines en
 * mars et en octobre/novembre, quand les deux pays n'ont pas encore changé d'heure en même temps).
 *
 *   lundi → vendredi : NORMAL        — rien ne change (règles de la stratégie et du calendrier horaire).
 *   samedi           : SURVEILLANCE  — mise et positions inchangées ; le signal doit AUSSI passer les filtres
 *                                      liquidité + vendeurs + revente estimée (SURVEILLANCE), et le flux doit être
 *                                      frais (QUALITY_WEEKEND : retard ≤ 5 s, 30 s après un trou) sinon aucune entrée.
 *   dimanche         : PRUDENT       — mise × 0,5 ; le signal doit AUSSI passer les filtres renforcés (C-STRICT +
 *                                      vendeurs = REINFORCED) et QUALITY_WEEKEND. Positions simultanées : JAMAIS plus
 *                                      qu'en normal (aucune compensation par le nombre de trades).
 *
 * Ce qui applique le mode : les jumeaux « <stratégie>@horaire » (comptes qui appliquent les règles) et le portefeuille
 * commun — exactement là où s'appliquent déjà les horaires adaptatifs, avec le même mécanisme de refus.
 * Ce qui ne l'applique JAMAIS : les comptes de recherche et leurs témoins (ils mesurent chaque jour à l'identique ;
 * c'est avec eux que l'on compare lundi–vendredi / samedi / dimanche sans biais).
 * Inchangés : sorties, stop-loss, limites −1,5 %/session et −3 %/jour, capital de référence, positions ouvertes.
 * Réversible : V4_JOURS=off (comportement d'avant). Avant l'activation, le mode est toujours NORMAL.
 */
import { SessionClock } from './schedule';
import { QUALITY_WEEKEND, REINFORCED, SURVEILLANCE, type Check } from './strategies';

export const NY_TZ = 'America/New_York';
/** Premier jour (New York) où les règles s'appliquent, à 00h00 heure de New York. */
export const ACTIVATION_DAY = '2026-12-02';

export type DayMode = 'normal' | 'surveillance' | 'prudent';
export const MODE_NAME: Record<DayMode, string> = { normal: 'normal', surveillance: 'normal + surveillance renforcée', prudent: 'prudent (mise × 0,5)' };
export const WEEKDAY_FR = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'] as const;

export const JOURS = {
  /** Dimanche : part de la mise normale (la réduction ne touche QUE la taille des positions). */
  prudentSizeFactor: 0.5,
  quality: QUALITY_WEEKEND,
  surveillanceChecks: SURVEILLANCE,
  prudentChecks: REINFORCED,
};

// ─────────────────────────── heure de New York ───────────────────────────
const fmt = new Intl.DateTimeFormat('en-US', { timeZone: NY_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Jour (AAAA-MM-JJ), jour de la semaine (0 = dimanche), heure et minute à New York. */
export function nyParts(ms: number): { day: string; weekday: number; hour: number; minute: number } {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, weekday: WD[p.weekday as string] ?? -1, hour: Number(p.hour) % 24, minute: Number(p.minute) };
}

/** Instant (ms) de `day` `hh:mm` heure de New York (changements d'heure compris). */
export function nyToEpoch(day: string, hour: number, minute = 0): number {
  const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
  const want = Date.UTC(y, mo - 1, d, hour, minute);
  let t = want + 5 * 3600_000;
  for (let i = 0; i < 3; i++) {
    const p = nyParts(t);
    const [py, pm, pd] = p.day.split('-').map(Number) as [number, number, number];
    t += want - Date.UTC(py, pm - 1, pd, p.hour, p.minute);
  }
  return t;
}

export const modeOfWeekday = (wd: number): DayMode => (wd === 6 ? 'surveillance' : wd === 0 ? 'prudent' : 'normal');
export const groupOfWeekday = (wd: number): 'lundi–vendredi' | 'samedi' | 'dimanche' => (wd === 6 ? 'samedi' : wd === 0 ? 'dimanche' : 'lundi–vendredi');

export interface DayInfo {
  /** Jour à New York. */
  day: string;
  weekday: number;
  /** false avant le 02/12/2026 00h00 New York, ou V4_JOURS=off. */
  active: boolean;
  /** Mode appliqué (toujours « normal » si inactif). */
  mode: DayMode;
  /** Mode qu'aurait ce jour s'il était actif (pour comparer avant / après). */
  scheduled: DayMode;
}

export function dayInfoAt(ms: number, enabled = true, activationDay = ACTIVATION_DAY): DayInfo {
  const p = nyParts(ms);
  const scheduled = modeOfWeekday(p.weekday);
  const active = enabled && p.day >= activationDay;
  return { day: p.day, weekday: p.weekday, active, mode: active ? scheduled : 'normal', scheduled };
}

/** Politique « jour de New York » d'une séance. Lit l'horloge partagée avec le calendrier horaire. */
export class DayPolicy {
  constructor(
    readonly enabled: boolean,
    readonly clock: SessionClock = new SessionClock(),
    readonly activationDay = ACTIVATION_DAY,
  ) {}

  at(chainNow: number): DayInfo {
    return dayInfoAt(this.clock.wallMs(chainNow), this.enabled, this.activationDay);
  }

  /** Facteur de mise (1 sauf le dimanche). */
  static sizeFactor(mode: DayMode): number {
    return mode === 'prudent' ? JOURS.prudentSizeFactor : 1;
  }

  /** Filtres ajoutés par le mode (vide en normal). */
  static checks(mode: DayMode): Array<[string, Check]> {
    return mode === 'surveillance' ? JOURS.surveillanceChecks : mode === 'prudent' ? JOURS.prudentChecks : [];
  }
}
