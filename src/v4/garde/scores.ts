/**
 * GARDE — scores (calculs purs, aucun effet de bord). Convention :
 *   M1 rug        0–100, 100 = risque CRITIQUE  (35 réduire, 60 interdire, 80 sortir)
 *   M2 wallets    0–100, 100 = acheteurs sains
 *   M3 organique  0–100, 100 = volume organique
 *   M7 qualité    0–100, 100 = meilleur token ; + anomalies et blocages durs
 * Chaque score rend ses composantes (`parts`) pour le journal : on sait toujours POURQUOI.
 * Règles de la mission : une grosse liquidité ou un gros volume ne rendent JAMAIS un token « sûr » (aucun point de
 * rug n'est retiré pour ça) ; un volume élevé seul ne déclenche jamais un achat (les scores ne font que refuser
 * ou réduire, le déclencheur reste celui de la stratégie, inchangé).
 */
import type { Market } from '../market';
import { GARDE, type GardeParams } from './config';
import type { GardeMemory } from './memory';

export interface Score {
  score: number;
  parts: Record<string, number>;
  notes: string[];
}

const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const sum = (o: Record<string, number>) => Object.values(o).reduce((a, x) => a + x, 0);

// ─────────────────────────── M2 wallets ───────────────────────────
export function walletScore(mem: GardeMemory, m: Market, pool: string, now: number): Score & { suspectShare: number } {
  const w = m.window(pool, now, 60_000).filter((t) => t.isBuy);
  const notes: string[] = [];
  if (!w.length) return { score: 50, parts: { neutre: 50 }, notes: ['aucun achat sur 60 s : score neutre'], suspectShare: 0 };
  const by = new Map<string, number>();
  for (const t of w) by.set(t.user, (by.get(t.user) ?? 0) + t.sol);
  const tot = [...by.values()].reduce((a, x) => a + x, 0) || 1;
  const pm = mem.pools.get(pool);
  const clustered = pm?.flagged.get('clusterBuy') ?? new Set<string>();
  let suspect = 0;
  let cluster = 0;
  let good = 0;
  for (const [u, sol] of by) {
    if (mem.isSuspect(u, now)) suspect += sol;
    if (clustered.has(u)) cluster += sol;
    if (mem.walletKinds(u, now).has('goodEarly')) good++;
  }
  const suspectShare = suspect / tot;
  const parts: Record<string, number> = {
    base: 100,
    suspects: -60 * suspectShare,
    // achats groupés seuls : un indice, jamais une preuve → pénalité légère
    groupes: -15 * (cluster / tot),
    acheteursPertinents: Math.min(10, 5 * good),
  };
  const creator = pm?.creator;
  if (creator) {
    const cw = m.window(pool, now, 300_000).filter((t) => t.user === creator);
    if (cw.some((t) => !t.isBuy)) parts.createurVend = -30;
    else if (cw.length) parts.createurAchete = -10;
  }
  if (pm && pm.earlyBought > 0 && pm.earlySold / pm.earlyBought >= 0.5) parts.premiersAcheteursSortis = -10;
  if (suspectShare > 0) notes.push(`${(suspectShare * 100).toFixed(0)} % des achats par des portefeuilles suspects (≥ 2 indices indépendants)`);
  return { score: clamp(sum(parts), 0, 100), parts, notes, suspectShare };
}

// ─────────────────────────── M3 volume organique ───────────────────────────
export function organicScore(m: Market, pool: string, now: number): Score & { wash: boolean } {
  const w = m.window(pool, now, 60_000);
  if (w.length < 3) return { score: 20, parts: { activiteFaible: 20 }, notes: ['moins de 3 swaps sur 60 s'], wash: false };
  const buyers = new Set(w.filter((t) => t.isBuy).map((t) => t.user));
  const sellers = new Set(w.filter((t) => !t.isBuy).map((t) => t.user));
  const vol = w.reduce((a, t) => a + t.sol, 0) || 1e-12;
  // tailles identiques (±1 %) entre portefeuilles différents : signe de scripts
  let dup = 0;
  for (const t of w) if (w.some((o) => o !== t && o.user !== t.user && Math.abs(o.sol - t.sol) <= 0.01 * Math.max(t.sol, 1e-9))) dup++;
  // allers-retours : portefeuilles qui achètent ET vendent dans la fenêtre (wash / circulaire)
  const per = new Map<string, number>();
  for (const t of w) per.set(t.user, (per.get(t.user) ?? 0) + t.sol);
  let rt = 0;
  for (const u of buyers) if (sellers.has(u)) rt += per.get(u) ?? 0;
  const rtShare = rt / vol;
  const top3 = [...per.values()].sort((a, b) => b - a).slice(0, 3).reduce((a, x) => a + x, 0) / vol;
  const w15 = m.window(pool, now, 15_000);
  const vol15 = w15.reduce((a, t) => a + t.sol, 0);
  const buyers15 = new Set(w15.filter((t) => t.isBuy).map((t) => t.user)).size;
  const spike = vol15 * 4 > 2.5 * vol && buyers15 <= 2;
  const parts = {
    independants: 25 * clamp((buyers.size + sellers.size) / 12),
    frequence: 10 * clamp(w.length / 20),
    tailles: 15 * (1 - dup / w.length),
    allersRetours: 20 * (1 - clamp(rtShare)),
    concentration: 20 * (1 - clamp((top3 - 0.3) / 0.7)),
    picSansAcheteurs: spike ? 0 : 10,
  };
  const wash = rtShare > 0.4 && top3 > 0.6;
  const notes = [...(wash ? ['wash trading probable (allers-retours > 40 % et 3 portefeuilles > 60 % du volume)'] : []), ...(spike ? ['pic de volume sans nouveaux acheteurs'] : [])];
  return { score: clamp(sum(parts), 0, 100), parts, notes, wash };
}

// ─────────────────────────── M1 rug ───────────────────────────
const RISKY_EXT = ['transferHook', 'permanentDelegate', 'transferFeeConfig', 'nonTransferable', 'defaultAccountState', 'pausableConfig'];

export function rugScore(mem: GardeMemory, m: Market, pool: string, now: number, suspectShare = 0, p: GardeParams = GARDE): Score {
  const parts: Record<string, number> = {};
  const notes: string[] = [];
  const pm = mem.pools.get(pool);
  // retraits de liquidité déduits du flux (√k)
  const wd = (pm?.liq ?? []).filter((e) => e.kind === 'retrait' && e.tc >= now - p.rug.liqWindowMs && e.tc <= now);
  if (wd.length) {
    const minR = Math.min(...wd.map((e) => e.ratio));
    parts.retraitLiquidite = Math.min(50, 25 + (minR <= 0.7 ? 25 : minR <= 0.9 ? 15 : 0));
    notes.push(`${wd.length} retrait(s) de liquidité en 30 min (√k au plus bas × ${minR.toFixed(2)})`);
  }
  const rr = m.reserveRatio(pool, now, 60_000);
  if (rr < 0.8) parts.chuteReserve = 20;
  else if (rr < 0.9) parts.chuteReserve = 10;
  const mv = mem.priceMove(pool, now, 60_000);
  if (mv.fromPeakPct <= -30) parts.krach60s = 20;
  // état on-chain (sonde, en direct seulement) — inconnu n'est jamais « sûr »
  const pr = mem.probes.get(pool);
  if (!pr) parts.onchainInconnu = p.rug.unknownPenalty;
  else {
    if (pr.creatorIsProgram === false) parts.poolCreeParPortefeuille = 10;
    if ((pr.lpCreatorShare ?? 0) > 0.5) parts.lpChezCreateur = 10;
    if (pr.mintAuthority) parts.autoriteCreation = 15;
    if (pr.freezeAuthority) parts.autoriteGel = 20;
    const ext = (pr.tokenExtensions ?? []).filter((e) => RISKY_EXT.includes(e));
    if (ext.length) {
      parts.extensionsRisquees = 15;
      notes.push(`extensions Token-2022 : ${ext.join(', ')}`);
    }
  }
  const cr = mem.creatorRugs(pool, now);
  if (cr !== undefined && cr >= 2) parts.historiqueCreateur = 40;
  else if (cr === 1) parts.historiqueCreateur = 25;
  if (pm?.creator && m.window(pool, now, 300_000).some((t) => !t.isBuy && t.user === pm.creator)) parts.createurVend = 20;
  const top = mem.topHolderShare(pool);
  if (top > 0.2) parts.grosDetenteur = 20;
  else if (top > 0.1) parts.grosDetenteur = 10;
  // ventes coordonnées : ≥ 3 vendeurs distincts dans une même fenêtre de 2 s sur les 30 dernières secondes
  const sells = m.window(pool, now, 30_000).filter((t) => !t.isBuy);
  for (const s of sells) {
    const near = new Set(sells.filter((o) => Math.abs(o.tc - s.tc) <= p.wallets.clusterMs).map((o) => o.user));
    if (near.size >= p.wallets.clusterMin) {
      parts.ventesCoordonnees = 15;
      break;
    }
  }
  if (suspectShare >= 0.3) parts.acheteursSuspects = 10;
  if (pm && pm.earlyBought > 0 && pm.earlySold / pm.earlyBought >= 0.5) parts.premiersAcheteursSortis = 10;
  return { score: Math.min(100, sum(parts)), parts, notes };
}

export type RugLevel = 'faible' | 'intermédiaire' | 'élevé' | 'critique';
export function rugLevel(score: number, p: GardeParams = GARDE): RugLevel {
  return score >= p.rug.critical ? 'critique' : score >= p.rug.block ? 'élevé' : score >= p.rug.reduce ? 'intermédiaire' : 'faible';
}

// ─────────────────────────── M7 qualité, liquidité, anomalies ───────────────────────────
export interface Quality extends Score {
  anomalies: string[];
  /** Raison d'un refus dur (liquidité de sortie, retrait récent, ≥ 2 anomalies, score trop bas) ; null = permis. */
  block: string | null;
  roundTripLossPct: number;
  exitImpactPct: number;
}

export function qualityScore(mem: GardeMemory, m: Market, pool: string, now: number, size: number, s: { rug: number; wallet: number; organic: number }, p: GardeParams = GARDE): Quality {
  const Q = p.quality;
  const st = m.book.get(pool);
  const reserve = (st?.quote ?? 0) / 1e9;
  const rt = m.roundTripSol(pool, size);
  const loss = Number.isFinite(rt) && size > 0 ? (1 - rt / size) * 100 : Number.POSITIVE_INFINITY;
  const impact = m.resaleImpactPct(pool, size);
  const f60 = m.stats(pool, now, 60_000);
  const vol60 = f60.buySol + f60.sellSol;
  const sigma = mem.volPct(pool, now);
  const mv = mem.priceMove(pool, now, 60_000);
  const parts = {
    liquiditeExecutable: 20 * clamp((Q.maxRoundTripLossPct - loss) / Q.maxRoundTripLossPct),
    capaciteRevente: Number.isFinite(impact) && impact < Q.maxExitImpactPct / 2 ? 5 : 0,
    age: 10 * clamp(m.ageMs(pool, now) / (30 * 60_000)),
    acheteurs: 10 * clamp(f60.buyers / 10),
    concentration: 10 * (1 - clamp(f60.topShare)),
    organique: 0.15 * s.organic,
    stabilitePrix: Number.isFinite(sigma) ? 10 * clamp(1 - sigma / 3) : 3,
    walletsCreateur: 0.1 * s.wallet + 0.05 * (100 - s.rug),
    volumeSurLiquidite: reserve > 0 && vol60 / reserve >= 0.005 && vol60 / reserve <= 0.2 ? 5 : 0,
  };
  const anomalies: string[] = [];
  if (mv.risePct >= 15 && mv.fromPeakPct <= -10) anomalies.push('pump & dump');
  if (mv.changePct >= 8 && f60.buyers <= 3) anomalies.push('hausse artificielle (peu d’acheteurs)');
  if (m.bigSell(pool, now, 30_000, 2, 2)) anomalies.push('vente massive');
  if (loss > Q.maxRoundTripLossPct) anomalies.push('écart prix affiché / exécutable');
  if (f60.net > 0 && (m.reserveRatio(pool, now, 60_000) < 0.97 || mv.changePct <= -5)) anomalies.push('signaux contradictoires (achats nets mais réserve / prix en baisse)');
  const score = clamp(sum(parts), 0, 100);
  const recentWd = (mem.pools.get(pool)?.liq ?? []).some((e) => e.kind === 'retrait' && e.tc >= now - Q.recentWithdrawalMs && e.tc <= now);
  const block =
    !Number.isFinite(impact) || impact > Q.maxExitImpactPct || loss > Q.maxRoundTripLossPct
      ? 'liquidité de sortie insuffisante'
      : recentWd
        ? 'retrait de liquidité récent'
        : anomalies.length > Q.maxAnomalies
          ? `anomalies : ${anomalies.join(' + ')}`
          : score < Q.min
            ? `qualité < ${Q.min}`
            : null;
  return { score, parts, notes: [], anomalies, block, roundTripLossPct: loss, exitImpactPct: impact };
}
