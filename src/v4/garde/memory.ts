/**
 * GARDE — mémoire commune aux modules (calcul pur sur le flux, aucun appel réseau).
 *
 *  - par pool : premiers acheteurs distincts (et ce qu'ils ont revendu), avoirs nets observés par portefeuille,
 *    prix échantillonné chaque seconde (10 min), plus haut, retraits / dépôts de liquidité déduits de √k,
 *    ventes récentes, effondrement (chute ≥ 50 % depuis le plus haut ou retrait ≥ 30 % de la liquidité) ;
 *  - par portefeuille (toutes pools, gardée d'une séance à l'autre, 7 jours) : indices datés
 *      goodEarly       acheteur précoce d'un pool qui a ensuite pris ≥ +30 %
 *      soldBeforeDump  a vendu dans les 2 min avant l'effondrement d'un pool
 *      rugLinked       premier acheteur d'un pool effondré ET vendeur avant l'effondrement
 *      clusterBuy      a acheté dans la même fenêtre de 2 s que ≥ 2 autres portefeuilles (même pool)
 *      syncSell        a vendu dans la même fenêtre de 2 s que ≥ 2 autres portefeuilles (même pool)
 *      creator         est le créateur d'un pool (sonde on-chain)
 *    Règle de prudence : un portefeuille n'est « suspect » qu'avec ≥ 2 FAMILLES d'indices indépendantes
 *    (timing, ventes synchronisées, historique d'effondrements, lien créateur). Une source de financement commune
 *    n'est pas observée ici (elle demanderait l'historique des transferts) et ne suffirait de toute façon jamais seule.
 *  - par créateur : pools créés et pools effondrés (alimenté par la sonde on-chain, en direct seulement).
 *
 * Chaque indice est daté (temps chaîne) et une requête ne voit que les indices ANTÉRIEURS à « maintenant » : rejouer
 * une journée passée avec une mémoire construite plus tard ne donne pas d'information sur le futur.
 */
import type { Swap } from '../../2-parser/pumpswap';
import type { PoolBook } from '../../3-strategy/pumpswap-momentum';
import type { Market } from '../market';
import { GARDE, type GardeParams } from './config';

export type WalletKind = 'goodEarly' | 'soldBeforeDump' | 'rugLinked' | 'clusterBuy' | 'syncSell' | 'creator';
/** Familles indépendantes d'indices (un portefeuille suspect en cumule ≥ 2). */
export const FAMILY: Record<WalletKind, string | null> = {
  goodEarly: null,
  soldBeforeDump: 'historique',
  rugLinked: 'historique',
  clusterBuy: 'timing',
  syncSell: 'ventes synchronisées',
  creator: 'lien créateur',
};

export interface LiqEv {
  tc: number;
  kind: 'retrait' | 'dépôt';
  ratio: number;
}

export interface PoolMem {
  firstBuyers: Map<string, { sol: number; tc: number; px: number; credited: boolean }>;
  earlyBought: number;
  earlySold: number;
  /** Tokens nets achetés par portefeuille depuis que le pool est suivi (avoirs observés, pas l'offre totale). */
  holders: Map<string, number>;
  prices: Array<{ tc: number; px: number }>;
  peakPx: number;
  /** Plus haute réserve SOL vue (SOL). */
  peakReserveSol: number;
  lastK?: number;
  lastTc: number;
  liq: LiqEv[];
  sells: Array<{ tc: number; user: string; sol: number }>;
  collapsed: boolean;
  flagged: Map<WalletKind, Set<string>>;
  creator?: string;
}

export interface ProbeInfo {
  creator?: string;
  creatorIsProgram?: boolean;
  lpCreatorShare?: number;
  lpBurnedShare?: number;
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  tokenProgram?: string;
  tokenExtensions?: string[];
}

const PRICE_KEEP_MS = 10 * 60_000;
const SELL_KEEP_MS = 180_000;

export class GardeMemory {
  readonly pools = new Map<string, PoolMem>();
  readonly wallets = new Map<string, Array<[number, WalletKind]>>();
  readonly creators = new Map<string, { pools: string[]; rugs: number[] }>();
  readonly probes = new Map<string, ProbeInfo>();
  /** Effondrements de pools vus (temps chaîne) : sert au disjoncteur (marché dangereux). */
  readonly collapses: Array<{ tc: number; pool: string }> = [];

  constructor(
    readonly book: PoolBook,
    readonly market: Market,
    readonly p: GardeParams = GARDE,
  ) {}

  pool(pool: string): PoolMem {
    let m = this.pools.get(pool);
    if (!m) {
      m = { firstBuyers: new Map(), earlyBought: 0, earlySold: 0, holders: new Map(), prices: [], peakPx: 0, peakReserveSol: 0, lastTc: 0, liq: [], sells: [], collapsed: false, flagged: new Map() };
      this.pools.set(pool, m);
    }
    return m;
  }

  private mark(pool: PoolMem, wallet: string, kind: WalletKind, tc: number): void {
    const set = pool.flagged.get(kind) ?? new Set<string>();
    if (set.has(wallet)) return;
    set.add(wallet);
    pool.flagged.set(kind, set);
    const l = this.wallets.get(wallet) ?? [];
    l.push([tc, kind]);
    if (l.length > 50) l.shift();
    this.wallets.set(wallet, l);
  }

  /** À appeler après book.apply(s) accepté et market.add(s) ; `now` = temps chaîne du carnet. */
  onSwap(s: Swap, now: number): void {
    const st = this.book.get(s.pool);
    if (!st || !(st.base > 0) || !(st.quote > 0)) return;
    const m = this.pool(s.pool);
    const W = this.p.wallets;
    const px = st.quote / st.base;
    const sol = s.quote / 1e9;

    // 1. liquidité : un swap ne fait jamais baisser √k (les frais le font monter) → baisse = retrait, hausse = dépôt
    const preK = Math.sqrt(s.poolBase * s.poolQuote);
    if (m.lastK !== undefined && m.lastK > 0 && preK > 0) {
      const ratio = preK / m.lastK;
      if (Math.abs(ratio - 1) >= this.p.rug.liqThreshold) {
        m.liq.push({ tc: now, kind: ratio < 1 ? 'retrait' : 'dépôt', ratio });
        if (ratio <= 0.7) this.collapse(s.pool, m, now);
      }
    }
    m.lastK = Math.sqrt(st.base * st.quote);
    m.liq = m.liq.filter((e) => e.tc >= now - 2 * 3600_000);
    m.lastTc = now;

    // 2. prix (1 échantillon par seconde) et plus haut
    const last = m.prices.at(-1);
    if (!last || now - last.tc >= 1000) m.prices.push({ tc: now, px });
    else last.px = px;
    while (m.prices.length && (m.prices[0]?.tc ?? now) < now - PRICE_KEEP_MS) m.prices.shift();
    m.peakPx = Math.max(m.peakPx, px);
    m.peakReserveSol = Math.max(m.peakReserveSol, st.quote / 1e9);
    if (!m.collapsed && m.peakPx > 0 && px <= m.peakPx * (1 - W.dumpDrop) && m.prices.length >= 5) this.collapse(s.pool, m, now);

    // 3. acheteurs précoces, avoirs observés, ventes
    const tokens = s.base;
    if (s.isBuy) {
      m.holders.set(s.user, (m.holders.get(s.user) ?? 0) + tokens);
      if (!m.firstBuyers.has(s.user) && m.firstBuyers.size < W.earlyBuyers) {
        m.firstBuyers.set(s.user, { sol, tc: now, px, credited: false });
        m.earlyBought += sol;
      }
    } else {
      m.holders.set(s.user, (m.holders.get(s.user) ?? 0) - tokens);
      if (m.firstBuyers.has(s.user)) m.earlySold += sol;
      m.sells.push({ tc: now, user: s.user, sol });
      while (m.sells.length && (m.sells[0]?.tc ?? now) < now - SELL_KEEP_MS) m.sells.shift();
    }
    for (const [w, b] of m.firstBuyers)
      if (!b.credited && px >= b.px * W.goodEarlyRise) {
        b.credited = true;
        this.mark(m, w, 'goodEarly', now);
      }
    if (m.creator && s.user === m.creator) this.mark(m, s.user, 'creator', now);

    // 4. coordination : ≥ 3 portefeuilles distincts du même côté dans la même fenêtre de 2 s
    const same = this.market.window(s.pool, now, W.clusterMs).filter((t) => t.isBuy === s.isBuy);
    const users = new Set(same.map((t) => t.user));
    if (users.size >= W.clusterMin) for (const u of users) this.mark(m, u, s.isBuy ? 'clusterBuy' : 'syncSell', now);
  }

  private collapse(pool: string, m: PoolMem, now: number): void {
    if (m.collapsed) return;
    m.collapsed = true;
    // indicateur de marché (disjoncteur, mise) : pools comparables aux nôtres seulement ; la mémoire des portefeuilles, elle, apprend de tous
    if (m.peakReserveSol >= this.p.breaker.minPoolSol && this.market.ageMs(pool, now) >= this.p.breaker.minPoolAgeMs) {
      this.collapses.push({ tc: now, pool });
      while (this.collapses.length > 500) this.collapses.shift();
    }
    const before = m.sells.filter((x) => x.tc >= now - this.p.wallets.soldBeforeMs);
    for (const x of before) {
      this.mark(m, x.user, 'soldBeforeDump', now);
      if (m.firstBuyers.has(x.user)) this.mark(m, x.user, 'rugLinked', now);
    }
    if (m.creator) {
      const c = this.creators.get(m.creator) ?? { pools: [], rugs: [] };
      c.rugs.push(now);
      this.creators.set(m.creator, c);
    }
  }

  /** Résultat de la sonde on-chain (créateur, autorités, jetons LP). En direct seulement. */
  ingestProbe(pool: string, info: ProbeInfo): void {
    this.probes.set(pool, info);
    if (info.creator && info.creatorIsProgram === false) {
      const m = this.pool(pool);
      m.creator = info.creator;
      const c = this.creators.get(info.creator) ?? { pools: [], rugs: [] };
      if (!c.pools.includes(pool)) c.pools.push(pool);
      this.creators.set(info.creator, c);
    }
  }

  /** Indices d'un portefeuille antérieurs à `now` (et de moins de memoryDays). */
  walletKinds(wallet: string, now: number): Set<WalletKind> {
    const min = now - this.p.wallets.memoryDays * 86_400_000;
    return new Set((this.wallets.get(wallet) ?? []).filter(([t]) => t <= now && t >= min).map(([, k]) => k));
  }

  /** Suspect = au moins `minIndices` familles d'indices INDÉPENDANTES (jamais un seul indice). */
  isSuspect(wallet: string, now: number): boolean {
    const fams = new Set<string>();
    const kinds = this.walletKinds(wallet, now);
    for (const k of kinds) {
      const f = FAMILY[k];
      if (f) fams.add(f);
    }
    // « historique » : un seul effondrement ne suffit pas pour cette famille, il en faut 2 (ou un rugLinked)
    if (fams.has('historique') && !kinds.has('rugLinked')) {
      const min = now - this.p.wallets.memoryDays * 86_400_000;
      const n = (this.wallets.get(wallet) ?? []).filter(([t, k]) => k === 'soldBeforeDump' && t <= now && t >= min).length;
      if (n < 2) fams.delete('historique');
    }
    return fams.size >= this.p.wallets.minIndices;
  }

  /** Effondrements passés du créateur du pool (avant `now`). */
  creatorRugs(pool: string, now: number): number | undefined {
    const c = this.pools.get(pool)?.creator;
    if (!c) return undefined;
    return (this.creators.get(c)?.rugs ?? []).filter((t) => t < now).length;
  }

  /** Volatilité : écart-type des rendements 1 s (en %) sur `ms`. NaN si < 10 points. */
  volPct(pool: string, now: number, ms = 60_000): number {
    const ps = (this.pools.get(pool)?.prices ?? []).filter((x) => x.tc > now - ms);
    if (ps.length < 10) return Number.NaN;
    const r: number[] = [];
    for (let i = 1; i < ps.length; i++) {
      const a = ps[i - 1]?.px ?? 0;
      const b = ps[i]?.px ?? 0;
      if (a > 0 && b > 0) r.push(Math.log(b / a));
    }
    if (r.length < 5) return Number.NaN;
    const mu = r.reduce((x, y) => x + y, 0) / r.length;
    return Math.sqrt(r.reduce((x, y) => x + (y - mu) ** 2, 0) / r.length) * 100;
  }

  /** Variation de prix sur `ms` (%), et plus haut de la fenêtre. */
  priceMove(pool: string, now: number, ms: number): { changePct: number; fromPeakPct: number; risePct: number } {
    const ps = (this.pools.get(pool)?.prices ?? []).filter((x) => x.tc > now - ms);
    const cur = ps.at(-1)?.px ?? 0;
    const first = ps[0]?.px ?? 0;
    const peak = Math.max(0, ...ps.map((x) => x.px));
    const low = Math.min(...ps.map((x) => x.px), cur || Infinity);
    return {
      changePct: first > 0 ? (cur / first - 1) * 100 : 0,
      fromPeakPct: peak > 0 ? (cur / peak - 1) * 100 : 0,
      risePct: low > 0 && Number.isFinite(low) ? (peak / low - 1) * 100 : 0,
    };
  }

  /** Part de l'offre OBSERVÉE (réserve du pool + avoirs nets vus) détenue par le plus gros portefeuille. */
  topHolderShare(pool: string): number {
    const m = this.pools.get(pool);
    const st = this.book.get(pool);
    if (!m || !st) return 0;
    let top = 0;
    let sum = 0;
    for (const v of m.holders.values())
      if (v > 0) {
        top = Math.max(top, v);
        sum += v;
      }
    const supply = sum + st.base;
    return supply > 0 ? top / supply : 0;
  }

  forget(keep: (pool: string) => boolean): void {
    for (const k of this.pools.keys()) if (!keep(k)) this.pools.delete(k);
  }

  // ── persistance (portefeuilles et créateurs seulement ; l'état des pools est reconstruit à chaque séance) ──
  toJSON(now: number): { wallets: Array<[string, Array<[number, WalletKind]>]>; creators: Array<[string, { pools: string[]; rugs: number[] }]> } {
    const min = now - this.p.wallets.memoryDays * 86_400_000;
    const wallets = [...this.wallets]
      .map(([w, ev]) => [w, ev.filter(([t]) => t >= min)] as [string, Array<[number, WalletKind]>])
      .filter(([, ev]) => ev.length)
      .sort((a, b) => (b[1].at(-1)?.[0] ?? 0) - (a[1].at(-1)?.[0] ?? 0))
      .slice(0, this.p.wallets.maxWallets);
    return { wallets, creators: [...this.creators] };
  }

  load(j: ReturnType<GardeMemory['toJSON']>): void {
    for (const [w, ev] of j.wallets ?? []) this.wallets.set(w, ev);
    for (const [c, v] of j.creators ?? []) this.creators.set(c, v);
  }
}
