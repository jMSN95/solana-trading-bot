/**
 * GARDE M4 — gestion du capital (profil BALANCED). Calcul pur : rend une mise et le détail de chaque facteur.
 *
 * Mise = capital × 2 % × facteurs (qualité, wallets, organique, volatilité, slippage estimé, performance récente,
 * marché dangereux) puis plafonds : 5 % par position, impact de revente ≤ 1 %, exposition totale ≤ 60 %,
 * réserve liquide ≥ 25 %, tokens corrélés ≤ 15 %. Jamais de mise fixe aveugle au risque, jamais de renfort d'une
 * position ouverte (pas de moyenne à la baisse : un pool déjà en position est refusé avant d'arriver ici).
 * Hausse encadrée (× 1,25) seulement si TOUT est au vert. Une mise sous le minimum après plafonds = refus.
 *
 * M1 (rug 35–59 → mise ÷ 2) et M5 (perte max par position selon le stop) s'appliquent ici aussi, chacun selon
 * son propre interrupteur : sans M4, la mise de base est fixe (capital × 2 %), sans plafonds d'exposition.
 */
import { GARDE, type GardeParams, type ModuleSet } from './config';

export interface SizingInput {
  capital: number;
  balance: number;
  /** SOL engagés (positions ouvertes + achats en attente). */
  exposure: number;
  /** SOL engagés sur des tokens corrélés à celui-ci. */
  correlatedExposure: number;
  quality: number;
  rug: number;
  wallet: number;
  organic: number;
  volPct: number;
  roundTripLossPct: number;
  /** Plus grosse mise dont l'impact de revente reste ≤ maxExitImpactPct (SOL). */
  maxSizeByImpact: number;
  slPct: number;
  lossRun: number;
  dangerous: boolean;
  /** PnL (SOL) des derniers trades GARDE de cette stratégie, du plus ancien au plus récent. */
  recentPnls: number[];
  /** Facteur du jour de New York (dimanche × 0,5), appliqué comme au PORTEFEUILLE. */
  dayFactor: number;
}

export interface Sizing {
  size: number;
  factors: Record<string, number>;
  refused: string | null;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export function sizeFor(i: SizingInput, mods: ModuleSet, p: GardeParams = GARDE): Sizing {
  const C = p.capital;
  const f: Record<string, number> = { base: (i.capital * C.basePct) / 100 };
  if (mods.M4) {
    f.qualite = clamp((i.quality - 40) / 40, 0.25, 1);
    f.wallets = clamp(i.wallet / 80, 0.5, 1);
    f.organique = clamp(i.organic / 70, 0.5, 1);
    f.volatilite = Number.isFinite(i.volPct) && i.volPct > 0 ? clamp(C.targetVolPct / i.volPct, 0.5, 1) : 0.75;
    f.slippage = Number.isFinite(i.roundTripLossPct) ? clamp(1 - i.roundTripLossPct / 5, 0.3, 1) : 0.3;
    const recent = i.recentPnls.slice(-5);
    const expect = recent.length >= 5 ? recent.reduce((a, x) => a + x, 0) / recent.length : 0;
    f.performance = (i.lossRun >= 2 ? 0.5 : 1) * (expect < 0 ? 0.75 : 1);
    f.marche = i.dangerous ? 0.5 : 1;
    const allGreen = i.quality >= 80 && i.rug < 20 && i.wallet >= 80 && i.organic >= 80 && !i.dangerous && i.lossRun === 0 && !i.recentPnls.slice(-3).some((x) => x < 0);
    if (allGreen) f.hausseEncadree = C.boost;
  }
  if (mods.M1 && i.rug >= p.rug.reduce && i.rug < p.rug.block) f.rugIntermediaire = 0.5;
  if (i.dayFactor !== 1) f.jourNY = i.dayFactor;
  let size = Object.values(f).reduce((a, x) => a * x, 1);
  const caps: Record<string, number> = {};
  if (mods.M4) {
    caps.position = (i.capital * C.maxPositionPct) / 100;
    caps.liquidite = i.maxSizeByImpact;
    caps.exposition = (i.capital * C.maxExposurePct) / 100 - i.exposure;
    caps.reserve = i.balance - (i.capital * C.minCashPct) / 100;
    caps.correles = (i.capital * C.maxCorrelatedPct) / 100 - i.correlatedExposure;
  }
  if (mods.M5 && i.slPct > 0) caps.perteMaxPosition = (i.capital * p.losses.maxLossPerPositionPct) / i.slPct;
  let binding: string | null = null;
  for (const [k, v] of Object.entries(caps))
    if (v < size) {
      size = v;
      binding = k;
    }
  for (const [k, v] of Object.entries(caps)) f[`plafond:${k}`] = Number(v.toFixed(4));
  if (!(size >= C.minSizeSol)) return { size: 0, factors: f, refused: `mise < ${C.minSizeSol} SOL après ${binding ? `plafond « ${binding} »` : 'facteurs de risque'}` };
  return { size, factors: f, refused: null };
}

/** Plus grosse mise (SOL) dont l'impact de revente reste ≤ maxPct (recherche dichotomique, impact croissant). */
export function maxSizeByImpact(impactOf: (size: number) => number, maxPct: number, hi: number): number {
  if (!(impactOf(hi) > maxPct)) return hi;
  let lo = 0;
  let h = hi;
  for (let k = 0; k < 30; k++) {
    const mid = (lo + h) / 2;
    if (impactOf(mid) > maxPct || !Number.isFinite(impactOf(mid))) h = mid;
    else lo = mid;
  }
  return lo;
}
