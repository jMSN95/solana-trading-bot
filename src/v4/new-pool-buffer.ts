/**
 * Swaps des pools NEUFS en attente de leur sens (10/12). Le moteur ignore les swaps d'un pool tant que son sens
 * (token/SOL) n'est pas résolu par le RPC : pour un pool tout juste migré, ce sont justement les achats de sa 1re minute,
 * que PN-30, PN-30-A et MIG-X5 comptent. Le rejeu ne voyait pas ce trou (sens tous connus d'avance).
 * Ici : on garde ces swaps (3 min au plus, plafonnés) et on les rend, orientés, au premier swap du pool une fois résolu.
 * Ne touche qu'aux comptes qui l'utilisent ; le moteur, lui, ne voit rien de plus.
 */
import type { Swap } from '../2-parser/pumpswap';
import { orient } from '../1-data/pool-mints';

type Orientation = Parameters<typeof orient>[1];

export class NewPoolBuffer {
  private readonly buf = new Map<string, Swap[]>();
  released = 0;
  dropped = 0;

  constructor(
    private readonly maxPools = 5000,
    private readonly perPool = 300,
    private readonly ttlMs = 180_000,
  ) {}

  /** Swap d'un pool dont le sens est inconnu (et qui n'était pas connu au démarrage de la séance). */
  hold(s: Swap): void {
    let l = this.buf.get(s.pool);
    if (!l) {
      if (this.buf.size >= this.maxPools) {
        this.buf.delete(this.buf.keys().next().value as string);
        this.dropped++;
      }
      this.buf.set(s.pool, (l = []));
    }
    if (l.length < this.perPool) l.push(s);
  }

  has(pool: string): boolean {
    return this.buf.has(pool);
  }

  /** Sens maintenant connu : rend les swaps gardés (orientés, ceux de plus de `ttlMs` avant `nowTs` exclus), une seule fois. */
  release(pool: string, o: Orientation, nowTs: number): Swap[] {
    const l = this.buf.get(pool);
    if (!l) return [];
    this.buf.delete(pool);
    const out: Swap[] = [];
    for (const s of l) {
      if (nowTs - s.chainTs > this.ttlMs) continue;
      const x = orient(s, o);
      if (x) out.push(x);
    }
    out.sort((a, b) => a.chainTs - b.chainTs || a.slot - b.slot); // ordre de la chaîne, même si le flux arrive désordonné
    this.released += out.length;
    return out;
  }

  get size(): number {
    return this.buf.size;
  }
}
