/**
 * Horloge « flux simulé » : rejoue un flux reçu EN RETARD comme s'il était arrivé avec un
 * retard choisi (par ex. ~400 ms, l'ordre de grandeur d'un flux Helius), en se recalant sur
 * l'horloge de la blockchain.
 *
 * Chaque événement porte son slot (~400 ms) et l'heure de son bloc (précision 1 s).
 * Heure on-chain estimée = ancre + (slot − slot d'ancrage) × 400 ms, l'ancre étant recalée
 * dès que l'estimation s'écarte de plus d'1 s de l'heure du bloc. Heure « reçue » simulée =
 * heure on-chain + retard simulé (+ variation). Les heures restent croissantes.
 *
 * Les ticks d'horloge murale de la source sont remplacés par des ticks sur cette horloge.
 *
 * ⚠️ Hypothèse : le flux simulé livre les mêmes transactions, dans le même ordre. C'est une
 * approximation raisonnable pour juger une stratégie, pas une mesure de Helius : à vérifier
 * dès que la vraie clé est en place.
 */
import { env } from '../shared/env';
import { Rng } from '../shared/rng';
import type { MarketEvent } from '../types';

export interface ChainClockOptions {
  /** Retard simulé du flux (ms). */
  lagMs: number;
  /** Variation (écart-type, ms). */
  jitterMs?: number;
  /** Fenêtre de réordonnancement en temps on-chain (ms). */
  reorderMs?: number;
  seed?: number;
}

const MS_PER_SLOT = 400;

export class ChainClock {
  private last = 0;
  private nextTick = 0;
  private readonly rng: Rng;
  /** Tampon de réordonnancement : le flux public livre parfois dans le désordre. */
  private buffer: Array<{ chainTs: number; slot: number; seq: number; e: MarketEvent }> = [];
  /** Premier slot vu pour chaque seconde de bloc. */
  private readonly firstSlot = new Map<number, number>();
  private seq = 0;
  private maxChain = 0;
  /** Événements arrivés trop tard pour être remis à leur place (diagnostic). */
  late = 0;
  /** Heures blockchain aberrantes remplacées (diagnostic). */
  rejected = 0;
  private jitter = 0;

  constructor(private readonly o: ChainClockOptions) {
    this.rng = new Rng(o.seed ?? 7);
  }

  /**
   * Garde l'événement dans le tampon ; libère dans l'ordre de la blockchain ceux qui ont plus de
   * `reorderMs` d'ancienneté (en temps on-chain), précédés des ticks d'horloge nécessaires.
   */
  process(e: MarketEvent): MarketEvent[] {
    if (e.kind === 'tick') return []; // remplacé par l'horloge simulée
    let chainTs = e.chainTs ?? this.maxChain; // sans heure de bloc : rattaché au dernier bloc connu
    // heure aberrante (saut de plus de 10 min) : on la remplace par la dernière heure connue
    if (this.maxChain > 0 && Math.abs(chainTs - this.maxChain) > 600_000) {
      this.rejected++;
      chainTs = this.maxChain;
    }
    if (chainTs === 0) return []; // pas encore d'horloge
    const slot = e.slot ?? 0;
    if (e.slot !== undefined) {
      const f = this.firstSlot.get(chainTs);
      if (f === undefined || slot < f) this.firstSlot.set(chainTs, slot);
    }
    this.buffer.push({ chainTs, slot, seq: this.seq++, e });
    this.maxChain = Math.max(this.maxChain, chainTs);
    return this.release(this.maxChain - (this.o.reorderMs ?? 20_000));
  }

  /** Libère tout le tampon (fin de flux). */
  flush(): MarketEvent[] {
    return this.release(Number.POSITIVE_INFINITY);
  }

  private release(upTo: number): MarketEvent[] {
    if (!this.buffer.some((x) => x.chainTs <= upTo)) return [];
    this.buffer.sort((a, b) => a.chainTs - b.chainTs || a.slot - b.slot || a.seq - b.seq);
    const out: MarketEvent[] = [];
    while (this.buffer.length > 0 && (this.buffer[0]?.chainTs ?? 0) <= upTo) {
      const item = this.buffer.shift();
      if (!item) break;
      // heure on-chain = seconde du bloc + rang du slot dans cette seconde (~400 ms par slot)
      const first = this.firstSlot.get(item.chainTs) ?? item.slot;
      const chain = item.chainTs + Math.min(999, Math.max(0, (item.slot - first) * MS_PER_SLOT + 200));
      // variation du retard lissée (un vrai retard réseau varie lentement, il ne saute pas d'un événement à l'autre)
      this.jitter = 0.995 * this.jitter + 0.1 * (this.o.jitterMs ?? 0) * this.rng.normal();
      const want = chain + Math.max(0, this.o.lagMs + this.jitter);
      if (want < this.last) this.late++;
      const ts = Math.max(this.last, want);
      if (this.nextTick === 0) this.nextTick = Math.ceil(ts / 1000) * 1000;
      // jamais plus de 120 ticks d'un coup (un trou dans le flux ne doit pas faire exploser la mémoire)
      if (ts - this.nextTick > 120_000) this.nextTick = Math.ceil((ts - 120_000) / 1000) * 1000;
      while (ts >= this.nextTick) {
        out.push({ kind: 'tick', ts: this.nextTick });
        this.nextTick += 1000;
      }
      this.last = ts;
      out.push({ ...item.e, ts });
    }
    // oublier les secondes déjà entièrement libérées
    if (this.firstSlot.size > 600) for (const k of this.firstSlot.keys()) if (k < upTo - 60_000) this.firstSlot.delete(k);
    return out;
  }
}

/** Horloge simulée selon .env (FEED_CLOCK=chain), sinon undefined (retard réel du flux). */
export function makeChainClock(): ChainClock | undefined {
  if (env.oneOf('FEED_CLOCK', ['real', 'chain'] as const, 'real') !== 'chain') return undefined;
  return new ChainClock({
    lagMs: env.num('FEED_SIM_LAG_MS', 400),
    jitterMs: env.num('FEED_SIM_JITTER_MS', 150),
    reorderMs: env.num('FEED_SIM_REORDER_MS', 20_000),
  });
}
