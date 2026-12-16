/**
 * Marché pump.fun SYNTHÉTIQUE et déterministe.
 *
 * Chaque token reçoit un « destin » à sa création :
 *   - dud    (la majorité) : petit pic (x1,1 à x2,5) puis abandon, retour vers le prix de lancement
 *   - runner (rare)        : pic à queue épaisse (Pareto, parfois jusqu'à la migration)
 *   - rug                  : achats « bundlés » par des wallets sybil, puis dump du créateur
 * Le prix suit une trajectoire cible (montée → pic → déclin) ; les trades (acheteurs, vendeurs,
 * bruit) sont générés pour coller à cette cible. Tous les tokens finissent par se vider.
 *
 * Point clé : dans les premières secondes, un dud, un runner et un rug se ressemblent.
 * Acheter au hasard doit donc perdre de l'argent (frais + timing), comme en vrai.
 *
 * ⚠️ Ce marché ne reflète que ces hypothèses. Il sert à tester la mécanique, pas à prouver un edge.
 */
import { buy, freshCurve, sell, virtualSolForMultiple } from '../2-parser/curve';
import { Rng } from '../shared/rng';
import type { Curve, MarketEvent } from '../types';
import type { MarketSource } from './source';

export type Fate = 'dud' | 'runner' | 'rug';

export interface Regime {
  label: string;
  launchesPerMin: number;
  share: Record<Fate, number>;
  /** Taille médiane d'un trade (SOL). */
  medianTradeSol: number;
  /** Trades de « bruit » par seconde au pic d'activité. */
  churnPerSec: number;
}

export const REGIMES = {
  hot: { label: 'hot — marché euphorique', launchesPerMin: 8, share: { dud: 0.66, runner: 0.08, rug: 0.26 }, medianTradeSol: 0.35, churnPerSec: 1.2 },
  cold: { label: 'cold — marché calme', launchesPerMin: 4, share: { dud: 0.7, runner: 0.04, rug: 0.26 }, medianTradeSol: 0.2, churnPerSec: 0.6 },
} satisfies Record<string, Regime>;

export type RegimeName = keyof typeof REGIMES;
export const REGIME_NAMES = Object.keys(REGIMES) as RegimeName[];

interface SimToken {
  mint: string;
  symbol: string;
  creator: string;
  fate: Fate;
  born: number;
  curve: Curve;
  peak: number;
  peakAt: number;
  decaySec: number;
  rugAt: number;
  rugged: boolean;
  holders: Map<string, number>;
  creatorBag: number;
  sybils: string[];
}

export interface SimulatorOptions {
  seed: number;
  durationSec: number;
  regime: Regime;
  startTs?: number;
}

const GRADUATION_MULTIPLE = 14.5;

export class MarketSimulator implements MarketSource {
  readonly name = 'simulation';
  private readonly rng: Rng;
  private readonly crowd: string[];
  private stopped = false;
  private batch: MarketEvent[] = [];

  constructor(private readonly o: SimulatorOptions) {
    this.rng = new Rng(o.seed);
    this.crowd = Array.from({ length: 5000 }, () => this.rng.address());
  }

  stop(): void {
    this.stopped = true;
  }

  async *events(): AsyncGenerator<MarketEvent> {
    const start = this.o.startTs ?? Date.UTC(2026, 0, 1);
    let alive: SimToken[] = [];
    let n = 0;
    for (let sec = 0; sec < this.o.durationSec && !this.stopped; sec++) {
      this.batch = [];
      for (let i = this.rng.poisson(this.o.regime.launchesPerMin / 60); i > 0; i--) alive.push(this.launch(sec, ++n));
      alive = alive.filter((t) => this.step(t, sec));
      // horodatages croissants (ms) dans la seconde, ordre de génération conservé
      const offsets = this.batch.map(() => this.rng.next()).sort((a, b) => a - b);
      this.batch.forEach((e, i) => {
        e.ts = Math.floor(start + (sec + (offsets[i] ?? 0)) * 1000);
      });
      yield* this.batch;
      yield { kind: 'tick', ts: start + (sec + 1) * 1000 };
    }
  }

  private pickFate(): Fate {
    const s = this.o.regime.share;
    const x = this.rng.next() * (s.dud + s.runner + s.rug);
    return x < s.dud ? 'dud' : x < s.dud + s.runner ? 'runner' : 'rug';
  }

  private launch(sec: number, n: number): SimToken {
    const fate = this.pickFate();
    const peak =
      fate === 'runner'
        ? Math.min(GRADUATION_MULTIPLE * 1.05, this.rng.pareto(2.5, 1.3))
        : fate === 'rug'
          ? this.rng.range(1.4, 3.5)
          : this.rng.range(1.1, 2.5);
    const t: SimToken = {
      mint: this.rng.address(),
      symbol: `SIM${n}`,
      creator: this.rng.address(),
      fate,
      born: sec,
      curve: freshCurve(),
      peak,
      // la hausse d'un dud/rug se fait surtout dans les premières secondes (snipers)
      peakAt: fate === 'runner' ? this.rng.range(60, 400) : this.rng.logNormal(12, 0.6),
      decaySec: fate === 'runner' ? this.rng.range(60, 240) : this.rng.range(20, 120),
      rugAt: Number.POSITIVE_INFINITY,
      rugged: false,
      holders: new Map(),
      creatorBag: 0,
      sybils: fate === 'rug' ? Array.from({ length: this.rng.int(12, 30) }, () => this.rng.address()) : [],
    };
    if (fate === 'rug') t.rugAt = t.peakAt * this.rng.range(0.9, 1.3);
    this.batch.push({ kind: 'create', ts: 0, mint: t.mint, creator: t.creator, name: `Simulated ${n}`, symbol: t.symbol });
    const dev = buy(t.curve, fate === 'rug' ? this.rng.range(1, 3) : this.rng.range(0.1, 1.5));
    t.curve = dev.curve;
    t.creatorBag = dev.tokens;
    this.trade(t, t.creator, true, dev.sol, dev.tokens);
    return t;
  }

  /** Multiple de prix visé à l'âge `age` (s). */
  private target(t: SimToken, age: number): number {
    // montée concave : l'essentiel du mouvement arrive tôt
    if (age <= t.peakAt) return 1 + ((t.peak - 1) * (1 - Math.exp((-3 * age) / t.peakAt))) / (1 - Math.exp(-3));
    return 1 + (t.peak - 1) * Math.exp(-(age - t.peakAt) / t.decaySec);
  }

  /** Avance d'une seconde ; false quand le token sort du marché. */
  private step(t: SimToken, sec: number): boolean {
    const age = sec - t.born;
    if (t.fate === 'rug' && !t.rugged && age >= t.rugAt) {
      t.rugged = true;
      if (t.creatorBag > 0) this.dump(t, t.creator, t.creatorBag);
      for (const s of t.sybils) this.dump(t, s, t.holders.get(s) ?? 0);
    }

    // trajectoire cible (après un rug, plus personne n'achète)
    const goal = t.rugged ? 1 : this.target(t, age) * Math.exp(0.08 * this.rng.normal());
    let gap = virtualSolForMultiple(goal) - t.curve.virtualSol;

    if (gap > 0) {
      while (gap > 0.005) {
        const size = Math.min(gap, Math.max(0.01, this.rng.logNormal(this.o.regime.medianTradeSol, 0.9)));
        const who = t.fate === 'rug' && !t.rugged && this.rng.chance(0.55) ? this.rng.pick(t.sybils) : this.rng.pick(this.crowd);
        const r = buy(t.curve, size);
        if (r.tokens <= 0) break;
        t.curve = r.curve;
        t.holders.set(who, (t.holders.get(who) ?? 0) + r.tokens);
        this.trade(t, who, true, r.sol, r.tokens);
        gap -= r.sol;
        if (t.curve.complete) {
          this.batch.push({ kind: 'migrate', ts: 0, mint: t.mint });
          return false;
        }
      }
    } else {
      let toSell = -gap;
      while (toSell > 0.005 && t.holders.size > 0) {
        const who = this.rng.pick([...t.holders.keys()]);
        const out = this.dump(t, who, t.holders.get(who) ?? 0, toSell);
        if (out <= 0) break; // courbe vide : plus rien à racheter
        toSell -= out;
      }
    }

    // bruit : allers-retours qui ne changent pas la tendance mais gonflent volume et « acheteurs »
    const activity = Math.max(0.05, Math.exp(-Math.max(0, age - t.peakAt) / t.decaySec));
    for (let i = this.rng.poisson(this.o.regime.churnPerSec * activity); i > 0; i--) {
      const who = this.rng.pick(this.crowd);
      const r = buy(t.curve, Math.max(0.01, this.rng.logNormal(this.o.regime.medianTradeSol * 0.5, 0.8)));
      if (r.tokens <= 0) break;
      t.curve = r.curve;
      this.trade(t, who, true, r.sol, r.tokens);
      const back = sell(t.curve, r.tokens);
      t.curve = back.curve;
      this.trade(t, who, false, back.sol, r.tokens);
    }

    // un créateur « honnête » finit souvent par vendre aussi
    if (!t.rugged && t.creatorBag > 0 && age > t.peakAt && this.rng.chance(0.01)) this.dump(t, t.creator, t.creatorBag);

    const dead = age > t.peakAt + 6 * t.decaySec || (age > t.peakAt + 60 && t.holders.size === 0);
    return !dead;
  }

  /** Vend tout le sac de `who` (ou de quoi sortir `maxSol`). Renvoie les SOL sortis. */
  private dump(t: SimToken, who: string, bag: number, maxSol = Number.POSITIVE_INFINITY): number {
    if (bag <= 0) return 0;
    const full = sell(t.curve, bag);
    const amount = full.sol > maxSol ? bag * (maxSol / full.sol) : bag;
    const r = sell(t.curve, amount);
    if (r.sol <= 0) return 0;
    t.curve = r.curve;
    if (who === t.creator) t.creatorBag = Math.max(0, t.creatorBag - amount);
    else {
      const left = bag - amount;
      if (left < 1) t.holders.delete(who);
      else t.holders.set(who, left);
    }
    this.trade(t, who, false, r.sol, amount);
    return r.sol;
  }

  private trade(t: SimToken, trader: string, isBuy: boolean, sol: number, tokens: number): void {
    this.batch.push({ kind: 'trade', ts: 0, mint: t.mint, trader, isBuy, sol, tokens, curve: t.curve });
  }
}
