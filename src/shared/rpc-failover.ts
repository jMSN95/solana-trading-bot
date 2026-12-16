/**
 * Secours Helius pour le HTTP (03/12) : Chainstack d'abord, Helius automatiquement si Chainstack ne répond pas.
 *
 * Le flux temps réel avait déjà son secours (BackupGovernor). Le HTTP n'en avait pas : rattrapage, sondes anti-rug,
 * lecture des pools, Telegram et surtout l'exécution réelle (simulation, envoi, confirmation, VENTE pendant un rug)
 * dépendaient du seul RPC Chainstack. Désormais, une requête vers un RPC privé connu (RPC_URL, LIVE_RPC_URL,
 * RECOVERY_RPC_URL) qui échoue (réseau, délai, HTTP 429 ou 5xx) est rejouée telle quelle sur le RPC HTTP Helius.
 * Après un échec, les requêtes partent directement chez Helius pendant RPC_FAILOVER_COOLDOWN_MS (30 s), puis
 * Chainstack est réessayé. Les autres adresses (api.telegram.org, Jito…) ne sont jamais déroutées.
 *
 * Chaque requête Helius coûte 1 crédit, compté dans les plafonds jour / mois communs (logs/helius-usage-*.jsonl,
 * libellé « HTTP ») ; au-delà du plafond, plus de déroutage (l'erreur d'origine remonte, comme avant).
 * RPC_FAILOVER=off désactive le mécanisme.
 *
 * Délai du principal (03/12 soir) : avant, la requête Chainstack n'avait AUCUN délai propre (web3.js n'en met pas) : un
 * Chainstack qui ne répond plus bloquait l'achat ou la vente jusqu'à l'abandon de la connexion par le système.
 * Désormais : 2,5 s pour les requêtes de l'envoi réel (blockhash, envoi, simulation, statut, hauteur de bloc ;
 * RPC_FAILOVER_FAST_TIMEOUT_MS), 10 s pour les autres (RPC_FAILOVER_TIMEOUT_MS), puis Helius. Le délai ne couvre
 * que l'attente de la réponse (en-têtes), pas la lecture du corps. Un envoi rejoué chez Helius après un délai
 * dépassé garde la même signature : la chaîne ne l'exécute qu'une fois.
 */
import { BackupGovernor } from '../1-data/backup-governor';
import { FAST_METHODS } from '../5-execution/live/fast-methods';
import { env } from './env';

const HELIUS_HTTP = 'https://mainnet.helius-rpc.com/?api-key=';

export interface FailoverOptions {
  /** Adresses à secourir (comparées sans espace) ; vide = aucune. */
  primaries: string[];
  /** RPC de secours (Helius) ; null = pas de secours. */
  secondary: string | null;
  cooldownMs?: number;
  /** Délai du secours, et du principal pour les requêtes ordinaires (ms). */
  timeoutMs?: number;
  /** Délai du principal pour les requêtes de l'envoi réel (ms). */
  fastTimeoutMs?: number;
  /** Budget : false = plus de déroutage. */
  allow?: () => boolean;
  /** Appelé à chaque requête partie chez le secours. */
  onSecondary?: () => void;
  /** Appelé au premier déroutage après une période saine (pour les journaux). */
  onSwitch?: (reason: string) => void;
  now?: () => number;
}

export interface FailoverFetch {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
  readonly stats: { primaryFailures: number; secondaryRequests: number };
}

const urlOf = (input: string | URL | Request): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
/** Comparaison tolérante (espaces, barre finale). */
const norm = (u: string): string => u.trim().replace(/\/+$/, '').replace(/\/\?/, '?');
const retryable = (status: number): boolean => status === 429 || status >= 500;

const FAST_RE = new RegExp(`"method"\\s*:\\s*"(?:${FAST_METHODS.join('|')})"`);
/** Vrai si le corps (requête simple ou lot) contient une méthode de l'envoi réel. */
export const isFastRequest = (init?: RequestInit): boolean => {
  const b = init?.body;
  // web3.js envoie une chaîne JSON ; octets acceptés par précaution (revue Gemini)
  const text = typeof b === 'string' ? b : b instanceof Uint8Array ? new TextDecoder().decode(b) : '';
  return FAST_RE.test(text);
};

/** fetch avec repli : `base` reste utilisé pour tout le reste (tests : faux fetch). */
export function failoverFetch(o: FailoverOptions, base: typeof fetch = fetch): FailoverFetch {
  const primaries = new Set(o.primaries.map(norm).filter(Boolean));
  const cooldown = o.cooldownMs ?? 30_000;
  const timeout = o.timeoutMs ?? 10_000;
  const fastTimeout = o.fastTimeoutMs ?? 2_500;
  const now = o.now ?? Date.now;
  let badUntil = 0;
  const stats = { primaryFailures: 0, secondaryRequests: 0 };

  const viaSecondary = (init: RequestInit | undefined): Promise<Response> => {
    stats.secondaryRequests++;
    o.onSecondary?.();
    // nouveau délai : celui de l'appelant a pu expirer pendant l'échec du principal
    return base(o.secondary!, { ...init, signal: AbortSignal.timeout(timeout) });
  };

  const f = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    const canFail = o.secondary !== null && primaries.has(norm(url)) && norm(url) !== norm(o.secondary) && !(typeof Request !== 'undefined' && input instanceof Request);
    if (!canFail) return base(input, init);
    const allowed = () => o.allow?.() ?? true;
    if (now() < badUntil && allowed()) return viaSecondary(init);
    let reason: string;
    const limit = isFastRequest(init) ? fastTimeout : timeout;
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort(new Error(`délai ${limit} ms dépassé`));
    }, limit);
    const signal = init?.signal ? AbortSignal.any([init.signal, ctrl.signal]) : ctrl.signal;
    try {
      const res = await base(input, { ...init, signal });
      if (!retryable(res.status)) return res;
      reason = `HTTP ${res.status}`;
      if (!allowed()) return res;
    } catch (err) {
      // abandon voulu par l'appelant : pas de secours
      if (!timedOut && init?.signal?.aborted) throw err;
      reason = timedOut ? `délai ${limit} ms dépassé` : err instanceof Error ? err.message || err.name : String(err);
      if (!allowed()) throw err;
    } finally {
      clearTimeout(timer);
    }
    stats.primaryFailures++;
    if (now() >= badUntil) o.onSwitch?.(reason);
    badUntil = now() + cooldown;
    return viaSecondary(init);
  }) as FailoverFetch;
  Object.defineProperty(f, 'stats', { value: stats });
  return f;
}

/** RPC HTTP Helius si la clé est là et HELIUS_MODE ≠ off. */
export function heliusHttpUrl(): string | null {
  const key = env.str('HELIUS_API_KEY').trim();
  return key && env.str('HELIUS_MODE', 'backup') !== 'off' ? HELIUS_HTTP + encodeURIComponent(key) : null;
}

let shared: FailoverFetch | undefined;

/**
 * fetch commun à tout le processus (pools, sondes, rattrapage, Telegram, exécution réelle) : un seul état
 * « Chainstack en panne » et un seul compteur de crédits Helius.
 */
export function rpcFetch(): typeof fetch {
  if (shared) return shared;
  const secondary = env.bool('RPC_FAILOVER', true) ? heliusHttpUrl() : null;
  if (!secondary) return fetch;
  let governor: BackupGovernor | undefined;
  const gov = () =>
    (governor ??= new BackupGovernor({
      label: 'HTTP',
      dailyCredits: env.num('HELIUS_DAILY_CREDITS', 33_000),
      monthlyCredits: env.num('HELIUS_MONTHLY_CREDITS', 10_000_000),
      cycleDay: env.num('HELIUS_CYCLE_DAY', 1),
      monthlyStopPct: env.num('HELIUS_MONTHLY_STOP_PCT', 95),
      minDays: env.num('HELIUS_MIN_DAYS', 0),
      usageDir: env.str('LOG_DIR', 'logs'),
    }));
  shared = failoverFetch({
    primaries: ['RPC_URL', 'LIVE_RPC_URL', 'RECOVERY_RPC_URL'].map((k) => env.str(k)),
    secondary,
    cooldownMs: env.num('RPC_FAILOVER_COOLDOWN_MS', 30_000),
    timeoutMs: env.num('RPC_FAILOVER_TIMEOUT_MS', 10_000),
    fastTimeoutMs: env.num('RPC_FAILOVER_FAST_TIMEOUT_MS', 2_500),
    allow: () => !gov().wouldExceed(1),
    onSecondary: () => gov().rpcCredits(1),
    onSwitch: (reason) => console.warn(`${new Date().toISOString()} WARN  RPC Chainstack en échec (${reason}) : requêtes HTTP déroutées vers Helius ${Math.round(env.num('RPC_FAILOVER_COOLDOWN_MS', 30_000) / 1000)} s`),
  });
  process.once('exit', () => governor?.save());
  return shared;
}
