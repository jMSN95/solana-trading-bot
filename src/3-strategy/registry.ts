/** Registre des stratégies : chaque version reste disponible pour comparaison et rejeu. */
import { env } from '../shared/env';
import { EarlyStrategy, loadEarlyParams, loadMomentumParams, MomentumStrategy, type Strategy } from './strategies';

const FACTORIES: Record<string, () => Strategy> = {
  momentum: () => new MomentumStrategy(loadMomentumParams()),
  early: () => new EarlyStrategy(loadEarlyParams()),
  /** v3 (04h20) : early + pas de « gros wallets » (≤ 1 SOL par acheteur). Sortie à 60 s : RISK_MAX_HOLD_SEC. */
  early3: () => new EarlyStrategy({ ...loadEarlyParams(), maxSolPerBuyer: env.num('EARLY3_MAX_SOL_PER_BUYER', 1) }, 'early3'),
};

export const STRATEGY_NAMES = Object.keys(FACTORIES);

export function registerStrategy(name: string, make: () => Strategy): void {
  FACTORIES[name] = make;
  if (!STRATEGY_NAMES.includes(name)) STRATEGY_NAMES.push(name);
}

export function makeStrategy(name: string): Strategy {
  const f = FACTORIES[name];
  if (!f) throw new Error(`stratégie inconnue : ${name}`);
  return f();
}
