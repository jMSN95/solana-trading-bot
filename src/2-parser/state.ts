/** Agrège le flux d'événements en état par token. */
import type { Curve, MarketEvent, TokenView } from '../types';
import { isSolQuote } from '../../config/programs';
import { freshCurve, isConsistentCurve, multiple, price, progressPct } from './curve';

interface TokenState {
  mint: string;
  symbol: string;
  creator: string;
  seenCreation: boolean;
  createdAt: number;
  curve: Curve;
  buys: number;
  sells: number;
  buyers: Set<string>;
  /** SOL acheté par les acheteurs autres que le créateur. */
  outsideBuySol: number;
  outsideBuyers: Set<string>;
  netSol: number;
  volumeSol: number;
  creatorSold: boolean;
  migrated: boolean;
  lastActivity: number;
  quoteMint?: string;
  mayhemMode: boolean;
  feeBps?: number;
  createSlot?: number;
  /** Slot du trade le plus récent appliqué (la courbe correspond à ce slot). */
  curveSlot?: number;
  createChainTs?: number;
  trades: number;
  /** Prix récents (fenêtre de nervosité), bornés en taille. */
  prices: Array<{ ts: number; price: number }>;
  /** 20 premiers achats hors créateur (bundles, concentration). */
  earlyBuys: Array<{ trader: string; sol: number; slot?: number; ts: number; chainTs?: number }>;
}

/** Fenêtre de la nervosité et taille max de l'historique gardé par token. */
export const NERVOSITY_WINDOW_MS = 30_000;
const MAX_PRICES = 400;
const EARLY_BUYS = 20;

/** Nervosité = moyenne des variations relatives entre prix consécutifs (null si < 2 prix). */
export function nervosity(prices: readonly number[]): number | null {
  if (prices.length < 2) return null;
  let s = 0;
  for (let i = 1; i < prices.length; i++) {
    const a = prices[i - 1] ?? 0;
    const b = prices[i] ?? 0;
    if (a > 0) s += Math.abs(b - a) / a;
  }
  return s / (prices.length - 1);
}

/** Plus grand groupe de wallets distincts dont les montants sont à ±tol l'un de l'autre. */
export function microBuyCluster(buys: ReadonlyArray<{ trader: string; sol: number }>, tol = 0.03): number {
  const xs = buys.filter((b) => b.sol > 0).sort((a, b) => a.sol - b.sol);
  let best = 0;
  let lo = 0;
  for (let hi = 0; hi < xs.length; hi++) {
    while ((xs[hi]?.sol ?? 0) > (xs[lo]?.sol ?? 0) * (1 + 2 * tol)) lo++;
    best = Math.max(best, new Set(xs.slice(lo, hi + 1).map((b) => b.trader)).size);
  }
  return best;
}

export class MarketState {
  private readonly tokens = new Map<string, TokenState>();

  get size(): number {
    return this.tokens.size;
  }

  has(mint: string): boolean {
    return this.tokens.has(mint);
  }

  private ensure(mint: string, ts: number): TokenState {
    let t = this.tokens.get(mint);
    if (!t) {
      t = {
        mint,
        symbol: mint.slice(0, 6),
        creator: '',
        seenCreation: false,
        createdAt: ts,
        curve: freshCurve(),
        buys: 0,
        sells: 0,
        buyers: new Set(),
        outsideBuySol: 0,
        outsideBuyers: new Set(),
        netSol: 0,
        volumeSol: 0,
        creatorSold: false,
        migrated: false,
        lastActivity: ts,
        mayhemMode: false,
        trades: 0,
        prices: [],
        earlyBuys: [],
      };
      this.tokens.set(mint, t);
    }
    return t;
  }

  /** Applique l'événement ; renvoie le mint concerné (ou undefined pour un tick). */
  apply(e: MarketEvent): string | undefined {
    switch (e.kind) {
      case 'create': {
        const t = this.ensure(e.mint, e.ts);
        // création rattrapée après une coupure, token déjà vu : on garde son âge réel (premier événement vu), pas l'heure du rattrapage
        const createdAt = e.recovered && t.trades > 0 ? Math.min(t.createdAt, e.ts) : e.ts;
        Object.assign(t, { symbol: e.symbol || t.symbol, creator: e.creator, createdAt, seenCreation: true, createSlot: e.slot, createChainTs: e.chainTs });
        if (e.quoteMint) t.quoteMint = e.quoteMint;
        return e.mint;
      }
      case 'trade': {
        const t = this.ensure(e.mint, e.ts);
        // trade rattrapé PLUS ANCIEN que la courbe déjà connue : compté (volume, acheteurs), sans faire reculer
        // la courbe ni l'historique de prix (chaque trade porte la courbe APRÈS lui)
        const older = e.recovered === true && e.slot !== undefined && t.curveSlot !== undefined && e.slot < t.curveSlot;
        if (!older) {
          t.curve = e.curve;
          if (e.slot !== undefined) t.curveSlot = e.slot;
        }
        t.lastActivity = e.ts;
        if (e.quoteMint) t.quoteMint = e.quoteMint;
        if (e.mayhemMode) t.mayhemMode = true;
        if (e.feeBps !== undefined && e.feeBps >= 0 && e.feeBps <= 1000) t.feeBps = e.feeBps;
        t.volumeSol += e.sol;
        t.trades++;
        const px = price(e.curve);
        if (!older && Number.isFinite(px) && px > 0) {
          t.prices.push({ ts: e.ts, price: px });
          while (t.prices.length > MAX_PRICES || (t.prices[0] && e.ts - t.prices[0].ts > NERVOSITY_WINDOW_MS)) t.prices.shift();
        }
        if (e.isBuy && e.trader !== t.creator && t.earlyBuys.length < EARLY_BUYS) {
          t.earlyBuys.push({ trader: e.trader, sol: e.sol, slot: e.slot, ts: e.ts, chainTs: e.chainTs });
        }
        if (e.isBuy) {
          t.buys++;
          t.buyers.add(e.trader);
          t.netSol += e.sol;
          if (e.trader !== t.creator) {
            t.outsideBuySol += e.sol;
            t.outsideBuyers.add(e.trader);
          }
        } else {
          t.sells++;
          t.netSol -= e.sol;
          if (t.creator !== '' && e.trader === t.creator) t.creatorSold = true;
        }
        return e.mint;
      }
      case 'migrate': {
        const t = this.tokens.get(e.mint);
        if (!t) return undefined;
        t.migrated = true;
        t.curve = { ...t.curve, complete: true };
        return e.mint;
      }
      case 'tick':
        return undefined;
    }
  }

  view(mint: string, now: number): TokenView | undefined {
    const t = this.tokens.get(mint);
    if (!t) return undefined;
    return {
      mint: t.mint,
      symbol: t.symbol,
      creator: t.creator,
      seenCreation: t.seenCreation,
      ageSec: (now - t.createdAt) / 1000,
      price: price(t.curve),
      multiple: multiple(t.curve),
      progressPct: progressPct(t.curve),
      curve: t.curve,
      buys: t.buys,
      sells: t.sells,
      uniqueBuyers: t.buyers.size,
      solPerBuyer: t.outsideBuySol / Math.max(1, t.outsideBuyers.size),
      netSol: t.netSol,
      volumeSol: t.volumeSol,
      creatorSold: t.creatorSold,
      migrated: t.migrated,
      solQuoted: isSolQuote(t.quoteMint) && isConsistentCurve(t.curve),
      quoteMint: t.quoteMint,
      mayhemMode: t.mayhemMode,
      feeBps: t.feeBps,
      ...this.signals(t, now),
    };
  }

  /** Nervosité et signaux anti-bundle, calculés uniquement à partir des trades on-chain déjà vus. */
  private signals(t: TokenState, now: number): Pick<TokenView, 'tradesCount' | 'tradesInWindow' | 'nervosity30s' | 'avgTradeSol' | 'sameSlotBuyShare' | 'earlyTop3Share' | 'microBuyCluster'> {
    const total = t.outsideBuySol;
    // achats dans le slot de création ou le suivant ; sans slot : ≤ 800 ms après la création
    const sameSlot = t.earlyBuys.filter((b) =>
      t.createSlot != null && b.slot != null ? b.slot - t.createSlot <= 1 : b.ts - t.createdAt <= 800,
    );
    const byWallet = new Map<string, number>();
    for (const b of t.earlyBuys) if (byWallet.size < 10 || byWallet.has(b.trader)) byWallet.set(b.trader, (byWallet.get(b.trader) ?? 0) + b.sol);
    const top3 = [...byWallet.values()].sort((a, b) => b - a).slice(0, 3).reduce((a, x) => a + x, 0);
    const window = t.prices.filter((p) => now - p.ts <= NERVOSITY_WINDOW_MS);
    return {
      tradesCount: t.trades,
      tradesInWindow: window.length,
      nervosity30s: nervosity(window.map((p) => p.price)),
      avgTradeSol: t.trades ? t.volumeSol / t.trades : 0,
      sameSlotBuyShare: total > 0 && t.seenCreation ? Math.min(1, sameSlot.reduce((a, b) => a + b.sol, 0) / total) : 0,
      earlyTop3Share: total > 0 ? Math.min(1, top3 / total) : 0,
      microBuyCluster: microBuyCluster(t.earlyBuys),
    };
  }

  /** Oublie les tokens inactifs ou migrés (sauf ceux détenus). */
  prune(now: number, maxIdleSec: number, keep: ReadonlySet<string>): void {
    for (const [mint, t] of this.tokens) {
      if (!keep.has(mint) && (t.migrated || now - t.lastActivity > maxIdleSec * 1000)) this.tokens.delete(mint);
    }
  }
}
