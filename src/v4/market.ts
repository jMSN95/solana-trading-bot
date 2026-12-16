import { effQuote } from '../3-strategy/pumpswap-momentum';
/**
 * Plateforme v4 — moteur commun de mesures par pool (ARGENT FICTIF).
 * Toutes les stratégies lisent les MÊMES mesures, calculées une seule fois sur le même flux :
 * fenêtres d'achats/ventes (acheteurs distincts, concentration), stabilité de la réserve SOL, grosses ventes,
 * impact estimé de la revente, âge vu du pool, et qualité du flux (trou récent, retard réel).
 * Horloge : temps chaîne du carnet (slot × 400 ms), comme partout ailleurs.
 */
import { existsSync, readFileSync } from 'node:fs';
import { ammBuy, ammSell, spot, type Swap, withOurBase } from '../2-parser/pumpswap';
import type { PoolBook } from '../3-strategy/pumpswap-momentum';

export interface Tick {
  tc: number;
  isBuy: boolean;
  sol: number;
  user: string;
  /** Réserves du pool après ce swap. */
  reserveSol: number;
  reserveToken: number;
}

export interface FlowStats {
  buyers: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  net: number;
  /** Part du plus gros acheteur dans les SOL achetés (1 si aucun achat). */
  topShare: number;
}

/** Fenêtre la plus longue gardée en mémoire. */
export const KEEP_MS = 120_000;

export class Market {
  private readonly ticks = new Map<string, Tick[]>();
  private readonly firstSeen = new Map<string, number>();
  /** Fin du dernier trou global du flux (temps chaîne), et son ampleur. */
  lastGapEnd = -Infinity;
  lastGapMs = 0;
  /** Retard du flux mesuré sur le dernier swap reçu (ms), réception − heure du bloc. */
  lagMs = 0;

  constructor(
    readonly book: PoolBook,
    firstSeenFile?: string,
  ) {
    if (firstSeenFile && existsSync(firstSeenFile))
      for (const l of readFileSync(firstSeenFile, 'utf8').split('\n')) {
        try {
          const r = JSON.parse(l) as { pool: string; tc: number };
          this.firstSeen.set(r.pool, Math.min(r.tc, this.firstSeen.get(r.pool) ?? Infinity));
        } catch {
          /* ligne vide */
        }
      }
  }

  /**
   * Retard d'un swap : réception − heure du bloc. L'heure du bloc est arrondie à la seconde inférieure,
   * d'où −500 ms (milieu de la seconde). Borné à [0, 30 s].
   */
  static lagOf(s: Swap): number {
    if (!(s.chainTs > 0) || !(s.receivedAt > 0)) return 0;
    return Math.min(30_000, Math.max(0, s.receivedAt - s.chainTs - 500));
  }

  /** À appeler APRÈS book.apply(s) accepté. */
  add(s: Swap, now: number): void {
    if (!this.firstSeen.has(s.pool)) this.firstSeen.set(s.pool, now);
    this.lagMs = Market.lagOf(s);
    const st = this.book.get(s.pool);
    const l = this.ticks.get(s.pool) ?? [];
    l.push({ tc: now, isBuy: s.isBuy, sol: s.quote / 1e9, user: s.user, reserveSol: (st?.quote ?? 0) / 1e9, reserveToken: st?.base ?? 0 });
    while (l.length && (l[0]?.tc ?? now) < now - KEEP_MS) l.shift();
    this.ticks.set(s.pool, l);
  }

  gap(gapMs: number, now: number): void {
    this.lastGapEnd = now;
    this.lastGapMs = gapMs;
  }

  /** Swaps du pool dans [now − to, now − from[. */
  window(pool: string, now: number, to: number, from = 0): Tick[] {
    return (this.ticks.get(pool) ?? []).filter((t) => t.tc > now - to && t.tc <= now - from);
  }

  stats(pool: string, now: number, to: number, from = 0): FlowStats {
    const w = this.window(pool, now, to, from);
    const by = new Map<string, number>();
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    for (const t of w) {
      if (t.isBuy) {
        buys++;
        buySol += t.sol;
        by.set(t.user, (by.get(t.user) ?? 0) + t.sol);
      } else sellSol += t.sol;
    }
    return { buyers: by.size, buys, sells: w.length - buys, buySol, sellSol, net: buySol - sellSol, topShare: buySol > 0 ? Math.max(...by.values()) / buySol : 1 };
  }

  /** Réserve SOL actuelle ÷ son maximum sur la fenêtre (1 = au plus haut). */
  reserveRatio(pool: string, now: number, ms: number): number {
    const st = this.book.get(pool);
    if (!st) return 0;
    const cur = st.quote / 1e9;
    const max = Math.max(cur, ...this.window(pool, now, ms).map((t) => t.reserveSol));
    return max > 0 ? cur / max : 0;
  }

  /** Même chose côté tokens : une réserve de tokens qui chute brutalement est suspecte (artefact ou retrait). */
  tokenReserveRatio(pool: string, now: number, ms: number): number {
    const st = this.book.get(pool);
    if (!st) return 0;
    const max = Math.max(st.base, ...this.window(pool, now, ms).map((t) => t.reserveToken));
    return max > 0 ? st.base / max : 0;
  }

  /** Une vente ≥ max(minSol, poolPct % de la réserve SOL) dans la fenêtre. */
  bigSell(pool: string, now: number, ms: number, minSol: number, poolPct: number): boolean {
    const st = this.book.get(pool);
    const poolSol = (st?.quote ?? 0) / 1e9;
    const lim = Math.max(minSol, (poolPct / 100) * poolSol);
    return this.window(pool, now, ms).some((t) => !t.isBuy && t.sol >= lim);
  }

  /**
   * Slippage estimé (%) d'une revente immédiate de la position qu'on achèterait avec `sizeSol`,
   * hors frais du pool (impact de prix seul), sur les réserves actuelles. NaN si incalculable.
   */
  resaleImpactPct(pool: string, sizeSol: number): number {
    const p = this.book.get(pool);
    if (!p || !(p.base > 0) || !(p.quote > 0)) return Number.NaN;
    const tokens = ammBuy(p.base, effQuote(p), sizeSol * 1e9, 0);
    if (!(tokens > 0)) return Number.NaN;
    const after = withOurBase(p.base, effQuote(p), tokens);
    return (1 - ammSell(after.base, after.quote, tokens, 0) / tokens / spot(after.base, after.quote)) * 100;
  }

  /** SOL récupérables (estimation) si on achète `sizeSol` puis revend tout de suite, frais du pool inclus. */
  roundTripSol(pool: string, sizeSol: number): number {
    const p = this.book.get(pool);
    if (!p) return Number.NaN;
    const fee = this.book.feeTier(pool) ?? 30;
    const tokens = ammBuy(p.base, effQuote(p), sizeSol * 1e9, fee);
    const after = withOurBase(p.base, effQuote(p), tokens);
    return ammSell(after.base, after.quote, tokens, fee) / 1e9;
  }

  /** Âge du pool depuis sa première apparition dans NOS données (pas son âge réel). */
  ageMs(pool: string, now: number): number {
    const f = this.firstSeen.get(pool);
    return f === undefined ? 0 : now - f;
  }

  /** Qualité du flux pour une entrée maintenant : null si bonne, sinon la raison du refus. */
  quality(now: number, q: { gapCooldownMs: number; maxLagMs: number }): string | null {
    if (now - this.lastGapEnd < q.gapCooldownMs) return `flux : trou du flux il y a < ${q.gapCooldownMs / 1000} s`;
    if (this.lagMs > q.maxLagMs) return `flux : retard > ${q.maxLagMs / 1000} s`;
    return null;
  }

  forget(keep: (pool: string) => boolean): void {
    for (const k of this.ticks.keys()) if (!keep(k)) this.ticks.delete(k);
  }
}
