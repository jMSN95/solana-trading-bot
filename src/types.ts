/** Types partagés entre les couches. Horodatages en millisecondes epoch. */

/** Bonding curve en unités humaines (SOL ; tokens déjà divisés par 10^6). */
export interface Curve {
  virtualSol: number;
  virtualTokens: number;
  realSol: number;
  realTokens: number;
  complete: boolean;
}

/** Événement normalisé : sortie des couches 1-2, entrée des couches 3-4. */
export type MarketEvent =
  | { kind: 'create'; ts: number; mint: string; creator: string; name: string; symbol: string; quoteMint?: string; chainTs?: number; slot?: number; signature?: string; recovered?: boolean }
  | {
      kind: 'trade';
      ts: number;
      mint: string;
      trader: string;
      isBuy: boolean;
      sol: number;
      tokens: number;
      /** Courbe APRÈS ce trade. */
      curve: Curve;
      /** Monnaie de cotation (format 2026) ; absente = ancien format, coté SOL. */
      quoteMint?: string;
      mayhemMode?: boolean;
      /** Frais réels du trade (protocole + créateur, points de base) — mesuré : 125 dans 99 % des cas. */
      feeBps?: number;
      /** Heure du bloc on-chain (ms, précision 1 s) : sert à mesurer le retard du flux. */
      chainTs?: number;
      /** Slot Solana (~400 ms) : horloge on-chain plus fine que l'heure du bloc. */
      slot?: number;
      signature?: string;
      /** Relu par le rattrapage après une coupure du flux (heure = réception du rattrapage, pas du trade). */
      recovered?: boolean;
    }
  | { kind: 'migrate'; ts: number; mint: string; chainTs?: number; slot?: number; signature?: string; recovered?: boolean }
  /** Horloge (1/s) : sorties temporisées, coupe-circuit. */
  | { kind: 'tick'; ts: number };

/** État agrégé d'un token, ce que la stratégie « voit ». */
export interface TokenView {
  mint: string;
  symbol: string;
  creator: string;
  /** false si on a raté la création (âge inconnu). */
  seenCreation: boolean;
  ageSec: number;
  price: number;
  /** Prix / prix de lancement. */
  multiple: number;
  progressPct: number;
  curve: Curve;
  buys: number;
  sells: number;
  uniqueBuyers: number;
  /** SOL acheté en moyenne par acheteur, créateur exclu (gros wallets ⇒ profil d'initiés). */
  solPerBuyer: number;
  netSol: number;
  volumeSol: number;
  creatorSold: boolean;
  migrated: boolean;
  /** Courbe cotée en SOL avec des réserves cohérentes (seules celles-ci sont tradées). */
  solQuoted: boolean;
  quoteMint?: string;
  mayhemMode: boolean;
  /** Frais réels du token (dernier trade observé), points de base. */
  feeBps?: number;
  /** Nombre total de trades vus sur ce token. */
  tradesCount?: number;
  /** Trades dans la fenêtre de nervosité (30 s, ou tout l'historique si le token est plus jeune). */
  tradesInWindow?: number;
  /** Nervosité : moyenne de |P_i − P_{i−1}| / P_{i−1} sur la fenêtre (0,03 = 3 % par trade). null si < 2 prix. */
  nervosity30s?: number | null;
  /** SOL moyen par trade (achats et ventes). */
  avgTradeSol?: number;
  /** Part du SOL acheté (créateur exclu) dans le slot de création ou le suivant (≈ ≤ 800 ms) : signe de bundle. */
  sameSlotBuyShare?: number;
  /** Part du SOL acheté (créateur exclu) détenue par les 3 plus gros parmi les 10 premiers acheteurs. */
  earlyTop3Share?: number;
  /** Plus grand groupe de wallets distincts aux achats quasi identiques (±3 %) parmi les 20 premiers achats. */
  microBuyCluster?: number;
}

/** Proposition d'entrée d'une stratégie — pas un ordre : le RiskManager décide. */
export interface TradeSignal {
  mint: string;
  strategy: string;
  reason: string;
}

export interface SimulatedPosition {
  mint: string;
  symbol: string;
  creator: string;
  openedAt: number;
  /** SOL par token payé, frais pump.fun inclus. */
  entryPrice: number;
  tokens: number;
  /** SOL débité en tout (montant + frais + tip + rent ATA). */
  costSol: number;
  peakPrice: number;
  lastPrice: number;
  reason: string;
  /** Ventes ratées d'affilée (slippage, réseau) : au-delà de 0, on vend « à tout prix ». */
  exitFailures?: number;
  /** Pas de nouvel essai de vente avant cette heure (ms). */
  retryAfter?: number;
  /** Nervosité figée à l'entrée (sorties adaptatives). */
  nEntry?: number;
  /** Stop initial (%) et objectif (%) figés à l'entrée par la règle adaptative. */
  slPct?: number;
  tpPct?: number;
  /** Vente partielle (TP1) déjà faite. */
  tp1Done?: boolean;
  /** SOL déjà encaissé par des ventes partielles. */
  realizedSol?: number;
}

export interface Fill {
  side: 'buy' | 'sell';
  mint: string;
  /** Horodatage de confirmation simulée (événement + latence). */
  ts: number;
  /** Achat : SOL débité. Vente : SOL crédité net. */
  sol: number;
  tokens: number;
  price: number;
  feesSol: number;
  slippagePct: number;
  latencyMs: number;
}

export type ExecResult = { ok: true; fill: Fill } | { ok: false; reason: string; costSol: number };

export interface ClosedTrade {
  mint: string;
  symbol: string;
  openedAt: number;
  closedAt: number;
  costSol: number;
  proceedsSol: number;
  pnlSol: number;
  pnlPct: number;
  holdSec: number;
  entryReason: string;
  exitReason: string;
  /** Sorties adaptatives : nervosité et stop figés à l'entrée. */
  nEntry?: number;
  slPct?: number;
  tp1Done?: boolean;
}
