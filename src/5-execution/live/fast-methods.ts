/**
 * Méthodes JSON-RPC du chemin d'exécution réelle (blockhash, envoi, simulation, statut, hauteur de bloc) : un retard
 * y coûte un achat raté ou une vente tardive. Utilisée par src/shared/rpc-failover.ts pour le délai court avant
 * Helius. Rangée ici car seul src/5-execution/live peut nommer les méthodes d'envoi (test de sécurité « horaires »).
 */
export const FAST_METHODS = ['getLatestBlockhash', 'sendTransaction', 'simulateTransaction', 'getSignatureStatuses', 'getBlockHeight'];
