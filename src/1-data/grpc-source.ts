/**
 * Source gRPC Yellowstone (Geyser) pour le flux commun (cf. logs-feed). ARGENT FICTIF : lecture seule.
 *
 * Chaque transaction RÉUSSIE qui touche le programme suivi est convertie au même format qu'une notification
 * `logsSubscribe` (signature, slot, logs), puis passe par EXACTEMENT le même chemin que les WebSockets :
 * déduplication, course entre flux, santé, coupures, rattrapage. Les décodeurs des bots ne changent pas.
 *
 * Réglages (.env) :
 *   GRPC_ENDPOINT=https://…   adresse Yellowstone du fournisseur (Chainstack, Shyft, Triton…), vide = désactivé
 *   GRPC_TOKEN=…              jeton d'accès (en-tête x-token), jamais affiché
 *   GRPC_PING_MS=10000        ping applicatif (certains fournisseurs coupent un flux muet)
 *
 * Le client officiel est chargé à la demande : `npm install @triton-one/yellowstone-grpc`. Sans lui, et tant que
 * GRPC_ENDPOINT est vide, rien ne change pour le bot.
 */
import { env } from '../shared/env';

export interface GrpcEndpoint {
  url: string;
  token?: string;
}

/** Flux gRPC minimal (sous-ensemble du ClientDuplexStream du client Yellowstone). */
export interface GrpcStream {
  write(req: unknown, cb?: (err?: Error | null) => void): unknown;
  on(ev: 'data', fn: (u: GrpcUpdate) => void): unknown;
  on(ev: 'error', fn: (e: Error) => void): unknown;
  on(ev: 'end' | 'close', fn: () => void): unknown;
  end?(): void;
  cancel?(): void;
  destroy?(): void;
}

/** Ouvre un flux d'abonnement vers un point d'accès (remplaçable dans les tests). */
export type GrpcConnector = (ep: GrpcEndpoint) => Promise<GrpcStream>;

/** Mise à jour Yellowstone (champs utilisés seulement). */
export interface GrpcUpdate {
  filters?: string[];
  transaction?: {
    slot?: string | number | bigint;
    transaction?: {
      signature?: Uint8Array | Buffer;
      isVote?: boolean;
      meta?: { err?: unknown; logMessages?: string[] } | null;
    };
  };
  ping?: unknown;
  pong?: { id?: number };
}

/** Points d'accès gRPC configurés. */
export function grpcEndpoints(): GrpcEndpoint[] {
  const url = env.str('GRPC_ENDPOINT').trim();
  if (!url) return [];
  const token = env.str('GRPC_TOKEN').trim();
  return [{ url, ...(token ? { token } : {}) }];
}

/** Libellé sans jeton. */
export function grpcLabel(ep: GrpcEndpoint): string {
  try {
    return `grpc:${new URL(ep.url).host}`;
  } catch {
    return 'grpc';
  }
}

/** Requête d'abonnement : transactions réussies, hors votes, qui mentionnent `program`, au niveau processed. */
export function subscribeRequest(program: string): Record<string, unknown> {
  return {
    accounts: {},
    slots: {},
    transactions: { feed: { vote: false, failed: false, accountInclude: [program], accountExclude: [], accountRequired: [] } },
    transactionsStatus: {},
    blocks: {},
    blocksMeta: {},
    entry: {},
    accountsDataSlice: [],
    commitment: 0, // CommitmentLevel.PROCESSED
  };
}

export const pingRequest = (id: number): Record<string, unknown> => ({
  ping: { id },
  accounts: {},
  slots: {},
  transactions: {},
  transactionsStatus: {},
  blocks: {},
  blocksMeta: {},
  entry: {},
  accountsDataSlice: [],
});

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Encodage base58 (signatures Solana), sans dépendance. */
export function base58(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]!];
  return out;
}

/** Notification au format `logsSubscribe` (celui que LogsFeed sait traiter), ou null si rien à livrer. */
export function toLogsNotification(u: GrpcUpdate): { method: 'logsNotification'; params: { result: { context: { slot: number }; value: { signature?: string; err: unknown; logs?: string[] } } } } | null {
  const t = u.transaction;
  const tx = t?.transaction;
  if (!t || !tx || tx.isVote) return null;
  const slot = Number(t.slot ?? 0);
  return {
    method: 'logsNotification',
    params: {
      result: {
        context: { slot },
        value: {
          signature: tx.signature && tx.signature.length ? base58(tx.signature) : undefined,
          err: tx.meta?.err ?? null,
          logs: tx.meta?.logMessages ?? undefined,
        },
      },
    },
  };
}

/** Connecteur réel : client officiel Yellowstone, chargé à la demande. */
export const yellowstoneConnector: GrpcConnector = async (ep) => {
  let mod: { default?: unknown };
  try {
    const name = '@triton-one/yellowstone-grpc'; // import dynamique : dépendance facultative
    mod = (await import(name)) as { default?: unknown };
  } catch {
    throw new Error('client gRPC absent : lancer « npm install @triton-one/yellowstone-grpc »');
  }
  type ClientCtor = new (url: string, token: string | undefined, opts: Record<string, unknown>) => { connect?: () => Promise<void>; subscribe: () => Promise<GrpcStream> };
  const Client = (mod.default ?? mod) as ClientCtor;
  // client v10 (N-API) : options en camelCase ; l'ancienne clé « grpc.max_receive_message_length » était ignorée
  const client = new Client(ep.url, ep.token, { grpcMaxDecodingMessageSize: 64 * 1024 * 1024, grpcKeepAliveWhileIdle: true, grpcTcpNodelay: true });
  if (typeof client.connect === 'function') await client.connect();
  return client.subscribe();
};
