import type { Curve, ExecResult } from '../types';

export interface OrderRequest {
  mint: string;
  /** Achat : SOL à dépenser. Vente : tokens à vendre. */
  amount: number;
  /** Courbe AU MOMENT DE L'EXÉCUTION (pas de la décision). */
  curve: Curve;
  /** Prix spot vu au moment de la décision : sert au contrôle de slippage. */
  refPrice: number;
  ts: number;
  maxSlippagePct: number;
  /** Délai décision → exécution déjà écoulé (ms). */
  delayMs: number;
  /** Frais réels du token (points de base) ; à défaut, ceux de la configuration. */
  feeBps?: number;
  /** Vente partielle : tokens détenus en tout (ils sont tous dans la courbe) ; le compte token reste ouvert. */
  heldTokens?: number;
}

/**
 * Contrat d'exécution unique.
 *  - PaperExecutor : argent fictif — la seule implémentation de ce projet.
 *  - JitoExecutor  : à écrire SEULEMENT après validation sur deux périodes réelles (J5).
 *
 * Le bot décide à l'instant t, demande `nextDelayMs()`, puis n'exécute l'ordre qu'au premier
 * événement de marché postérieur à t + délai, avec la courbe de ce moment-là : le slippage est
 * donc celui du VRAI marché pendant le délai, pas une hypothèse.
 */
export interface Executor {
  readonly mode: 'paper' | 'live';
  balanceSol(): number;
  /**
   * Délai décision → transaction exécutée (retard du flux + atterrissage de la tx).
   * `measuredFeedLagMs` : retard du flux mesuré en direct ; à défaut, valeur de configuration.
   */
  nextDelayMs(measuredFeedLagMs?: number | null): number;
  buy(order: OrderRequest): Promise<ExecResult>;
  sell(order: OrderRequest): Promise<ExecResult>;
}
