/**
 * Flux principal EN RETARD (05/12/2026) — incident du 04/12, 20h40 → 21h42 (Paris) : le gRPC Chainstack n'a jamais coupé,
 * mais a pris du retard (13 s, puis 4 min, jusqu'à 25 min ; débit tombé à un tiers). Le détecteur de flux « zombie » ne
 * reconnecte qu'après 15 s SANS transaction : ici les transactions arrivaient, en retard. Achats suspendus ~1 h ; seule
 * une reconnexion (erreur du serveur à 21h42) a tout remis d'aplomb.
 *
 * Règle (revue avec Gemini) : reconnecter le flux principal si
 *  - retard > `lagMs` (15 s) pendant `forMs` (30 s) d'affilée ET le secours Helius, à jour, est en avance d'au moins
 *    `slotLead` slots (le retard vient du fournisseur, pas de toute la chaîne) ; ou
 *  - retard > `hardLagMs` (60 s) pendant `hardForMs` (60 s), même sans secours (aucun réseau n'a 1 min de retard).
 * Au plus une reconnexion par `cooldownMs` (5 min). Pure : l'heure est passée en argument (testée).
 */
export interface LagWatchCfg {
  lagMs: number;
  forMs: number;
  hardLagMs: number;
  hardForMs: number;
  slotLead: number;
  backupFreshMs: number;
  cooldownMs: number;
}

export const LAG_WATCH_DEFAULTS: LagWatchCfg = { lagMs: 15_000, forMs: 30_000, hardLagMs: 60_000, hardForMs: 60_000, slotLead: 25, backupFreshMs: 5_000, cooldownMs: 300_000 };

export class LagWatch {
  private since?: number;
  private hardSince?: number;
  private lastLagMs = 0;
  private primarySlot = 0;
  private backup?: { slot: number; at: number };
  private lastReconnect = Number.NEGATIVE_INFINITY;
  /** Reconnexions demandées pour retard (bilan). */
  reconnects = 0;

  constructor(private readonly c: LagWatchCfg = LAG_WATCH_DEFAULTS) {}

  /** Un message du flux principal : retard mesuré (bloc → réception) s'il est connu, et slot. */
  primary(t: number, lagMs: number | undefined, slot: number | undefined): void {
    if (slot !== undefined && slot > this.primarySlot) this.primarySlot = slot;
    if (lagMs === undefined) return;
    this.lastLagMs = lagMs;
    if (lagMs > this.c.lagMs) this.since ??= t;
    else this.since = undefined;
    if (lagMs > this.c.hardLagMs) this.hardSince ??= t;
    else this.hardSince = undefined;
  }

  /** Un message du secours (Helius) : son slot. */
  backupSlot(t: number, slot: number | undefined): void {
    if (slot === undefined) return;
    if (!this.backup || slot >= this.backup.slot) this.backup = { slot, at: t };
  }

  /** Nouveau flux principal : on repart de zéro (le retard de l'ancien ne compte plus). */
  reset(): void {
    this.since = undefined;
    this.hardSince = undefined;
    this.primarySlot = 0;
  }

  /** Raison de reconnecter maintenant, ou null. Une raison renvoyée arme le délai entre deux reconnexions. */
  check(t: number): string | null {
    if (t - this.lastReconnect < this.c.cooldownMs) return null;
    const lead = this.backup && t - this.backup.at <= this.c.backupFreshMs && this.primarySlot > 0 ? this.backup.slot - this.primarySlot : 0;
    const hard = this.hardSince !== undefined && t - this.hardSince >= this.c.hardForMs;
    const soft = this.since !== undefined && t - this.since >= this.c.forMs && lead >= this.c.slotLead;
    if (!hard && !soft) return null;
    const dur = Math.round((t - (hard ? this.hardSince! : this.since!)) / 1000);
    const why = hard
      ? `retard ${(this.lastLagMs / 1000).toFixed(0)} s, au-dessus de ${this.c.hardLagMs / 1000} s depuis ${dur} s`
      : `retard ${(this.lastLagMs / 1000).toFixed(0)} s, au-dessus de ${this.c.lagMs / 1000} s depuis ${dur} s, secours en avance de ${lead} slots`;
    this.lastReconnect = t;
    this.reconnects++;
    this.since = undefined;
    this.hardSince = undefined;
    return why;
  }
}
