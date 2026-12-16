/** Statistiques du benchmark, sans dépendance. */

export const mean = (a: readonly number[]): number => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

export function stdev(a: readonly number[]): number {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
}

function erf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return Math.sign(x) * y;
}

/**
 * Test t de Welch : les moyennes de a et b diffèrent-elles ?
 * p bilatérale approchée par la loi normale (optimiste sous ~20 échantillons par groupe).
 */
export function welch(a: readonly number[], b: readonly number[]): { t: number; p: number } {
  if (a.length < 2 || b.length < 2) return { t: 0, p: 1 };
  const se = Math.sqrt(stdev(a) ** 2 / a.length + stdev(b) ** 2 / b.length);
  if (se === 0) return { t: 0, p: mean(a) === mean(b) ? 1 : 0 };
  const t = (mean(a) - mean(b)) / se;
  return { t, p: 1 - erf(Math.abs(t) / Math.SQRT2) };
}

/** Générateur déterministe minimal (mulberry32), pour des tirages reproductibles. */
function rng(seed: number): () => number {
  let s = (Math.floor(seed) ^ 0x9e3779b9) | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const quantile = (sorted: readonly number[], q: number): number =>
  sorted.length ? (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0) : 0;

export interface SessionMonteCarlo {
  trades: number;
  runs: number;
  /** PnL réel de la session (somme des trades, SOL). */
  pnlSol: number;
  /** Part des sessions rejouées qui finissent gagnantes. */
  pPositive: number;
  p5: number;
  p50: number;
  p95: number;
  /** PnL réel sans les 3 meilleurs trades : une session « sauvée » par 1 à 3 coups de chance ressort ici. */
  withoutTop3Sol: number;
  /** Part du gain brut apportée par les 3 meilleurs trades (0 à 1 ; 1 si aucun gain). */
  top3Share: number;
}

/**
 * Monte Carlo d'une session (idée « Time Machine » adaptée) : on refait la session `runs` fois en tirant
 * ses propres trades avec remise. Avec `blockSec` > 0, on tire des tranches de temps entières
 * (les trades d'un même moment de marché se ressemblent : tirer trade par trade surestime la confiance).
 */
export function sessionMonteCarlo(
  trades: ReadonlyArray<{ pnlSol: number; openedAt: number }>,
  opts: { runs?: number; seed?: number; blockSec?: number } = {},
): SessionMonteCarlo {
  const runs = opts.runs ?? 10_000;
  const pnls = trades.map((t) => t.pnlSol);
  const pnlSol = pnls.reduce((a, x) => a + x, 0);
  const sortedDesc = [...pnls].sort((a, b) => b - a);
  const top3 = sortedDesc.slice(0, 3).reduce((a, x) => a + Math.max(0, x), 0);
  const gross = pnls.reduce((a, x) => a + Math.max(0, x), 0);
  const base = { trades: pnls.length, runs, pnlSol, withoutTop3Sol: pnlSol - sortedDesc.slice(0, 3).reduce((a, x) => a + x, 0), top3Share: gross > 0 ? top3 / gross : 1 };
  if (pnls.length === 0) return { ...base, runs: 0, pPositive: 0, p5: 0, p50: 0, p95: 0 };

  // tranches : chaque tranche = somme des trades ouverts dans la même fenêtre de temps
  let units = pnls;
  if ((opts.blockSec ?? 0) > 0) {
    const ms = (opts.blockSec ?? 0) * 1000;
    const blocks = new Map<number, number>();
    for (const t of trades) blocks.set(Math.floor(t.openedAt / ms), (blocks.get(Math.floor(t.openedAt / ms)) ?? 0) + t.pnlSol);
    units = [...blocks.values()];
  }
  const next = rng(opts.seed ?? 7);
  const sums: number[] = [];
  for (let i = 0; i < runs; i++) {
    let s = 0;
    for (let j = 0; j < units.length; j++) s += units[Math.floor(next() * units.length)] ?? 0;
    sums.push(s);
  }
  sums.sort((a, b) => a - b);
  return { ...base, pPositive: sums.filter((x) => x > 0).length / runs, p5: quantile(sums, 0.05), p50: quantile(sums, 0.5), p95: quantile(sums, 0.95) };
}

/**
 * P(moyenne de a > moyenne de b) par bootstrap : plus honnête que Welch sur des gains à queue épaisse
 * (quelques +150 % au milieu de −10 %). 0,5 = indiscernable ; > 0,95 = a bat b de façon convaincante.
 */
export function bootstrapBeat(a: readonly number[], b: readonly number[], runs = 10_000, seed = 11): number {
  if (a.length < 2 || b.length < 2) return Number.NaN;
  const next = rng(seed);
  let wins = 0;
  for (let i = 0; i < runs; i++) {
    let sa = 0;
    let sb = 0;
    for (let j = 0; j < a.length; j++) sa += a[Math.floor(next() * a.length)] ?? 0;
    for (let j = 0; j < b.length; j++) sb += b[Math.floor(next() * b.length)] ?? 0;
    if (sa / a.length > sb / b.length) wins++;
  }
  return wins / runs;
}

/**
 * Bootstrap apparié par heure : `diffs[h]` = résultat de la règle − résultat de la référence sur l'heure h.
 * Renvoie P(somme des écarts > 0) en retirant les heures avec remise. Les deux règles voient les mêmes heures :
 * on compare à marché égal, et une règle qui prend moins de trades n'est pas avantagée.
 */
export function pairedBootstrap(diffs: readonly number[], runs = 10_000, seed = 13): number {
  if (diffs.length < 2) return Number.NaN;
  const next = rng(seed);
  let wins = 0;
  for (let i = 0; i < runs; i++) {
    let s = 0;
    for (let j = 0; j < diffs.length; j++) s += diffs[Math.floor(next() * diffs.length)] ?? 0;
    if (s > 0) wins++;
  }
  return wins / runs;
}
