/**
 * Filtres de qualité PumpSwap à TESTER (banc d'essai hors ligne, 25/11 soir). Aucun n'est utilisé par la Règle A
 * ni par le live : ce sont des hypothèses mesurées une par une par src/pumpswap-lab.ts.
 * Toutes les fenêtres sont en temps chaîne (slot × 400 ms) et ne contiennent que des swaps DÉJÀ vus à l'instant
 * de décision : aucune information postérieure n'est utilisée.
 */
import { spot } from '../2-parser/pumpswap';

export interface Tick {
  tc: number;
  isBuy: boolean;
  /** SOL échangé. */
  sol: number;
  user: string;
  /** Prix et réserve SOL APRÈS le swap. */
  px: number;
  quoteSol: number;
}

/** Fenêtre glissante des swaps d'un pool (60 s par défaut). */
export class TickWindow {
  private readonly byPool = new Map<string, Tick[]>();
  constructor(readonly windowMs = 60_000) {}

  add(pool: string, t: Tick): void {
    const l = this.byPool.get(pool) ?? [];
    l.push(t);
    while (l.length && (l[0]?.tc ?? t.tc) < t.tc - this.windowMs) l.shift();
    this.byPool.set(pool, l);
  }

  get(pool: string, now: number, ms = this.windowMs): Tick[] {
    return (this.byPool.get(pool) ?? []).filter((t) => t.tc >= now - ms && t.tc <= now);
  }

  forget(keep: (pool: string) => boolean): void {
    for (const k of this.byPool.keys()) if (!keep(k)) this.byPool.delete(k);
  }
}

export function uniqueBuyers(w: Tick[]): number {
  return new Set(w.filter((t) => t.isBuy).map((t) => t.user)).size;
}

/** Part des achats dans le volume (SOL) de la fenêtre. */
export function buyShare(w: Tick[]): number {
  let b = 0;
  let v = 0;
  for (const t of w) {
    v += t.sol;
    if (t.isBuy) b += t.sol;
  }
  return v > 0 ? b / v : 0;
}

/** Part du plus gros acheteur dans le volume d'achat. */
export function topBuyerShare(w: Tick[]): number {
  const m = new Map<string, number>();
  let tot = 0;
  for (const t of w) {
    if (!t.isBuy) continue;
    tot += t.sol;
    m.set(t.user, (m.get(t.user) ?? 0) + t.sol);
  }
  return tot > 0 ? Math.max(...m.values()) / tot : 1;
}

/** Prix au début d'une sous-fenêtre : dernier swap au plus tard à `at`, sinon le plus ancien connu. */
export function priceAt(w: Tick[], at: number): number | undefined {
  let p: number | undefined;
  for (const t of w) {
    if (t.tc <= at) p = t.px;
    else break;
  }
  return p ?? w[0]?.px;
}

/** Impact (hors frais) d'un achat de `sol` dans un pool à produit constant : q / Q. */
export function buyImpactPct(quoteSol: number, sol: number): number {
  return quoteSol > 0 ? (sol / quoteSol) * 100 : 100;
}

export interface FilterCtx {
  now: number;
  /** Swaps des 60 dernières secondes, triés. */
  w: Tick[];
  base: number;
  quote: number;
  positionSol: number;
  /** Âge du pool (première apparition dans les données, même horloge que `now`). */
  poolAgeMs?: number;
  /** Achats nets (SOL) sur 60 s. */
  netSol?: number;
}

export interface QualityFilter {
  id: string;
  label: string;
  pass: (c: FilterCtx) => boolean;
}

/** Les 7 filtres proposés, seuils tels que proposés (adaptés à PumpSwap quand indiqué). */
export const QUALITY_FILTERS: QualityFilter[] = [
  { id: 'F1', label: 'achats > 65 % du volume (60 s)', pass: (c) => buyShare(c.w) > 0.65 },
  { id: 'F2', label: 'aucun acheteur > 35 % des achats (60 s)', pass: (c) => topBuyerShare(c.w) <= 0.35 },
  { id: 'F3', label: '≥ 3 acheteurs distincts sur 10 s', pass: (c) => uniqueBuyers(c.w.filter((t) => t.tc >= c.now - 10_000)) >= 3 },
  {
    id: 'F4',
    label: 'liquidité stable sur 10 s (réserve SOL ≥ 95 % du max)',
    pass: (c) => {
      const w10 = c.w.filter((t) => t.tc >= c.now - 10_000);
      const mx = Math.max(c.quote / 1e9, ...w10.map((t) => t.quoteSol));
      return c.quote / 1e9 >= 0.95 * mx;
    },
  },
  {
    id: 'F5',
    label: 'pas de grosse vente sur 5 s (≥ 0,5 % de la réserve SOL)',
    pass: (c) => !c.w.some((t) => t.tc >= c.now - 5_000 && !t.isBuy && t.sol >= 0.005 * (c.quote / 1e9)),
  },
  {
    id: 'F6',
    label: 'prix en hausse sur 5 s et sur 10 s',
    pass: (c) => {
      const px = spot(c.base, c.quote);
      const p5 = priceAt(c.w, c.now - 5_000);
      const p10 = priceAt(c.w, c.now - 10_000);
      return p5 !== undefined && p10 !== undefined && px > p5 && px > p10;
    },
  },
  { id: 'F7', label: 'impact estimé de notre achat < 1 %', pass: (c) => buyImpactPct(c.quote / 1e9, c.positionSol) < 1 },
];

/**
 * Règle C de l'autre session (pumpswap-shadow.ts, pré-enregistrée pour le 26/11), recopiée pour le banc hors ligne
 * avec UNE SEULE horloge (temps chaîne slot × 400 ms) : achats nets ≥ 1 % de la réserve SOL, pool vu depuis ≥ 15 min,
 * ≥ 5 acheteurs distincts sur 60 s, plus gros acheteur ≤ 50 % des achats.
 */
export function ruleCPass(c: FilterCtx): boolean {
  if ((c.netSol ?? 0) < 0.01 * (c.quote / 1e9)) return false;
  if ((c.poolAgeMs ?? 0) < 15 * 60_000) return false;
  return uniqueBuyers(c.w) >= 5 && topBuyerShare(c.w) <= 0.5;
}
