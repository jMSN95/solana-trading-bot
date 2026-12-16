/**
 * GARDE M6 — sorties dynamiques (et sorties de protection de M1 / M5). Fonction pure : décide, ne vend pas.
 *
 * Ordre : 1. rug critique (M1) → sortie immédiate ; 2. disjoncteur → sortie prioritaire ou stop au seuil de
 * rentabilité ; 3. stop (M5 : selon la volatilité ; M6 : relevé au seuil de rentabilité NET — frais et slippage
 * couverts — une fois +4 % atteint) ; sans M6 : TP +10 / 10 min comme le PORTEFEUILLE ;
 * avec M6 : 4. vente partielle de 40 % à +6 % ; 5. trailing armé à +8 %, écart = 1,5 × volatilité + impact de
 * revente, borné [3 % ; 10 %] ; plafond +50 % ; 6. retournement (flux 15 s vendeur, plus d'acheteurs, prix sous le
 * plus haut) ; 7. premiers acheteurs qui revendent ; 8. distribution massive ; 9. durée : 10 min, prolongée jusqu'à
 * 20 min seulement si la position gagne et que les acheteurs tiennent (on laisse respirer les tendances propres).
 * Ventes de protection avec slippage accepté à 100 % : un stop ne garantit jamais le prix (SL_DISCLAIMER).
 */
import { GARDE, type GardeParams, type ModuleSet } from './config';

export interface ExitCtx {
  now: number;
  px: number;
  entryPx: number;
  peakPx: number;
  entryTc: number;
  partialDone: boolean;
  /** Stop de la position (%), fixé à l'entrée (M5) ou 5 % par défaut. */
  slPct: number;
  /** Coûts aller-retour estimés à l'entrée (%) : frais du pool ×2, priority fees, slippage de sortie estimé. */
  breakevenPct: number;
  volPct: number;
  exitImpactPct: number;
  rug: number;
  protect: 'aucune' | 'sortie' | 'serrer';
  flow15: { net: number; buyers: number };
  flow60: { net: number; buyers: number };
  /** Part des achats des premiers acheteurs déjà revendue : maintenant, et à l'entrée. */
  earlySoldNow: number;
  earlySoldAtEntry: number;
  sellers30: number;
  sellSol30: number;
  reserveSol: number;
}

export interface ExitDecision {
  fraction: number;
  reason: string;
  slipPct?: number;
}

export function exitDecision(c: ExitCtx, mods: ModuleSet, p: GardeParams = GARDE): ExitDecision | null {
  const E = p.exits;
  const r = (c.px / c.entryPx - 1) * 100;
  const peak = (c.peakPx / c.entryPx - 1) * 100;
  const held = c.now - c.entryTc;
  if (mods.M1 && c.rug >= p.rug.critical) return { fraction: 1, reason: `protection rug critique (score ${c.rug.toFixed(0)})`, slipPct: 100 };
  if (c.protect === 'sortie') return { fraction: 1, reason: 'disjoncteur : sortie prioritaire', slipPct: 100 };
  let stop = -(mods.M5 ? c.slPct : 5);
  let stopName = 'SL';
  if ((mods.M6 && peak >= E.breakevenArmPct) || c.protect === 'serrer') {
    if (c.breakevenPct > stop) {
      stop = c.breakevenPct;
      stopName = c.protect === 'serrer' ? 'disjoncteur : stop au seuil de rentabilité' : 'seuil de rentabilité net';
    }
  }
  if (r <= stop) return { fraction: 1, reason: `${stopName} ${r.toFixed(1)} %` };
  if (!mods.M6) {
    if (r >= 10) return { fraction: 1, reason: `TP +${r.toFixed(1)} %` };
    if (held >= E.baseHoldMs) return { fraction: 1, reason: 'durée max' };
    return null;
  }
  if (r >= E.tpCapPct) return { fraction: 1, reason: `plafond +${r.toFixed(1)} %` };
  const trail = Math.min(E.trailMaxPct, Math.max(E.trailMinPct, 1.5 * (Number.isFinite(c.volPct) ? c.volPct : 2) + (Number.isFinite(c.exitImpactPct) ? c.exitImpactPct : 1)));
  if (peak >= E.trailArmPct && c.px <= c.peakPx * (1 - trail / 100)) return { fraction: 1, reason: `trailing ${trail.toFixed(1)} % (plus haut +${peak.toFixed(1)} %)` };
  if (!c.partialDone && r >= E.partialPct) return { fraction: E.partialFraction, reason: `sécurisation ${E.partialFraction * 100} % à +${r.toFixed(1)} %` };
  if (peak >= E.breakevenArmPct && c.flow15.net < 0 && c.flow15.buyers <= 1 && c.px <= c.peakPx * (1 - trail / 200)) return { fraction: 1, reason: `retournement (plus haut +${peak.toFixed(1)} %, flux 15 s vendeur)` };
  if (c.earlySoldNow - c.earlySoldAtEntry >= E.earlySellJump) return { fraction: 1, reason: 'premiers acheteurs en sortie' };
  if (c.sellers30 >= E.distributionSellers && c.reserveSol > 0 && c.sellSol30 >= (E.distributionPct / 100) * c.reserveSol) return { fraction: 1, reason: `distribution massive (${c.sellers30} vendeurs, ${c.sellSol30.toFixed(1)} SOL en 30 s)` };
  if (held >= E.baseHoldMs) {
    const healthy = r > 0 && c.flow60.buyers >= 5 && c.flow60.net >= 0;
    if (!healthy || held >= E.extendedHoldMs) return { fraction: 1, reason: healthy ? 'durée max prolongée' : 'durée max' };
  }
  return null;
}
