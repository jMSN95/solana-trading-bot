/**
 * Garde centrale des ACHATS, partagée par tous les systèmes d'entrée d'un processus (bot PumpSwap : A, hasard, C, D,
 * plateforme v4 et ses témoins, portefeuille). En live, la source de données y branche sa santé (FeedHealth) : tant
 * qu'elle renvoie une raison, AUCUNE entrée n'est autorisée. Les ventes, stop-loss et protections des positions ne
 * passent pas par ici : elles continuent.
 *
 * Sans garde branchée (rejeu, tests, bots jugés après coup), rien ne change.
 */
let guard: (() => string | null) | undefined;
/** Verdict gardé 100 ms : `canEnter` est appelé pour chaque pool candidat, parfois des milliers de fois par swap. */
let cached: { t: number; r: string | null } = { t: -Infinity, r: null };

export const entryGuard = {
  /** Vérifications d'entrée refusées par la garde (bilan). */
  refused: 0,
  set(fn: (() => string | null) | undefined): void {
    guard = fn;
    cached = { t: -Infinity, r: null };
  },
  /** Raison de refuser toute entrée maintenant, ou null. */
  reason(now = Date.now()): string | null {
    if (!guard) return null;
    if (now - cached.t >= 100) cached = { t: now, r: guard() };
    if (cached.r) this.refused++;
    return cached.r;
  },
};
