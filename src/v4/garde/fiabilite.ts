/**
 * GARDE M8 (a) — fiabilité technique : aucune décision sur une donnée douteuse.
 * Refuse l'entrée si : données périmées (trou du flux, retard), champs manquants, prix incohérents (prix du swap
 * loin du prix des réserves, saut brutal sans volume), événements désynchronisés (slot qui recule pour un pool,
 * heure de bloc trop loin de la réception), erreurs RPC / Helius / PumpSwap répétées (signalées par reportError),
 * transaction dupliquée (même signature), soldes incohérents (contrôle avant chaque entrée, voir balanceOk).
 */
import type { Swap } from '../../2-parser/pumpswap';
import type { SessionAccount } from '../../bot-e/trader';
import type { Market } from '../market';
import { GARDE, type GardeParams } from './config';

export class Reliability {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];
  private readonly lastSlot = new Map<string, number>();
  private readonly lastPx = new Map<string, number>();
  private errors: number[] = [];
  /** Dernier verdict par swap (le swap courant). */
  current: string | null = null;
  duplicates = 0;

  constructor(readonly p: GardeParams = GARDE) {}

  reportError(now: number): void {
    this.errors = [...this.errors.filter((t) => t >= now - 60_000), now];
  }

  /** À appeler pour CHAQUE swap (après market.add) ; garde le verdict pour les décisions de ce swap. */
  observe(s: Swap, now: number, m: Market): string | null {
    const R = this.p.reliability;
    let why: string | null = null;
    if (s.sig) {
      // un même swap ne doit jamais être compté deux fois (une transaction peut contenir plusieurs swaps : clé = signature + pool + sens + montant)
      const k = `${s.sig}|${s.pool}|${s.isBuy}|${s.quote}|${s.base}`;
      if (this.seen.has(k)) {
        why = 'transaction dupliquée';
        this.duplicates++;
      } else {
        this.seen.add(k);
        this.order.push(k);
        if (this.order.length > 20_000) this.seen.delete(this.order.shift() ?? '');
      }
    }
    const st = m.book.get(s.pool);
    const prevSlot = this.lastSlot.get(s.pool);
    if (!why && (!st || !(st.base > 0) || !(st.quote > 0) || !s.user || !Number.isFinite(s.quote) || !Number.isFinite(s.base) || m.book.feeTier(s.pool) === undefined)) why = 'champs manquants';
    else if (!why && prevSlot !== undefined && s.slot < prevSlot) why = 'événements désynchronisés (slot en arrière)';
    else if (!why && s.chainTs > 0 && s.receivedAt > 0 && Math.abs(s.receivedAt - s.chainTs) > R.maxChainSkewMs) why = 'événements désynchronisés (heure du bloc)';
    if (!why && st && s.base > 0 && s.poolBase > 0) {
      const tradePx = s.quote / s.base;
      const poolPx = s.poolQuote / s.poolBase;
      if (!(tradePx / poolPx > 0.5 && tradePx / poolPx < 2)) why = 'prix incohérent (swap / réserves)';
      const prev = this.lastPx.get(s.pool);
      const px = st.quote / st.base;
      if (!why && prev && Math.abs(px / prev - 1) * 100 > R.priceJumpPct && s.quote / st.quote < 0.05) why = 'prix incohérent (saut sans volume)';
      this.lastPx.set(s.pool, px);
    }
    this.lastSlot.set(s.pool, Math.max(prevSlot ?? 0, s.slot));
    if (!why) why = m.quality(now, { gapCooldownMs: 15_000, maxLagMs: R.maxLagMs });
    if (!why && this.errors.filter((t) => t >= now - 60_000).length >= R.maxErrorsPerMin) why = 'erreurs RPC répétées';
    this.current = why;
    return why;
  }
}

/** Contrôle des soldes : solde = capital + réalisé − (engagé − déjà récupéré) des positions ouvertes, au 1e-9 près. */
export function balanceOk(a: SessionAccount): boolean {
  let open = 0;
  for (const p of a.open.values()) open += p.solIn - p.solOut;
  return Math.abs(a.balance - (a.s.startSol + a.realizedPnl() - open)) < 1e-7;
}
