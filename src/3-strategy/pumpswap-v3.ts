/**
 * PumpSwap V3 — Règle B = Règle A + au moins 8 acheteurs uniques sur les 60 s du signal (pré-enregistrée le 24/11, 21h20).
 * Même PoolBook, même exécution fictive et même témoin aléatoire que le moteur V2 : seule l'entrée change.
 */
import type { Swap } from '../2-parser/pumpswap';
import { Rng } from '../shared/rng';
import { ECO_EXEC, PoolBook, PumpSwapTrader, RULE_A, type PumpSwapExec, type PumpSwapRule, type PumpSwapTrade } from './pumpswap-momentum';

export const RULE_B: PumpSwapRule = { ...RULE_A };
export const RULE_B_MIN_BUYERS = 8;

/** Acheteurs uniques par pool sur une fenêtre glissante (temps chaîne). */
export class BuyerWindow {
  private readonly byPool = new Map<string, Array<{ tc: number; user: string }>>();
  constructor(private readonly windowMs: number) {}
  add(pool: string, tc: number, user: string, isBuy: boolean): void {
    if (!isBuy) return;
    const l = this.byPool.get(pool) ?? [];
    l.push({ tc, user });
    while (l.length && (l[0]?.tc ?? tc) < tc - this.windowMs) l.shift();
    this.byPool.set(pool, l);
  }
  unique(pool: string, now: number): number {
    return new Set((this.byPool.get(pool) ?? []).filter((b) => b.tc >= now - this.windowMs).map((b) => b.user)).size;
  }
  forget(keep: (pool: string) => boolean): void {
    for (const k of this.byPool.keys()) if (!keep(k)) this.byPool.delete(k);
  }
}

export class PumpSwapV3Engine {
  readonly book = new PoolBook();
  readonly momentum: PumpSwapTrader;
  readonly random: PumpSwapTrader;
  readonly buyers: BuyerWindow;
  signals = 0;
  private readonly rng: Rng;
  private lastPrune = 0;

  constructor(
    readonly rule: PumpSwapRule = RULE_B,
    exec: PumpSwapExec = ECO_EXEC,
    seed = 7,
    onTrade: (t: PumpSwapTrade) => void = () => {},
    readonly minBuyers = RULE_B_MIN_BUYERS,
  ) {
    this.momentum = new PumpSwapTrader('pumpswap-V3-B', this.book, rule, exec, seed, onTrade);
    this.random = new PumpSwapTrader('pumpswap-V3-hasard', this.book, rule, exec, seed + 1, onTrade);
    this.rng = new Rng(seed + 2);
    this.buyers = new BuyerWindow(rule.windowMs);
  }

  handle(s: Swap): void {
    if (!this.book.apply(s)) return;
    const now = this.book.now;
    this.buyers.add(s.pool, now, s.user, s.isBuy);
    if (
      this.book.eligible(s.pool, this.rule) &&
      this.book.netBuySol(s.pool, this.rule.windowMs) > this.rule.netBuySol &&
      this.buyers.unique(s.pool, now) >= this.minBuyers &&
      this.momentum.canEnter(s.pool, now)
    ) {
      this.signals++;
      this.momentum.enter(s.pool, now);
      const pools = [...this.book.pools.keys()].filter((k) => this.book.eligible(k, this.rule) && this.random.canEnter(k, now));
      if (pools.length > 0) this.random.enter(this.rng.pick(pools), now);
    }
    this.momentum.onSwap(s);
    this.random.onSwap(s);
    if (now - this.lastPrune > 60_000) {
      this.lastPrune = now;
      const keep = new Set([...this.momentum.holding(), ...this.random.holding()]);
      this.book.prune(keep);
      this.buyers.forget((k) => this.book.pools.has(k));
    }
  }

  finish(): void {
    this.momentum.closeAll();
    this.random.closeAll();
  }
}
