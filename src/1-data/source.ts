import type { MarketEvent } from '../types';

/** Simulation, gRPC ou rejeu : le reste du bot ne voit que ce flux. */
export interface MarketSource {
  readonly name: string;
  events(): AsyncGenerator<MarketEvent>;
  stop(): void;
}

/**
 * File asynchrone bornée : les callbacks réseau poussent, la boucle principale consomme dans l'ordre.
 * Pleine, elle jette le plus ancien élément (la mémoire reste bornée) MAIS le signale : `dropped` compte les pertes
 * et `onDrop` prévient la source, qui suspend alors les achats (données incomplètes).
 */
export class AsyncQueue<T> {
  private readonly items: T[] = [];
  private readonly waiting: Array<(r: IteratorResult<T, undefined>) => void> = [];
  private closed = false;
  dropped = 0;
  /** Plus grand nombre d'éléments en attente atteint (diagnostic de saturation). */
  peak = 0;

  constructor(
    private readonly maxSize = 100_000,
    /** Appelé à chaque élément perdu, avec l'élément jeté et le total des pertes. */
    private readonly onDrop?: (lost: T, totalDropped: number) => void,
  ) {}

  get size(): number {
    return this.items.length;
  }

  push(v: T): void {
    if (this.closed) return;
    const w = this.waiting.shift();
    if (w) return w({ value: v, done: false });
    if (this.items.length >= this.maxSize) {
      const lost = this.items.shift() as T;
      this.dropped++;
      this.onDrop?.(lost, this.dropped);
    }
    this.items.push(v);
    if (this.items.length > this.peak) this.peak = this.items.length;
  }

  close(): void {
    this.closed = true;
    for (const w of this.waiting.splice(0)) w({ value: undefined, done: true });
  }

  next(): Promise<IteratorResult<T, undefined>> {
    if (this.items.length > 0) return Promise.resolve({ value: this.items.shift() as T, done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => this.waiting.push(resolve));
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
