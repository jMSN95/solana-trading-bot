/**
 * Envoi par Jito (block engine) : la transaction porte un pourboire vers un compte de pourboire Jito et passe par les
 * validateurs Jito, ce qui réduit l'exposition aux sandwichs et améliore l'atterrissage aux heures chargées.
 * Pourboire DYNAMIQUE : centile choisi du « tip floor » public (pourboires qui ont atterri récemment), borné min / max.
 * Toute erreur Jito est non bloquante : la même transaction part aussi par le RPC (LIVE_RPC_URL).
 */
import { PublicKey } from '@solana/web3.js';

const TIP_FLOOR_URL = 'https://bundles.jito.wtf/api/v1/bundles/tip_floor';
const KEYS = { 25: 'landed_tips_25th_percentile', 50: 'landed_tips_50th_percentile', 75: 'landed_tips_75th_percentile', 95: 'landed_tips_95th_percentile', 99: 'landed_tips_99th_percentile' } as const;

async function rpc<T>(url: string, method: string, params: unknown[], timeoutMs = 4000): Promise<T> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  let j: { result?: T; error?: { message?: string } } = {};
  try {
    j = JSON.parse(text) as typeof j;
  } catch {
    /* réponse non JSON (page d'erreur, limite de débit) : le statut HTTP et le début du texte suffisent */
  }
  if (j.error || j.result === undefined) throw new Error(`Jito ${method} : HTTP ${r.status} ${j.error?.message ?? text.slice(0, 160)}`);
  return j.result;
}

/** Pourboire borné (lamports) à partir d'une valeur du tip floor en SOL. Pure (testée). */
export function boundedTip(floorSol: number | undefined, minLamports: number, maxLamports: number): number {
  const v = floorSol !== undefined && Number.isFinite(floorSol) && floorSol > 0 ? Math.ceil(floorSol * 1e9) : minLamports;
  return Math.min(maxLamports, Math.max(minLamports, v));
}

/** Écart minimal entre deux envois de transaction à Jito (limite publique : 1 / s par IP). */
export const MIN_GAP_MS = 1100;

/** Pause demandée par Jito dans son message (« Retry after 3760ms »), bornée à 10 s ; null si absente. Pure (testée). */
export function retryAfterMs(message: string): number | null {
  const m = /retry after (\d+)\s*ms/i.exec(message);
  return m ? Math.min(10_000, Number(m[1])) : null;
}

export class Jito {
  private accounts: PublicKey[] = [];
  /** Dernier tip floor lu (SOL), au centile choisi ; borné à chaque demande selon le côté (achat / vente). */
  private floorSol: number | undefined;
  private tipAt = 0;
  sent = 0;
  errors = 0;
  /** Envois sautés pour respecter la limite publique de Jito (1 transaction / s par IP, 08/12). */
  throttled = 0;
  /** Dernier message d'erreur de Jito (journalisé ; avant le 08/12 il était perdu). */
  lastError: string | null = null;
  private lastSendAt = Number.NEGATIVE_INFINITY;
  private blockedUntil = 0;

  constructor(
    private readonly url: string,
    private readonly percentile: keyof typeof KEYS,
    private readonly minLamports: number,
  ) {}

  /** Comptes de pourboire officiels (lus au démarrage). false = Jito indisponible, envoi par RPC seulement. */
  async init(): Promise<boolean> {
    try {
      const list = await rpc<string[]>(`${this.url}/api/v1/bundles`, 'getTipAccounts', []);
      this.accounts = list.map((k) => new PublicKey(k));
    } catch {
      this.accounts = [];
    }
    await this.refreshTip();
    return this.accounts.length > 0;
  }

  get ready(): boolean {
    return this.accounts.length > 0;
  }

  tipAccount(): PublicKey {
    const a = this.accounts[Math.floor(Math.random() * this.accounts.length)];
    if (!a) throw new Error('Jito : aucun compte de pourboire');
    return a;
  }

  /**
   * Pourboire courant, borné par `maxLamports` (plafond du côté : bas à l'achat où rater ne coûte rien, plus haut à la
   * vente où un retard pendant un rug coûte cher). Tip floor rafraîchi au plus toutes les 30 s, en arrière-plan.
   */
  tipLamports(maxLamports: number): number {
    if (Date.now() - this.tipAt > 30_000) void this.refreshTip();
    return boundedTip(this.floorSol, this.minLamports, maxLamports);
  }

  private async refreshTip(): Promise<void> {
    this.tipAt = Date.now();
    try {
      const r = await fetch(TIP_FLOOR_URL, { signal: AbortSignal.timeout(3000) });
      const j = (await r.json()) as Array<Record<string, number>>;
      const v = j[0]?.[KEYS[this.percentile]];
      if (v !== undefined && Number.isFinite(v)) this.floorSol = v;
    } catch {
      /* on garde le dernier pourboire connu */
    }
  }

  /**
   * Envoie une transaction signée (base64) ; renvoie la signature ou null (erreur non bloquante).
   * 08/12 : au plus 1 envoi toutes les 1,1 s, et pause demandée par Jito respectée (« Retry after N ms ») : avant, la
   * ré-émission toutes les 2 s plus les envois simultanés déclenchaient la limite publique et 100 % des envois échouaient.
   * Un envoi sauté n'est pas une erreur (la même transaction part aussi par le RPC).
   */
  async send(base64Tx: string, now = Date.now()): Promise<string | null> {
    if (now < this.blockedUntil || now - this.lastSendAt < MIN_GAP_MS) {
      this.throttled++;
      return null;
    }
    this.lastSendAt = now;
    try {
      const sig = await rpc<string>(`${this.url}/api/v1/transactions`, 'sendTransaction', [base64Tx, { encoding: 'base64' }]);
      this.sent++;
      this.lastError = null;
      return sig;
    } catch (err) {
      this.errors++;
      this.lastError = err instanceof Error ? err.message : String(err);
      const wait = retryAfterMs(this.lastError);
      if (wait !== null) this.blockedUntil = now + wait;
      return null;
    }
  }
}
