/**
 * Points d'accès WebSocket : WS_ENDPOINTS (+ WS_ENDPOINT), plus Helius si HELIUS_API_KEY est rempli.
 * La clé n'est jamais affichée : les libellés de flux la masquent (cf. endpointLabel).
 */
import { grpcEndpoints } from '../1-data/grpc-source';
import { env } from './env';

/**
 * PUBLIC_ENDPOINTS=off (02/12) : aucun point d'accès public Solana, ni WebSocket ni HTTP. Le flux vient alors du gRPC
 * (GRPC_ENDPOINT) et/ou de WebSockets privés (WS_ENDPOINTS), Helius en secours ; le HTTP vient de RPC_URL. Un réglage
 * manquant arrête le bot au démarrage au lieu de retomber en silence sur le public (en retard de 1 à 17 s).
 * Défaut on : comportement historique inchangé.
 */
export const publicEndpointsAllowed = (): boolean => env.bool('PUBLIC_ENDPOINTS', true);

/** Points d'accès publics connus (gratuits, limités, en retard). */
export function isPublicEndpoint(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return /(^|\.)solana\.com$/.test(host) || /(^|\.)publicnode\.com$/.test(host);
  } catch {
    return false;
  }
}

export const HELIUS_WS = 'wss://mainnet.helius-rpc.com/?api-key=';

/** HELIUS_MODE : backup (défaut, économise les crédits), always (flux permanent), off. */
const heliusMode = (): string => env.str('HELIUS_MODE', 'backup');
const heliusUrl = (): string | null => {
  const key = env.str('HELIUS_API_KEY').trim();
  return key && heliusMode() !== 'off' ? HELIUS_WS + encodeURIComponent(key) : null;
};

/** Flux principaux (toujours branchés). */
export function wsEndpoints(): string[] {
  const list = [...env.list('WS_ENDPOINTS'), ...env.list('WS_ENDPOINT')].filter((u) => publicEndpointsAllowed() || !isPublicEndpoint(u));
  const h = heliusUrl();
  if (h && heliusMode() === 'always') list.push(h);
  return [...new Set(list)];
}

/**
 * Flux WebSocket à brancher : ceux du .env ; sinon aucun si un gRPC est configuré (gRPC seul) ; sinon le public si
 * autorisé ; sinon refus explicite (PUBLIC_ENDPOINTS=off sans flux privé).
 */
export function feedWsEndpoints(publicFallback = PUBLIC_WS): string[] {
  const list = wsEndpoints();
  if (list.length > 0 || grpcEndpoints().length > 0) return list;
  if (publicEndpointsAllowed()) return [publicFallback];
  throw new Error('PUBLIC_ENDPOINTS=off : aucun flux privé (renseigner GRPC_ENDPOINT, WS_ENDPOINTS ou HELIUS_MODE=always)');
}

/** RPC HTTP général (pools, sondes, Telegram) : RPC_URL, sinon le public si autorisé, sinon refus. */
export function httpRpcUrl(): string {
  const url = env.str('RPC_URL').trim();
  if (url) return url;
  if (publicEndpointsAllowed()) return PUBLIC_HTTP_RPC;
  throw new Error('PUBLIC_ENDPOINTS=off : RPC_URL manquant (RPC HTTP privé, ex. Chainstack)');
}

/**
 * Flux de secours : Helius en mode backup. Mesuré le 24/11 : en continu, pump.fun + PumpSwap consomment
 * ~141 000 crédits/heure (20 crédits/Mo) : le plan gratuit (1 M/mois) serait vide en ~7 h.
 */
export function wsBackupEndpoints(): string[] {
  const h = heliusUrl();
  return h && heliusMode() === 'backup' ? [h] : [];
}

export const PUBLIC_HTTP_RPC = 'https://api.mainnet-beta.solana.com';
const PUBLIC_WS = 'wss://api.mainnet-beta.solana.com';
export const HELIUS_HTTP = 'https://mainnet.helius-rpc.com/?api-key=';

/**
 * RPC HTTP du rattrapage après coupure.
 *  - RECOVERY_RPC=helius (défaut si HELIUS_API_KEY est rempli et HELIUS_MODE ≠ off) : RPC Helius, 50 requêtes/s sur
 *    l'offre Developer, 1 crédit par requête, COMPTÉ dans HELIUS_DAILY_CREDITS ; repli sur le RPC public si le
 *    plafond du jour serait dépassé ;
 *  - RECOVERY_RPC=public : RPC public Solana (gratuit, ~3 requêtes/s pour ne pas se faire bloquer) ;
 *  - RECOVERY_RPC_URL : adresse imposée (non comptée).
 */
export function recoveryRpc(): { url: string; helius: boolean; publicUrl?: string } {
  // PUBLIC_ENDPOINTS=off : le repli après plafond Helius se fait sur RPC_URL (privé) au lieu du public
  const fallback = publicEndpointsAllowed() ? PUBLIC_HTTP_RPC : env.str('RPC_URL').trim() || undefined;
  const custom = env.str('RECOVERY_RPC_URL').trim();
  if (custom) return { url: custom, helius: false, publicUrl: fallback };
  const key = env.str('HELIUS_API_KEY').trim();
  const want = env.str('RECOVERY_RPC', key && heliusMode() !== 'off' ? 'helius' : 'public');
  if (want === 'helius' && key) return { url: HELIUS_HTTP + encodeURIComponent(key), helius: true, publicUrl: fallback };
  if (fallback) return { url: fallback, helius: false, publicUrl: fallback };
  throw new Error('PUBLIC_ENDPOINTS=off : aucun RPC de rattrapage (RECOVERY_RPC_URL, RPC_URL ou HELIUS_API_KEY)');
}

/** Compatibilité : adresse seule. */
export function recoveryRpcUrl(): string {
  return recoveryRpc().url;
}
