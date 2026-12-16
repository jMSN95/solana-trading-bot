/**
 * Traders PumpSwap « en ombre » du live (ajoutés le 25/11 à 18h, PRÉ-ENREGISTRÉS pour la journée du 26/11) :
 *
 *  - Règle C = Règle A + filtre anti-rug (le 25/11, 13 rugs à −99 % pour A contre 1 pour le hasard) :
 *      1. achats nets sur 60 s ≥ 1 % de la réserve SOL du pool (en plus des 5 SOL de A : sur un gros pool,
 *         5 SOL c'est du bruit d'arbitrage) ;
 *      2. pool vu depuis ≥ 15 min (heure de la chaîne ; mémorisé entre les sessions dans logs/pool-first-seen.jsonl) ;
 *      3. ≥ 5 acheteurs distincts sur 60 s et le plus gros ≤ 50 % du SOL acheté sur 60 s.
 *    Sorties, mise, frais, délai : identiques à A.
 *  - Règle D = gagnante du tournoi du 25/11 rejoué avec le sens des pools (« momentum T3 U15 E3 ») :
 *      achats nets sur 60 s > 3 SOL et ≥ 15 acheteurs distincts sur 60 s ; SL −8 % / TP +16 % / 15 min.
 *      Sélection 00h-08h, confirmée 08h-16h (+46,5 % du capital, p < 0,001) : trop beau, à confirmer en direct.
 *  - Plusieurs tirages du hasard EN DIRECT : 10 témoins pour A et 10 pour C (graines différentes), qui entrent
 *    aux mêmes instants que la règle dans un pool éligible pris au hasard. Le 25/11, un seul témoin en direct
 *    (graine 7) s'est révélé être un tirage favorable.
 * La Règle A et son témoin d'origine ne changent pas.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { Rng } from '../shared/rng';
import type { Swap } from '../2-parser/pumpswap';
import { PumpSwapTrader, type PoolBook, type PumpSwapExec, type PumpSwapRule, type PumpSwapTrade } from './pumpswap-momentum';

export const RULE_D: PumpSwapRule = { feeTierBps: 30, minSwaps: 50, minQuoteSol: 10, maxQuoteSol: 100_000, netBuySol: 3, windowMs: 60_000, cooldownMs: 600_000, stopLossPct: 8, takeProfitPct: 16, maxHoldMs: 900_000 };
export const RULE_D_MIN_BUYERS = 15;
export const RULE_C_FILTER = { relNetBuyPct: 1, minPoolAgeMs: 15 * 60_000, minBuyers60s: 5, maxTopBuyerShare: 0.5 } as const;
export const N_LIVE_RANDOM = 10;

/** Achats par pool sur une fenêtre glissante : acheteurs distincts et part du plus gros. */
export class BuyFlow {
  private readonly byPool = new Map<string, Array<{ tc: number; user: string; sol: number }>>();
  constructor(private readonly windowMs: number) {}
  add(pool: string, tc: number, user: string, sol: number): void {
    const l = this.byPool.get(pool) ?? [];
    l.push({ tc, user, sol });
    while (l.length && (l[0]?.tc ?? tc) < tc - this.windowMs) l.shift();
    this.byPool.set(pool, l);
  }
  stats(pool: string, now: number): { buyers: number; topShare: number } {
    const l = (this.byPool.get(pool) ?? []).filter((b) => b.tc >= now - this.windowMs);
    const by = new Map<string, number>();
    for (const b of l) by.set(b.user, (by.get(b.user) ?? 0) + b.sol);
    const total = [...by.values()].reduce((a, x) => a + x, 0);
    return { buyers: by.size, topShare: total > 0 ? Math.max(...by.values()) / total : 1 };
  }
  forget(keep: (pool: string) => boolean): void {
    for (const k of this.byPool.keys()) if (!keep(k)) this.byPool.delete(k);
  }
}

/** Première apparition des pools éligibles, gardée entre les sessions (le bot redémarre chaque heure). */
export class PoolFirstSeen {
  private readonly map = new Map<string, number>();
  private readonly local = new Map<string, number>();
  constructor(private readonly file?: string) {
    if (file && existsSync(file))
      for (const l of readFileSync(file, 'utf8').split('\n')) {
        try {
          const r = JSON.parse(l) as { pool: string; tc: number };
          this.map.set(r.pool, Math.min(r.tc, this.map.get(r.pool) ?? Infinity));
        } catch {
          /* ligne vide */
        }
      }
  }
  /** À chaque swap : première heure vue dans cette session. */
  see(pool: string, tc: number): void {
    if (!this.local.has(pool)) this.local.set(pool, tc);
  }
  /** Âge (ms) du pool à `now` ; enregistre la première apparition quand le pool devient éligible. */
  ageMs(pool: string, now: number): number {
    const mine = this.local.get(pool) ?? now;
    const known = this.map.get(pool);
    if (known === undefined) {
      this.map.set(pool, mine);
      if (this.file) appendFileSync(this.file, JSON.stringify({ pool, tc: mine }) + '\n');
    }
    return now - Math.min(mine, known ?? mine);
  }
  forget(keep: (pool: string) => boolean): void {
    for (const k of this.local.keys()) if (!keep(k)) this.local.delete(k);
  }
}

export class ShadowTraders {
  readonly C: PumpSwapTrader;
  readonly D: PumpSwapTrader;
  readonly randomA: PumpSwapTrader[];
  readonly randomC: PumpSwapTrader[];
  readonly randomD: PumpSwapTrader[];
  signalsD = 0;
  readonly flow: BuyFlow;
  readonly age: PoolFirstSeen;
  signalsC = 0;
  private readonly rng: Rng;

  constructor(
    private readonly book: PoolBook,
    private readonly rule: PumpSwapRule,
    exec: PumpSwapExec,
    seed: number,
    onTrade: (t: PumpSwapTrade) => void,
    firstSeenFile?: string,
    nRandom = N_LIVE_RANDOM,
  ) {
    this.C = new PumpSwapTrader('pumpswap-C', book, rule, exec, seed + 100, onTrade);
    this.randomA = Array.from({ length: nRandom }, (_, i) => new PumpSwapTrader(`hasard-A-${i + 1}`, book, rule, exec, seed + 1000 + i, onTrade));
    this.randomC = Array.from({ length: nRandom }, (_, i) => new PumpSwapTrader(`hasard-C-${i + 1}`, book, rule, exec, seed + 2000 + i, onTrade));
    this.D = new PumpSwapTrader('pumpswap-D', book, RULE_D, exec, seed + 200, onTrade);
    this.randomD = Array.from({ length: nRandom }, (_, i) => new PumpSwapTrader(`hasard-D-${i + 1}`, book, RULE_D, exec, seed + 3000 + i, onTrade));
    this.flow = new BuyFlow(rule.windowMs);
    this.age = new PoolFirstSeen(firstSeenFile);
    this.rng = new Rng(seed + 3);
  }

  private get all(): PumpSwapTrader[] {
    return [this.C, this.D, ...this.randomA, ...this.randomC, ...this.randomD];
  }

  /** Signal C sur ce pool à `now` (le signal A est déjà vrai). */
  signalC(pool: string, now: number): boolean {
    const p = this.book.pools.get(pool);
    if (!p) return false;
    const net = this.book.netBuySol(pool, this.rule.windowMs);
    if (net < (RULE_C_FILTER.relNetBuyPct / 100) * (p.quote / 1e9)) return false;
    if (this.age.ageMs(pool, now) < RULE_C_FILTER.minPoolAgeMs) return false;
    const f = this.flow.stats(pool, now);
    return f.buyers >= RULE_C_FILTER.minBuyers60s && f.topShare <= RULE_C_FILTER.maxTopBuyerShare;
  }

  private randomEntries(rs: PumpSwapTrader[], now: number, rule: PumpSwapRule = this.rule): void {
    const pools = [...this.book.pools.keys()].filter((k) => this.book.eligible(k, rule));
    for (const r of rs) {
      const free = pools.filter((k) => r.canEnter(k, now));
      if (free.length) r.enter(this.rng.pick(free), now);
    }
  }

  /** Appelé par le moteur après chaque swap accepté ; `aSignal` = la Règle A vient de signaler sur ce pool. */
  onSwap(s: Swap, now: number, aSignal: boolean): void {
    // même horloge que le carnet (slot × 400 ms) : avec l'heure du bloc (chainTs), l'âge sortait négatif et C ne tradait jamais
    this.age.see(s.pool, now);
    if (s.isBuy) this.flow.add(s.pool, now, s.user, s.quote / 1e9);
    if (aSignal) {
      this.randomEntries(this.randomA, now);
      if (this.signalC(s.pool, now) && this.C.canEnter(s.pool, now)) {
        this.signalsC++;
        this.C.enter(s.pool, now);
        this.randomEntries(this.randomC, now);
      }
    }
    if (
      this.book.eligible(s.pool, RULE_D) &&
      this.book.netBuySol(s.pool, RULE_D.windowMs) > RULE_D.netBuySol &&
      this.flow.stats(s.pool, now).buyers >= RULE_D_MIN_BUYERS &&
      this.D.canEnter(s.pool, now)
    ) {
      this.signalsD++;
      this.D.enter(s.pool, now);
      this.randomEntries(this.randomD, now, RULE_D);
    }
    for (const t of this.all) t.onSwap(s);
  }

  onGap(prev: number): void {
    for (const t of this.all) t.onGap(prev);
  }

  holding(): string[] {
    return this.all.flatMap((t) => [...t.holding()]);
  }

  forget(keep: (pool: string) => boolean): void {
    this.flow.forget(keep);
    this.age.forget(keep);
  }

  finish(): void {
    for (const t of this.all) t.closeAll();
  }

  /** Résumé : C, et la moyenne / dispersion des 10 témoins de chaque règle. */
  summary(): { C: ReturnType<PumpSwapTrader['summary']>; D: ReturnType<PumpSwapTrader['summary']>; randomA: number[]; randomC: number[]; randomD: number[] } {
    const mean = (t: PumpSwapTrader) => (t.trades.length ? t.trades.reduce((a, x) => a + x.pnlPct, 0) / t.trades.length : Number.NaN);
    return { C: this.C.summary(), D: this.D.summary(), randomA: this.randomA.map(mean), randomC: this.randomC.map(mean), randomD: this.randomD.map(mean) };
  }
}
