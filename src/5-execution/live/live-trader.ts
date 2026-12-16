/**
 * Exécution RÉELLE sur PumpSwap (refonte du 01/12) : recopie les décisions d'un compte fictif (PORTEFEUILLE par défaut).
 *
 * Principe « miroir » : la stratégie, les filtres, les horaires et le gestionnaire de risque restent ceux du fictif,
 * inchangés. Quand le compte suivi DÉCIDE d'acheter ou de vendre, ce module envoie la vraie transaction, avec :
 *  - sa propre mise (LIVE_SOL_PER_TRADE) et ses propres plafonds (guard.ts), vérifiés juste avant chaque achat ;
 *  - un prix limite inscrit dans la transaction (min_out / max_in du programme) : au-delà, elle échoue sur chaîne ;
 *  - les quantités RÉELLES lues dans la transaction confirmée (solde SOL et tokens avant / après), jamais estimées ;
 *  - une réconciliation toutes les 2 s : une position réelle que le compte fictif ne détient plus (achat fictif raté,
 *    fin de séance, arrêt) est vendue ; aucune position réelle ne reste sans suivi ;
 *  - un journal complet (LIVE_DIR/journal-JOUR.jsonl) et un état persistant (positions, perte du jour) relu à chaque
 *    séance : une position laissée par un arrêt brutal est vendue au démarrage suivant (« reprise »).
 *
 * Mode ombre : mêmes transactions, SIMULÉES (simulateTransaction), jamais signées ni envoyées.
 * Toute erreur ici est journalisée et ne touche jamais la simulation fictive.
 */
import { rpcFetch } from '../../shared/rpc-failover';
import { base58 } from '../../1-data/grpc-source';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import { sellBaseInput as sellBaseQuote } from '@pump-fun/pump-swap-sdk';
import { createBurnInstruction, createCloseAccountInstruction, getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { OnlinePumpAmmSdk, PUMP_AMM_SDK } from '@pump-fun/pump-swap-sdk';
import BN from 'bn.js';
import type { LiveConfig } from './config';
import { toExactQuoteIn } from './exact-in';
import { type FeeChoice, hiddenRentTooHigh, preferExistingFeeAccounts } from './fee-accounts';
import { accountsToClose, canBuy, coolDown, type GuardState, type InflightBuy, inflightOutcome, lastChanceBuy, parisDay, poolSide, type RealPosition, rollDay, sellQty, stopBlocksBuys, type TokenAccountInfo, worthlessLeftover } from './guard';

/**
 * Instructions de VENTE d'une position, selon le côté du SOL : cotation → on vend la base (le token) ;
 * base (« base-sol ») → on dépense la cotation (le token) contre la base (le SOL). Partagé par le réel et l'ombre.
 */
async function sellIxs(st: Awaited<ReturnType<OnlinePumpAmmSdk['swapSolanaState']>>, solSide: 'quote' | 'base', qty: bigint, slipPct: number): Promise<TransactionInstruction[]> {
  const q = new BN(qty.toString());
  if (solSide === 'quote') return PUMP_AMM_SDK.sellBaseInput(st, q, slipPct);
  // 08/12 : entrée exacte (tous les tokens, SOL minimum) au lieu de sortie exacte, qui échouait dès que le prix baissait
  const prog = (PUMP_AMM_SDK as unknown as { offlineProgram: { programId: PublicKey; coder: { instruction: Parameters<typeof toExactQuoteIn>[2] } } }).offlineProgram;
  return toExactQuoteIn(await PUMP_AMM_SDK.buyQuoteInput(st, q, slipPct), prog.programId, prog.coder.instruction, q, slipPct);
}

/** La clé privée reste en mémoire seulement en mode réel (10/12). Pure (testée). */
export function signerAllowed(mode: LiveConfig['mode']): boolean {
  return mode === 'reel';
}

/**
 * Erreurs PumpSwap de la protection de prix (IDL du SDK 2.2.0) : 6004 ExceededSlippage (max_in / min_out dépassé),
 * 6040 BuySlippageBelowMinBaseAmountOut (entrée exacte : moins que le minimum). Pure (testée).
 */
export function isPriceGuardError(err: unknown): boolean {
  const code = (err as { InstructionError?: [number, { Custom?: number } | string] } | null)?.InstructionError?.[1];
  return typeof code === 'object' && code !== null && (code.Custom === 6004 || code.Custom === 6040);
}

/** Fermetures de comptes vides par transaction (≈ 3 000 CU chacune). */
const CLOSES_PER_TX = 8;
/** Délai avant la 2e tentative de fermeture des comptes de token après une erreur (blockhash introuvable, réseau). */
const CLOSE_RETRY_MS = 3_000;
/** Ombre : SOL minimum du détenteur emprunté pour simuler la vente (loyer du compte SOL temporaire, frais, pourboire). */
const SHADOW_HOLDER_MIN_LAMPORTS = 10_000_000;
/** Ombre (05/12) : détenteurs essayés au plus pour simuler une vente. */
const SHADOW_SELL_MAX_TRIES = 3;
/** Ombre (10/12) : délai avant de lire le prix de vente = temps réel d'une vente jusqu'à la chaîne (réglable). */
const SHADOW_SELL_LAND_MS = Number(process.env.SHADOW_SELL_LAND_MS ?? 700);
const SHADOW_RECENT_USERS = 12; // 12 × (2 ATA + 1 compte) = 36 comptes : un seul getMultipleAccounts (limite 100)
/** Ombre : quantité empruntée trop petite pour couvrir les frais du pool (erreur levée par le SDK avant la simulation). */
const DUST_ERR = /quote budget does not cover the fees/;

/** Échec de simulation dû au détenteur emprunté (pas aux instructions de vente) : SOL, tokens ou compte du détenteur. Pure (testée). */
export function holderArtifact(logs: readonly string[] | undefined): boolean {
  return (logs ?? []).some((l) => /insufficient lamports|Error: insufficient funds|AccountNotInitialized/.test(l));
}
import { Jito } from './jito';
import { loadSigner } from './signer';

/** Texte d'une erreur d'envoi RPC : message + dernières lignes de logs du preflight s'il y en a. Pure (testée). */
export function sendErrorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const logs = (err as { logs?: unknown } | null)?.logs;
  const tail = Array.isArray(logs) ? logs.slice(-4).map(String).join(' | ') : '';
  return (tail ? `${msg} [logs : ${tail}]` : msg).slice(0, 600);
}

export interface Decision {
  side: 'buy' | 'sell';
  pool: string;
  /** Vente : part des tokens à vendre (1 = tout). */
  fraction: number;
  reason: string;
  tag?: string;
}

/** Ce que le miroir doit savoir du compte fictif suivi (pour la réconciliation). */
export interface MirrorSource {
  holds(pool: string): boolean;
}

interface Fill {
  sig: string;
  solDelta: number;
  tokenDelta: bigint;
  feeLamports: number;
}

type PersistedShadow = Omit<ShadowPosition, 'tokens' | 'soldTokens'> & { pool: string; tokens: string; soldTokens: string };
type Persisted = { guard: GuardState; positions: Array<Omit<RealPosition, 'tokens'> & { tokens: string }>; inflight?: InflightBuy[]; shadow?: PersistedShadow[] };

export class LiveTrader {
  private readonly conn: Connection;
  private readonly sdk: OnlinePumpAmmSdk;
  private readonly jito?: Jito;
  private signer?: Keypair;
  private wallet!: PublicKey;
  private walletSol = 0;
  readonly positions = new Map<string, RealPosition>();
  /** Ombre : simulation non journalisée par execute (shadowSell journalise après ses essais), et son résultat. */
  private silentSim = false;
  /** 15/12 : le dernier achat (simulé ou réel) a été refusé par la protection de prix (6004/6040) → un nouvel essai. */
  private lastPriceGuard = false;
  private lastSim?: Record<string, unknown>;
  private lastSimLogs: string[] = [];
  private guard: GuardState;
  private readonly chains = new Map<string, Promise<void>>();
  private pendingBuys = 0;
  /** Achats signés et envoyés, pas encore confirmés (par signature), sauvés dans etat.json (audit P0 du 08/12). */
  private readonly inflight = new Map<string, InflightBuy>();
  private timer?: ReturnType<typeof setInterval>;
  private source?: MirrorSource;
  private closing = false;
  readonly stats = { buys: 0, sells: 0, refused: 0, failed: 0, simulated: 0 };
  /**
   * 10/12 soir : positions de l'OMBRE (jamais réelles). Tokens = ceux que la simulation d'achat aurait donnés ; à la vente
   * du compte suivi, le SOL rendu est calculé avec la formule du SDK sur les réserves du pool lues à cet instant.
   */
  readonly shadowPos = new Map<string, ShadowPosition>();
  readonly shadowDay = { day: '', pnlSol: 0, trades: 0, gagnes: 0 };
  private readonly sellFailures = new Map<string, number>();
  private readonly sellRetryAt = new Map<string, number>();
  /** Ombre : derniers portefeuilles vus sur chaque pool (candidats détenteurs pour simuler la vente). */
  private readonly recentUsers = new Map<string, string[]>();

  constructor(private readonly c: LiveConfig) {
    mkdirSync(c.dir, { recursive: true });
    // Chainstack d'abord, Helius automatiquement si Chainstack ne répond pas (vente pendant un rug comprise)
    this.conn = new Connection(c.rpcUrl, { commitment: 'confirmed', fetch: rpcFetch() });
    this.sdk = new OnlinePumpAmmSdk(this.conn);
    if (c.jito) this.jito = new Jito(c.jitoUrl, c.jitoTipPercentile, c.jitoTipMinLamports);
    this.guard = { day: parisDay(Date.now()), realizedSol: 0, consecutiveErrors: 0 };
  }

  private get stateFile(): string {
    return `${this.c.dir}/etat.json`;
  }

  /** Appelé à chaque ligne du journal (alertes Telegram) ; une erreur ici ne touche jamais un trade. */
  onEvent?: (row: Record<string, unknown>) => void;
  /** Alimentation du Mac (garde du 04/12) : sur batterie ⇒ aucun nouvel achat ; critique ⇒ tout est vendu. */
  power: 'secteur' | 'batterie' | 'critique' = 'secteur';

  private journal(row: Record<string, unknown>): void {
    const full = { at: new Date().toISOString(), mode: this.c.mode, ...row };
    try {
      appendFileSync(`${this.c.dir}/journal-${parisDay(Date.now())}.jsonl`, JSON.stringify(full) + '\n');
    } catch {
      /* disque : le trade continue */
    }
    try {
      this.onEvent?.(full);
    } catch {
      /* alerte : le trade continue */
    }
  }

  private save(): void {
    const p: Persisted = {
      guard: this.guard,
      positions: [...this.positions.values()].map((x) => ({ ...x, tokens: x.tokens.toString() })),
      inflight: [...this.inflight.values()],
      // 11/12 (§40) : positions de l'ombre aussi, pour qu'elles passent à la séance suivante comme celles du fictif
      shadow: [...this.shadowPos].map(([pool, x]) => ({ ...x, pool, tokens: x.tokens.toString(), soldTokens: x.soldTokens.toString() })),
    };
    try {
      writeFileSync(this.stateFile, JSON.stringify(p, null, 1));
    } catch {
      /* réessayé au prochain trade */
    }
  }

  /** Charge le wallet, l'état persistant et Jito. Lève une erreur si quelque chose manque (le bot ne démarre pas). */
  async init(source: MirrorSource): Promise<void> {
    this.source = source;
    if (this.c.keypairFile) {
      // 08/12 : copie + signature de contrôle (avant, effacer le tableau effaçait aussi la clé du Keypair) — cf. signer.ts
      this.signer = loadSigner(readFileSync(this.c.keypairFile, 'utf8'));
    }
    this.wallet = this.signer?.publicKey ?? new PublicKey(this.c.walletPubkey ?? '');
    if (this.c.walletPubkey && this.signer && this.c.walletPubkey !== this.signer.publicKey.toBase58())
      throw new Error('LIVE_WALLET_PUBKEY ne correspond pas à LIVE_KEYPAIR_FILE');
    // 10/12 (revue ChatGPT) : hors réel, la clé ne sert qu'à connaître l'adresse ; elle est jetée tout de suite. Toutes
    // les signatures exigent this.signer : en ombre, aucune transaction ne peut plus être signée, même par erreur.
    if (!signerAllowed(this.c.mode)) this.signer = undefined;
    if (existsSync(this.stateFile)) {
      const p = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Persisted;
      this.guard = rollDay(p.guard, parisDay(Date.now()));
      this.resumeAfterErrors();
      for (const x of p.positions) this.positions.set(x.pool, { ...x, tokens: BigInt(x.tokens) });
      for (const x of p.shadow ?? []) if (this.c.mode === 'ombre') this.shadowPos.set(x.pool, { mint: x.mint, tokens: BigInt(x.tokens), soldTokens: BigInt(x.soldTokens), costLamports: x.costLamports, outLamports: x.outLamports, openedAt: x.openedAt, ...(x.carried ? { carried: true } : {}) });
      // audit P0 du 08/12 : achats envoyés mais pas confirmés au moment d'un arrêt brutal → issue lue sur la chaîne
      for (const b of p.inflight ?? []) if (!this.positions.has(b.pool)) await this.recoverInflight(b);
      this.save();
    }
    await this.refreshBalance();
    if (this.jito && !(await this.jito.init())) this.journal({ event: 'jito-indisponible' });
    this.journal({
      event: 'demarrage',
      wallet: this.wallet.toBase58(),
      soldeSol: this.walletSol,
      positionsReprises: this.positions.size,
      guard: this.guard,
      jito: this.jito?.ready ?? false,
      // audit du 08/12 : preuve de la configuration réellement chargée par CE processus (aucun secret)
      config: { compte: this.c.account, mise: this.c.solPerTrade, positionsMax: this.c.maxOpen, perteMaxJour: this.c.maxDailyLossSol, arretDuJour: this.c.dailyStopSol, reserve: this.c.reserveSol, glissementAchat: this.c.buySlippagePct, glissementVente: this.c.sellSlippagePct, glissementUrgence: this.c.emergencySlippagePct, prioriteMicroLamports: this.c.priorityMicroLamports, cu: this.c.computeUnitLimit, pourboireMaxAchat: this.c.jitoTipMaxBuyLamports, pourboireMaxVente: this.c.jitoTipMaxSellLamports, pauseErreursMin: this.c.errorCooldownMs / 60_000, baseSol: !!this.c.allowBaseSol },
    });
    // reprise : positions laissées par une séance précédente (arrêt brutal) → vendues tout de suite. 11/12 (§40) : sauf
    // celles gardées volontairement en fin de séance (carried) : elles restent, et la réconciliation (toutes les 2 s) les
    // vend si le compte fictif suivi ne les a pas reprises (séance trop tardive, compte changé, code retiré).
    for (const [pool, p] of [...this.positions]) {
      if (p.carried) {
        delete p.carried;
        this.journal({ event: 'position-gardee', pool, mint: p.baseMint, solIn: p.solIn, depuisMs: Date.now() - p.openedAt });
      } else this.enqueue(pool, () => this.sell(pool, 1, 'reprise au démarrage', true));
    }
    for (const [pool, p] of this.shadowPos) {
      if (p.carried) this.journal({ event: 'ombre-position-gardee', pool, mint: p.mint, depuisMs: Date.now() - p.openedAt });
      else this.shadowPos.delete(pool); // arrêt brutal : l'ombre ne reprend que ce qui a été gardé volontairement
      delete p.carried;
    }
    this.save();
    // loyers laissés par les séances précédentes (comptes de token vidés mais pas fermés) : récupérés avant tout achat
    await this.closeEmptyAccounts();
    this.timer = setInterval(() => this.reconcile(), 2000);
  }

  banner(): string {
    return `EXÉCUTION ${this.c.mode === 'reel' ? 'RÉELLE (ARGENT RÉEL)' : 'OMBRE (simulée, rien n’est envoyé)'} : compte suivi ${this.c.account}, wallet ${this.wallet.toBase58()}, solde ${this.walletSol.toFixed(4)} SOL, mise ${this.c.solPerTrade} SOL, ${this.c.maxOpen} position(s) max, perte max/jour ${this.c.maxDailyLossSol} SOL, arrêt du jour ${this.c.dailyStopSol > 0 ? `à −${this.c.dailyStopSol} SOL` : 'non'}, Jito ${this.jito?.ready ? 'oui' : 'non'}`;
  }

  /** Ombre seulement : retient les 12 derniers portefeuilles distincts vus sur chaque pool (5 000 pools au plus). 05/12 : 5 ne suffisaient pas (vendeurs déjà sortis, bots sans SOL) : « aucun détenteur » 2 fois sur 288 et pas assez de candidats pour 3 essais. */
  noteUser(pool: string, user: string): void {
    if (this.c.mode !== 'ombre' || !user) return;
    const l = this.recentUsers.get(pool) ?? [];
    if (l[0] === user) return;
    this.recentUsers.delete(pool);
    this.recentUsers.set(pool, [user, ...l.filter((u) => u !== user)].slice(0, SHADOW_RECENT_USERS));
    if (this.recentUsers.size > 5000) this.recentUsers.delete(this.recentUsers.keys().next().value as string);
  }

  /** Décision du compte fictif suivi. N'attend pas : l'ordre part dans la file du pool. */
  onDecision(d: Decision): void {
    if (this.closing) return;
    if (d.side === 'buy') this.enqueue(d.pool, () => this.buy(d.pool, d.tag));
    else if (this.c.mode === 'ombre' && this.shadowPos.has(d.pool)) this.enqueue(d.pool, () => this.shadowClose(d.pool, d.fraction, d.reason));
    else this.enqueue(d.pool, () => this.sell(d.pool, d.fraction, d.reason, false));
  }

  /** Ombre : résultat calculé du jour (relu dans le journal au changement de jour ou au démarrage). */
  private shadowDayNow(): number {
    const day = parisDay(Date.now());
    if (this.shadowDay.day !== day) Object.assign(this.shadowDay, { day, ...shadowDayFromJournal(`${this.c.dir}/journal-${day}.jsonl`) });
    return this.shadowDay.pnlSol;
  }

  /** Frais fixes d'une transaction (signature + priorité sur la limite de calcul demandée + pourboire Jito). */
  private txFeeLamports(kind: 'achat' | 'vente'): number {
    const tip = this.jito?.ready ? this.jito.tipLamports(kind === 'achat' ? this.c.jitoTipMaxBuyLamports : this.c.jitoTipMaxSellLamports) : 0;
    return 5000 + Math.ceil((this.c.computeUnitLimit * this.c.priorityMicroLamports) / 1e6) + tip;
  }

  /**
   * Ombre : vente de la position simulée. SOL rendu = formule de vente du SDK (frais LP, protocole et créateur compris)
   * sur les réserves lues maintenant, moins les frais fixes de la transaction. Rien n'est envoyé.
   */
  private async shadowClose(pool: string, fraction: number, reason: string): Promise<void> {
    const p = this.shadowPos.get(pool);
    if (!p) return;
    const qty = fraction >= 1 ? p.tokens - p.soldTokens : (p.tokens * BigInt(Math.round(fraction * 1e6))) / 1_000_000n;
    if (qty <= 0n) return;
    let out = 0;
    let err: string | undefined;
    try {
      // 10/12 22h20 : une vraie vente arrive sur la chaîne ~0,7 s après la décision (construction, envoi, inclusion) ;
      // le prix est lu à ce moment-là, pas à la décision (1re vente de l'ombre : −48 % au lieu de −68 % au fictif)
      await new Promise((r) => setTimeout(r, SHADOW_SELL_LAND_MS));
      const st = await this.swapState(pool, this.wallet);
      out = Math.max(0, shadowSellLamports(st, qty) - this.txFeeLamports('vente'));
    } catch (e) {
      err = String(e).slice(0, 200); // pool vidé ou illisible : SOL rendu compté 0 (comme un rug)
    }
    p.soldTokens += qty;
    p.outLamports += out;
    if (p.soldTokens < p.tokens && fraction < 1) return;
    this.shadowPos.delete(pool);
    const pnl = (p.outLamports - p.costLamports) / 1e9;
    const day = parisDay(Date.now());
    if (this.shadowDay.day !== day) Object.assign(this.shadowDay, { day, ...shadowDayFromJournal(`${this.c.dir}/journal-${day}.jsonl`) });
    this.shadowDay.pnlSol += pnl;
    this.shadowDay.trades++;
    if (pnl > 0) this.shadowDay.gagnes++;
    this.journal({
      event: 'ombre-vente',
      pool,
      mint: p.mint,
      reason,
      solIn: p.costLamports / 1e9,
      solOut: p.outLamports / 1e9,
      pnlSol: pnl,
      pnlPct: (pnl / (p.costLamports / 1e9)) * 100,
      dureeMs: Date.now() - p.openedAt,
      ombreJour: +this.shadowDay.pnlSol.toFixed(6),
      ombreTrades: this.shadowDay.trades,
      ombreGagnes: this.shadowDay.gagnes,
      ...(err ? { err } : {}),
    });
  }

  private enqueue(pool: string, fn: () => Promise<void>): void {
    const prev = this.chains.get(pool) ?? Promise.resolve();
    const next = prev.then(fn).catch((err) => this.journal({ event: 'erreur', pool, err: String(err) }));
    this.chains.set(pool, next);
    void next.finally(() => {
      if (this.chains.get(pool) === next) this.chains.delete(pool);
    });
  }

  private stopFile(): string | null {
    try {
      return existsSync(this.c.stopFile) ? readFileSync(this.c.stopFile, 'utf8').trim() : null;
    } catch {
      return null;
    }
  }

  /** Toutes les 2 s : arrêt d'urgence « VENDRE », positions réelles orphelines (le fictif ne les détient plus). */
  private reconcile(): void {
    this.guard = rollDay(this.guard, parisDay(Date.now()));
    this.resumeAfterErrors();
    const stop = this.stopFile();
    for (const [pool, p] of this.positions) {
      if (this.chains.has(pool)) continue;
      if (stop?.toUpperCase().startsWith('VENDRE')) this.enqueue(pool, () => this.sell(pool, 1, "arrêt d'urgence (VENDRE)", true));
      else if (this.power === 'critique') this.enqueue(pool, () => this.sell(pool, 1, 'batterie critique du Mac', true));
      else if (Date.now() - p.openedAt > 15_000 && this.source && !this.source.holds(pool)) this.enqueue(pool, () => this.sell(pool, 1, 'réconciliation : plus détenue par le compte fictif', true));
    }
    // 11/12 (§40) : position de l'ombre que le compte fictif ne détient plus (reprise ratée) : fermée au prix du moment
    for (const [pool, p] of this.shadowPos)
      if (!this.chains.has(pool) && Date.now() - p.openedAt > 15_000 && this.source && !this.source.holds(pool)) this.enqueue(pool, () => this.shadowClose(pool, 1, 'réconciliation : plus détenue par le compte fictif'));
  }

  private async refreshBalance(): Promise<void> {
    try {
      this.walletSol = (await this.conn.getBalance(this.wallet, 'confirmed')) / 1e9;
    } catch {
      /* on garde la dernière valeur */
    }
  }

  /**
   * État du pool pour construire un swap, avec les destinataires des frais restreints à ceux dont le compte de token
   * existe déjà (08/12 : sinon le programme le crée à nos frais, ≈ 0,0015 SOL perdu à chaque fois ; voir fee-accounts.ts).
   * En cas d'erreur de lecture, l'état brut du SDK (comportement d'avant).
   */
  private async swapChoice(pool: string, owner: PublicKey): Promise<FeeChoice> {
    const st = await this.sdk.swapSolanaState(new PublicKey(pool), owner);
    try {
      return await preferExistingFeeAccounts(this.conn, st);
    } catch {
      return { state: st, checked: false, hiddenRentLamports: 0 };
    }
  }

  private async swapState(pool: string, owner: PublicKey): Promise<FeeChoice['state']> {
    return (await this.swapChoice(pool, owner)).state;
  }

  private async buy(pool: string, tag?: string): Promise<void> {
    const refused = this.closing ? 'fin de séance en cours' : this.power !== 'secteur' ? `Mac sur batterie${this.power === 'critique' ? ' (critique)' : ''}` : canBuy(this.c, this.guard, { pool, now: Date.now(), walletSol: this.walletSol, open: this.positions, pending: this.pendingBuys, stopFile: stopBlocksBuys(this.c.mode, this.stopFile() !== null), shadowDaySol: this.shadowDayNow() });
    if (refused) {
      this.stats.refused++;
      this.journal({ event: 'achat-refuse', pool, tag, raison: refused });
      return;
    }
    this.pendingBuys++;
    try {
      const choice = await this.swapChoice(pool, this.wallet);
      const state = choice.state;
      // 08/12 : si aucun destinataire des frais n'a encore de compte, le loyer serait perdu à l'achat puis à la vente
      // revue ChatGPT du 08/12 : si la vérification n'a pas pu se faire, le loyer est inconnu → pas d'achat
      if (!choice.checked) {
        this.journal({ event: 'achat-refuse', pool, tag, raison: 'comptes des destinataires des frais illisibles (RPC)' });
        return;
      }
      if (hiddenRentTooHigh(choice.hiddenRentLamports, this.c.solPerTrade)) {
        this.journal({ event: 'achat-refuse', pool, tag, raison: `loyer caché ${(choice.hiddenRentLamports / 1e9).toFixed(5)} SOL > 1 % de la mise` });
        return;
      }
      const side = poolSide(state.pool.baseMint.toBase58(), state.pool.quoteMint.toBase58(), NATIVE_MINT.toBase58());
      if (!side) {
        this.journal({ event: 'achat-refuse', pool, tag, raison: `pool sans SOL (base ${state.pool.baseMint.toBase58()}, quote ${state.pool.quoteMint.toBase58()})` });
        return;
      }
      if (side.solSide === 'base' && !this.c.allowBaseSol) {
        this.journal({ event: 'achat-refuse', pool, tag, raison: 'pool base-sol (fermes à rug, LIVE_ALLOW_BASE_SOL=false)' });
        return;
      }
      if (state.pool.isMayhemMode) {
        this.journal({ event: 'achat-refuse', pool, tag, raison: 'pool en mode mayhem' });
        return;
      }
      const lamports = new BN(Math.floor(this.c.solPerTrade * 1e9));
      // SOL en cotation : on dépense la cotation ; SOL en base : on « vend » la base (le SOL) contre la cotation (le token)
      const buyIxs = (st: typeof state) => (side.solSide === 'quote' ? PUMP_AMM_SDK.buyQuoteInput(st, lamports, this.c.buySlippagePct) : PUMP_AMM_SDK.sellBaseInput(st, lamports, this.c.buySlippagePct));
      // 15/12 : ~5 % des achats simulés refusés par la protection de prix (ExceededSlippage, prix +6 à +8 % entre la
      // lecture du pool et l'envoi sur des pools neufs très actifs). Un seul nouvel essai, pool RELU, même glissement
      // (3 %) : jamais de marge élargie. Le 1er refus est journalisé à part (achat-relance), hors compteur des simulations.
      this.lastPriceGuard = false;
      let fill = await this.execute('achat', pool, side.tokenMint, await buyIxs(state), { solEn: side.solSide, relancable: true });
      if (!fill && this.lastPriceGuard) {
        const fresh = await this.swapChoice(pool, this.wallet);
        if (fresh.checked && !hiddenRentTooHigh(fresh.hiddenRentLamports, this.c.solPerTrade)) {
          this.lastPriceGuard = false;
          fill = await this.execute('achat', pool, side.tokenMint, await buyIxs(fresh.state), { solEn: side.solSide, essai: 2 });
        } else this.journal({ event: 'achat-refuse', pool, tag, raison: 'relance après protection de prix : comptes des frais illisibles ou loyer caché' });
      }
      if (this.c.mode === 'ombre') await this.shadowSell(pool, side);
      if (!fill) return;
      if (fill.tokenDelta <= 0n) throw new Error(`achat confirmé sans token reçu (${fill.sig})`);
      this.positions.set(pool, { pool, baseMint: side.tokenMint, solSide: side.solSide, tokens: fill.tokenDelta, solIn: -fill.solDelta, solOut: 0, openedAt: Date.now(), sig: fill.sig, ...(tag ? { tag } : {}) });
      this.stats.buys++;
      // mint, trades en cours et résultat du jour : pour l'alerte Telegram lisible (08/12)
      this.journal({ event: 'achat', pool, tag, mint: side.tokenMint, sig: fill.sig, solIn: -fill.solDelta, tokens: fill.tokenDelta.toString(), fraisLamports: fill.feeLamports, enCours: this.positions.size, max: this.c.maxOpen, jour: this.guard.realizedSol, plafond: this.c.maxDailyLossSol });
      this.save();
    } finally {
      this.pendingBuys--;
      if (this.inflight.delete(pool)) this.save();
    }
  }

  private async sell(pool: string, fraction: number, reason: string, emergency: boolean): Promise<void> {
    const p = this.positions.get(pool);
    if (!p) return; // pas de position réelle (achat refusé, raté ou ombre) : rien à vendre
    const qty = sellQty(p, fraction);
    if (qty <= 0n) return;
    const wait = this.sellRetryAt.get(pool) ?? 0;
    if (Date.now() < wait) return; // vente impossible récemment : on attend avant de repayer des frais
    const state = await this.swapState(pool, this.wallet);
    const slip = emergency ? this.c.emergencySlippagePct : this.c.sellSlippagePct;
    let fill: Fill | null = null;
    // une vente ratée (glissement, réseau) est retentée 3 fois, la dernière en glissement d'urgence
    for (let attempt = 1; attempt <= 3 && !fill; attempt++) {
      // 3e essai : « à tout prix » (prix minimum ≈ 0) — après un rug, toute limite échouerait indéfiniment
      const s = attempt === 1 ? slip : attempt === 2 ? this.c.emergencySlippagePct : 99.9;
      const st = attempt === 1 ? state : await this.swapState(pool, this.wallet);
      // SOL en cotation : on vend la base (le token) ; SOL en base : on dépense la cotation (le token) contre la base (le SOL)
      const ixs = await sellIxs(st, p.solSide ?? 'quote', qty, s);
      fill = await this.execute('vente', pool, p.baseMint, ixs, { reason, attempt, glissementMaxPct: s });
    }
    if (!fill) {
      const n = (this.sellFailures.get(pool) ?? 0) + 1;
      this.sellFailures.set(pool, n);
      this.sellRetryAt.set(pool, Date.now() + Math.min(600_000, 30_000 * 2 ** (n - 1))); // 30 s, 1 min, 2 min… 10 min max
      this.journal({ event: 'vente-impossible', pool, reason, tokens: qty.toString(), echecsDeVente: n, mint: p.baseMint, reessaiDansMs: Math.min(600_000, 30_000 * 2 ** (n - 1)) });
      return;
    }
    this.sellFailures.delete(pool);
    this.sellRetryAt.delete(pool);
    p.tokens -= -fill.tokenDelta > 0n ? -fill.tokenDelta : qty;
    p.solOut += fill.solDelta;
    this.stats.sells++;
    const full = p.tokens <= 0n || fraction >= 1;
    if (full) {
      this.positions.delete(pool);
      this.guard.realizedSol += p.solOut - p.solIn;
    }
    // journal APRÈS la mise à jour du résultat du jour (08/12) : l'alerte Telegram montre le jour à jour
    this.journal({
      event: full ? 'vente-totale' : 'vente-partielle', pool, reason, mint: p.baseMint, sig: fill.sig, solOut: fill.solDelta, tokens: (-fill.tokenDelta).toString(),
      ...(full ? { pnlSol: p.solOut - p.solIn, solIn: p.solIn, solOutTotal: p.solOut } : {}),
      dureeMs: Date.now() - p.openedAt, enCours: this.positions.size, jour: this.guard.realizedSol, plafond: this.c.maxDailyLossSol,
    });
    this.save();
    // le SDK ne ferme pas le compte du token après la vente : ~0,002 SOL de loyer resteraient bloqués à chaque trade.
    // 08/12 : s'il reste des tokens d'un pool vidé (rug), ils ne valent rien : brûlés, puis compte fermé.
    if (full) await this.closeEmptyAccounts(p.baseMint, p.tokens > 0n && (await this.poolDrained(pool, p.solSide ?? 'quote')));
  }

  /**
   * Pool vidé (rug) ? Réserve de SOL relue JUSTE AVANT de brûler (revue ChatGPT du 08/12 : un achat aurait pu le
   * réalimenter depuis la vente). Toute erreur de lecture → faux : dans le doute, on ne brûle jamais.
   */
  private async poolDrained(pool: string, solSide: 'quote' | 'base'): Promise<boolean> {
    try {
      const st = await this.sdk.swapSolanaState(new PublicKey(pool), this.wallet);
      const reserve = solSide === 'base' ? st.poolBaseAmount : st.poolQuoteAmount;
      if (reserve === undefined || reserve === null) return false;
      return worthlessLeftover(1n, BigInt(reserve.toString()));
    } catch {
      return false;
    }
  }

  /**
   * Ferme les comptes de token vides du wallet (un mint, ou tous) et récupère leur loyer. Transaction à part, envoyée
   * APRÈS la vente confirmée : un échec ici ne touche jamais une vente. En ombre : compte et journalise seulement.
   * Les erreurs sont journalisées et ne comptent pas dans les erreurs de suite (elles ne coupent pas les achats).
   */
  private async closeEmptyAccounts(mint?: string, burnLeftover = false, attempt = 0): Promise<void> {
    try {
      const accts: TokenAccountInfo[] = [];
      const filters = mint ? [{ mint: new PublicKey(mint) }] : [{ programId: TOKEN_PROGRAM_ID }, { programId: TOKEN_2022_PROGRAM_ID }];
      for (const f of filters) {
        const r = await this.conn.getParsedTokenAccountsByOwner(this.wallet, f, 'confirmed');
        for (const a of r.value) {
          const info = (a.account.data as { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string } } } }).parsed?.info;
          if (!info?.mint || info.tokenAmount?.amount === undefined) continue;
          accts.push({ address: a.pubkey.toBase58(), mint: info.mint, amount: BigInt(info.tokenAmount.amount), program: a.account.owner.toBase58(), lamports: a.account.lamports });
        }
      }
      const held = new Set([...this.positions.values()].map((p) => p.baseMint));
      const todo = accountsToClose(accts, held, NATIVE_MINT.toBase58(), burnLeftover && mint ? new Set([mint]) : new Set());
      if (!todo.length) return;
      const rentSol = todo.reduce((s, a) => s + a.lamports, 0) / 1e9;
      if (this.c.mode === 'ombre') {
        this.journal({ event: 'comptes-vides', n: todo.length, loyerSol: rentSol, brules: todo.filter((a) => a.amount > 0n).length });
        return;
      }
      if (!this.signer) return;
      for (let i = 0; i < todo.length; i += CLOSES_PER_TX) {
        const chunk = todo.slice(i, i + CLOSES_PER_TX);
        const ixs = [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 5_000 + 10_000 * chunk.length }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.c.priorityMicroLamports }),
          ...chunk.flatMap((a) => [
            ...(a.amount > 0n ? [createBurnInstruction(new PublicKey(a.address), new PublicKey(a.mint), this.wallet, a.amount, [], new PublicKey(a.program))] : []),
            createCloseAccountInstruction(new PublicKey(a.address), this.wallet, this.wallet, [], new PublicKey(a.program)),
          ]),
        ];
        const { blockhash, lastValidBlockHeight } = await this.conn.getLatestBlockhash('confirmed');
        const tx = new VersionedTransaction(new TransactionMessage({ payerKey: this.wallet, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
        tx.sign([this.signer]);
        const sig = await this.conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
        const res = await this.conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
        const loyer = chunk.reduce((s, a) => s + a.lamports, 0) / 1e9;
        this.journal(res.value.err ? { event: 'fermeture-echec', mint, sig, n: chunk.length, err: JSON.stringify(res.value.err) } : { event: 'comptes-fermes', mint, sig, n: chunk.length, loyerRecupereSol: loyer });
        // audit P1 du 08/12 : le loyer du compte du token est payé à l'achat (dans solIn) ; quand on le récupère après la
        // vente du MÊME trade, le net (loyer rendu − frais de la fermeture, lu sur la chaîne) revient dans le PnL du jour.
        // Le balayage du démarrage (sans mint) n'est pas crédité : ses loyers appartiennent à des jours déjà comptés.
        if (mint) await this.creditChainDelta(sig, mint, 'loyer-credite', { n: chunk.length });
      }
      await this.refreshBalance();
    } catch (err) {
      // 09/12 : « Blockhash not found » 70 ms après une vente → le loyer n'était récupéré qu'au démarrage suivant (14 min
      // plus tard) et sans être recompté dans la perte du jour. Une 2e tentative, 3 s plus tard, avec un blockhash neuf.
      const retry = attempt === 0 && !!mint;
      this.journal({ event: 'fermeture-echec', mint, err: String(err), ...(retry ? { nouvelEssaiDansMs: CLOSE_RETRY_MS } : {}) });
      if (retry) {
        await new Promise((r) => setTimeout(r, CLOSE_RETRY_MS));
        await this.closeEmptyAccounts(mint, burnLeftover, 1);
      }
    }
  }

  /**
   * Ombre : en ombre aucune position n'est ouverte, donc la vente ne serait jamais testée. On simule la MÊME vente que
   * le réel enverrait (mêmes instructions, même côté du pool, même glissement), mais au nom d'un vrai détenteur du token
   * (un des derniers portefeuilles vus sur le pool ; simulation sans vérification de signature : rien n'est signé ni
   * envoyé), pour 1 % de ses tokens.
   */
  private async shadowSell(pool: string, side: { solSide: 'quote' | 'base'; tokenMint: string }): Promise<void> {
    try {
      const mint = new PublicKey(side.tokenMint);
      const holders: Array<{ owner: PublicKey; amount: bigint }> = [];
      // détenteur : un des derniers portefeuilles vus sur ce pool qui détient encore le token dans son compte associé
      // (ATA, là où le SDK l'attend, comme pour le réel). Un seul appel RPC : ATA Token et Token-2022 de chaque candidat.
      // 04/12 : le compte du détenteur doit aussi avoir de quoi payer le loyer du compte SOL temporaire et le pourboire
      // (sinon la simulation échoue sur « insufficient lamports » alors que la vente du bot passerait) : son solde SOL
      // est lu dans le MÊME appel RPC.
      const owners = (this.recentUsers.get(pool) ?? []).map((u) => new PublicKey(u)).filter((o) => PublicKey.isOnCurve(o.toBytes()));
      const atas = owners.flatMap((o) => [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map((prog) => getAssociatedTokenAddressSync(mint, o, false, prog)));
      const all = atas.length ? (await this.conn.getMultipleParsedAccounts([...atas, ...owners], { commitment: 'confirmed' })).value : [];
      const accs = all.slice(0, atas.length);
      const ownerLamports = all.slice(atas.length).map((a) => a?.lamports ?? 0);
      for (let i = 0; i < accs.length; i++) {
        const owner = owners[Math.floor(i / 2)]!;
        const bal = BigInt((accs[i]?.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } } | undefined)?.parsed?.info?.tokenAmount?.amount ?? '0');
        if (bal > 0n && (ownerLamports[Math.floor(i / 2)] ?? 0) >= SHADOW_HOLDER_MIN_LAMPORTS && !holders.some((h) => h.owner.equals(owner))) holders.push({ owner, amount: bal });
      }
      if (!holders.length) {
        this.journal({ event: 'simulation-vente', pool, ok: null, raison: 'aucun détenteur récent trouvé' });
        return;
      }
      // 05/12 : les échecs restants venaient TOUS du détenteur emprunté, jamais des instructions de vente (pools « SOL en
      // base ») : son SOL ne suffit pas à créer un compte (« insufficient lamports »), il a vendu entre la lecture et la
      // simulation (« insufficient funds »), ou son compte de token n'existe pas (AccountNotInitialized). En réel, c'est le
      // wallet du bot (assez de SOL, tokens qu'il vient d'acheter) qui vend : ces cas ne le concernent pas. On réessaie donc
      // avec un AUTRE détenteur (3 au plus) ; tout autre échec est gardé tel quel. Nombre d'essais et 1re erreur journalisés.
      let first: Record<string, unknown> | undefined;
      let last: Record<string, unknown> | undefined;
      let tries = 0;
      for (const h of holders.slice(0, SHADOW_SELL_MAX_TRIES)) {
        tries++;
        const qty = h.amount / 100n > 0n ? h.amount / 100n : 1n;
        let ixs: TransactionInstruction[];
        try {
          const st = await this.swapState(pool, h.owner);
          ixs = await sellIxs(st, side.solSide, qty, this.c.sellSlippagePct);
        } catch (err) {
          // 05/12 07h24 : 1 % d'un détenteur presque vide = poussière, que les frais du pool dépassent (« The quote budget
          // does not cover the fees », pool SOL en base). Le bot, lui, vend toute sa position : on passe au détenteur suivant.
          if (!DUST_ERR.test(String(err))) throw err;
          last = { event: 'simulation-vente', pool, ok: false, err: String(err), porteur: h.owner.toBase58() };
          first ??= last;
          continue;
        }
        this.silentSim = true;
        this.lastSim = undefined;
        this.lastSimLogs = [];
        try {
          await this.execute('vente', pool, side.tokenMint, ixs, { solEn: side.solSide, porteur: h.owner.toBase58() });
        } finally {
          this.silentSim = false;
        }
        last = this.lastSim as Record<string, unknown> | undefined; // rempli par execute() (TS ne le voit pas)
        first ??= last;
        if (!last || last.ok === true || !holderArtifact(this.lastSimLogs)) break;
      }
      if (last) this.journal({ ...last, essais: tries, ...(tries > 1 && first ? { premiereErreur: first.err } : {}) });
    } catch (err) {
      this.journal({ event: 'simulation-vente', pool, ok: false, err: String(err) });
    }
  }

  /** Construit, puis simule (ombre) ou signe / envoie / confirme (réel) ; renvoie les quantités RÉELLES. */
  private async execute(kind: string, pool: string, baseMint: string, ixs: TransactionInstruction[], extra: Record<string, unknown> = {}): Promise<Fill | null> {
    const pre: TransactionInstruction[] = [ComputeBudgetProgram.setComputeUnitLimit({ units: this.c.computeUnitLimit }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.c.priorityMicroLamports })];
    const tip = this.jito?.ready ? this.jito.tipLamports(kind === 'achat' ? this.c.jitoTipMaxBuyLamports : this.c.jitoTipMaxSellLamports) : 0;
    const post = tip > 0 && this.jito ? [SystemProgram.transfer({ fromPubkey: this.wallet, toPubkey: this.jito.tipAccount(), lamports: tip })] : [];
    const { blockhash, lastValidBlockHeight } = await this.conn.getLatestBlockhash('confirmed');
    const msg = new TransactionMessage({ payerKey: this.wallet, recentBlockhash: blockhash, instructions: [...pre, ...ixs, ...post] }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    const t0 = Date.now();
    // audit P0 du 08/12 : STOP, fin de séance et batterie revérifiés juste avant de signer (jamais pour une vente)
    if (kind === 'achat') {
      const late = lastChanceBuy({ closing: this.closing, stopFile: stopBlocksBuys(this.c.mode, this.stopFile() !== null), power: this.power });
      if (late) {
        this.journal({ event: 'achat-annule', pool, raison: `${late} (contrôle juste avant la signature)`, ...extra });
        return null;
      }
    }

    if (this.c.mode === 'ombre') {
      // 10/12 soir : à l'achat, on lit aussi notre compte de token APRÈS la simulation (les deux programmes Token) pour
      // connaître les tokens qu'on aurait reçus → prix de l'ombre, à comparer au prix d'entrée du fictif (fidélité).
      const tokenAtas = kind === 'achat' ? [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map((prog) => getAssociatedTokenAddressSync(new PublicKey(baseMint), this.wallet, false, prog)) : [];
      const sim = await this.conn.simulateTransaction(tx, {
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: 'confirmed',
        ...(tokenAtas.length ? { accounts: { encoding: 'base64' as const, addresses: tokenAtas.map((x) => x.toBase58()) } } : {}),
      });
      this.stats.simulated++;
      const tokensSimules = kind === 'achat' && sim.value.err === null ? simulatedTokenAmount(sim.value.accounts) : undefined;
      const entry = { event: `simulation-${kind}`, pool, ...extra, ok: sim.value.err === null, err: sim.value.err, unites: sim.value.unitsConsumed, pourboireLamports: tip, taille: tx.serialize().length, logs: sim.value.err ? sim.value.logs?.slice(-6) : undefined, ...(tokensSimules !== undefined ? { tokensSimules: tokensSimules.toString(), lamportsMise: Math.floor(this.c.solPerTrade * 1e9), msSimulation: Date.now() - t0 } : {}) };
      if (kind === 'achat' && extra.solEn === 'quote' && tokensSimules !== undefined && tokensSimules > 0n && !this.shadowPos.has(pool)) {
        this.shadowPos.set(pool, { mint: baseMint, tokens: tokensSimules, soldTokens: 0n, costLamports: Math.floor(this.c.solPerTrade * 1e9) + this.txFeeLamports('achat'), outLamports: 0, openedAt: Date.now() });
      }
      const guardRetry = kind === 'achat' && extra.relancable === true && sim.value.err !== null && isPriceGuardError(sim.value.err);
      if (kind === 'achat' && sim.value.err !== null && isPriceGuardError(sim.value.err)) this.lastPriceGuard = true;
      if (guardRetry) {
        this.journal({ ...entry, event: 'ombre-achat-relance' }); // 1er refus de prix : relancé, hors compteur simulation-*
        return null;
      }
      if (this.silentSim) {
        // vente ombre : journalisée par shadowSell après ses essais
        this.lastSim = entry;
        this.lastSimLogs = sim.value.logs ?? [];
      } else this.journal(entry);
      return null; // en ombre, aucune position réelle n'est ouverte
    }
    if (!this.signer) throw new Error('mode réel sans clé de signature');
    tx.sign([this.signer]);
    const raw = tx.serialize();
    const b64 = Buffer.from(raw).toString('base64');
    // 03/12 : signature calculée localement (1re signature de la transaction). Avant, un refus du RPC alors que Jito
    // (ou le RPC lui-même, après un délai dépassé) avait transmis la transaction faisait conclure « envoi refusé » :
    // un achat réel pouvait passer sans être suivi. Désormais c'est la chaîne qui tranche (confirmée / échouée / expirée).
    const sig = base58(tx.signatures[0]!);
    if (kind === 'achat') {
      this.inflight.set(pool, { pool, sig, mint: baseMint, solSide: extra.solEn === 'base' ? 'base' : 'quote', at: Date.now() });
      this.save();
    }
    let sendErrors = 0;
    let rpcError: string | null = null;
    let jitoError: string | null = null;
    // 08/12 : aucune transaction réelle n'atterrissait (RPC avec skipPreflight + maxRetries 0, Jito à 100 % d'erreurs
    // jamais journalisées). Désormais : le 1er envoi est VÉRIFIÉ par le RPC (preflight : un refus donne enfin sa raison),
    // le RPC ré-émet lui-même (maxRetries par défaut), Jito est limité à 1 envoi / s, et chaque canal journalise son erreur.
    const send = async (first: boolean): Promise<void> => {
      const jitoErr0 = this.jito?.errors ?? 0;
      const [s, j] = await Promise.allSettled([
        this.conn.sendRawTransaction(raw, first ? { skipPreflight: false, preflightCommitment: 'confirmed' } : { skipPreflight: true }),
        this.jito?.ready ? this.jito.send(b64) : Promise.resolve(null),
      ]);
      let rpcOk = s.status === 'fulfilled';
      if (!rpcOk) rpcError = sendErrorText(s.status === 'rejected' ? s.reason : null);
      // 08/12 (test réel) : le preflight peut tomber sur un nœud du RPC en retard (« BlockhashNotFound ») alors que la
      // transaction est bonne : renvoi immédiat sans preflight, au lieu d'attendre la ré-émission 2 s plus tard.
      if (first && !rpcOk && /blockhash ?not ?found/i.test(rpcError ?? '')) {
        try {
          await this.conn.sendRawTransaction(raw, { skipPreflight: true });
          rpcOk = true;
          rpcError = `preflight en retard (BlockhashNotFound), renvoyée sans preflight`;
        } catch (err) {
          rpcError = sendErrorText(err);
        }
      }
      const jitoOk = j.status === 'fulfilled' && j.value !== null;
      const jitoFailed = !!this.jito && this.jito.errors > jitoErr0;
      if (jitoFailed) jitoError = this.jito?.lastError ?? 'erreur inconnue';
      if (!rpcOk && !jitoOk) sendErrors++;
      if (first)
        this.journal({
          event: `envoi-${kind}`,
          pool,
          sig,
          rpc: rpcOk ? (rpcError ?? 'ok') : rpcError,
          jito: !this.jito?.ready ? 'non' : jitoOk ? 'ok' : jitoFailed ? jitoError : 'sauté (limite 1 / s)',
          ...extra,
        });
    };
    await send(true);
    let lastSend = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 400));
      const st = (await this.conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) {
        // 08/12 : un refus de la protection de prix (le prix a bougé au-delà du glissement accepté) est un événement de
        // marché voulu, pas une panne : il ne compte pas dans les erreurs de suite (qui coupent les achats 30 min).
        const priceGuard = isPriceGuardError(st.err);
        if (priceGuard && kind === 'achat') this.lastPriceGuard = true;
        this.fail(kind, pool, `${priceGuard ? 'protection de prix' : 'échec sur chaîne'} : ${JSON.stringify(st.err)}`, { ...extra, sig }, !priceGuard);
        await this.debitFailedFee(sig, baseMint, kind, pool);
        await this.refreshBalance();
        return null;
      }
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) break;
      if ((await this.conn.getBlockHeight('confirmed')) > lastValidBlockHeight || Date.now() - t0 > 60_000) {
        this.fail(kind, pool, sendErrors ? 'envoi refusé (RPC et Jito) puis expirée' : 'non confirmée avant expiration', { ...extra, sig, envoisRefuses: sendErrors, derniereErreurRpc: rpcError, derniereErreurJito: jitoError });
        return null;
      }
      if (Date.now() - lastSend > 2000) {
        lastSend = Date.now();
        await send(false); // ré-émission tant que non confirmée (même signature : jamais d'achat en double)
      }
    }
    const fill = await this.readFill(sig, baseMint);
    this.guard.consecutiveErrors = 0;
    await this.refreshBalance();
    this.journal({ event: `confirmee-${kind}`, pool, sig, ms: Date.now() - t0, pourboireLamports: tip, ...extra });
    return fill;
  }

  /** Variation SOL du wallet lue sur la chaîne pour une transaction, ajoutée au PnL du jour (frais d'échec, loyer rendu). */
  private async creditChainDelta(sig: string, mint: string, event: string, extra: Record<string, unknown> = {}): Promise<void> {
    try {
      const f = await this.readFill(sig, mint);
      this.guard.realizedSol += f.solDelta;
      this.journal({ event, sig, sol: f.solDelta, fraisLamports: f.feeLamports, ...extra });
      this.save();
    } catch (err) {
      this.journal({ event: `${event}-illisible`, sig, err: String(err) });
    }
  }

  /** Audit P1 du 08/12 : une transaction échouée sur chaîne coûte ses frais (signature, priorité) : comptés dans la perte. */
  private async debitFailedFee(sig: string, mint: string, kind: string, pool: string): Promise<void> {
    await this.creditChainDelta(sig, mint, 'frais-echec', { kind, pool });
  }

  /** Audit P0 du 08/12 : achat resté en vol à l'arrêt précédent, issue lue sur la chaîne (voir guard.inflightOutcome). */
  private async recoverInflight(b: InflightBuy): Promise<void> {
    try {
      for (;;) {
        const v = (await this.conn.getSignatureStatuses([b.sig], { searchTransactionHistory: true })).value[0];
        const out = inflightOutcome(v ? { found: true, err: !!v.err } : null, Date.now() - b.at);
        if (out === 'attendre') {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        if (out === 'abandonner') return this.journal({ event: 'achat-en-vol-abandonne', pool: b.pool, sig: b.sig });
        if (out === 'frais-seuls') return this.debitFailedFee(b.sig, b.mint, 'achat', b.pool);
        const f = await this.readFill(b.sig, b.mint);
        if (f.tokenDelta <= 0n) return this.journal({ event: 'achat-en-vol-sans-token', pool: b.pool, sig: b.sig });
        this.positions.set(b.pool, { pool: b.pool, baseMint: b.mint, solSide: b.solSide, tokens: f.tokenDelta, solIn: -f.solDelta, solOut: 0, openedAt: b.at, sig: b.sig });
        return this.journal({ event: 'achat-retrouve', pool: b.pool, sig: b.sig, solIn: -f.solDelta, tokens: f.tokenDelta.toString() });
      }
    } catch (err) {
      this.journal({ event: 'achat-en-vol-illisible', pool: b.pool, sig: b.sig, err: String(err) });
    }
  }

  /** Achats coupés pour erreurs : reprise après la pause sans erreur (guard.coolDown), journalisée. */
  private resumeAfterErrors(): void {
    const before = this.guard.consecutiveErrors;
    this.guard = coolDown(this.guard, Date.now(), this.c.maxConsecutiveErrors, this.c.errorCooldownMs);
    if (this.guard.consecutiveErrors !== before) {
      this.journal({ event: 'achats-repris', raison: `${before} erreurs de suite, aucune depuis ${Math.round(this.c.errorCooldownMs / 60_000)} min`, derniereErreur: this.guard.lastErrorAt ? new Date(this.guard.lastErrorAt).toISOString() : null });
      this.save();
    }
  }

  private fail(kind: string, pool: string, why: string, extra: Record<string, unknown>, countsAsError = true): void {
    this.stats.failed++;
    if (!countsAsError) {
      this.journal({ event: `echec-${kind}`, pool, raison: why, erreursDeSuite: this.guard.consecutiveErrors, compteCommeErreur: false, ...extra });
      this.save();
      return;
    }
    this.guard.consecutiveErrors++;
    this.guard.lastErrorAt = Date.now();
    this.journal({ event: `echec-${kind}`, pool, raison: why, erreursDeSuite: this.guard.consecutiveErrors, ...extra });
    if (this.guard.consecutiveErrors === this.c.maxConsecutiveErrors)
      this.journal({ event: 'achats-coupes', raison: `${this.guard.consecutiveErrors} erreurs d'exécution de suite (LIVE_MAX_CONSECUTIVE_ERRORS)` });
    this.save();
  }

  /** Quantités réelles d'une transaction confirmée : variation du solde SOL du wallet et de ses tokens du pool. */
  private async readFill(sig: string, baseMint: string): Promise<Fill> {
    for (let i = 0; i < 10; i++) {
      const t = await this.conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      if (t?.meta) {
        const me = this.wallet.toBase58();
        const keys = t.transaction.message.getAccountKeys({ accountKeysFromLookups: t.meta.loadedAddresses }).staticAccountKeys.map((k) => k.toBase58());
        const idx = keys.indexOf(me);
        const solDelta = idx >= 0 ? ((t.meta.postBalances[idx] ?? 0) - (t.meta.preBalances[idx] ?? 0)) / 1e9 : 0;
        const mine = (arr: typeof t.meta.postTokenBalances) => (arr ?? []).filter((b) => b.owner === me && b.mint === baseMint);
        const sum = (arr: typeof t.meta.postTokenBalances) => mine(arr).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
        return { sig, solDelta, tokenDelta: sum(t.meta.postTokenBalances) - sum(t.meta.preTokenBalances), feeLamports: t.meta.fee };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`transaction confirmée mais illisible (${sig})`);
  }

  /** Fin de séance / arrêt : plus aucun achat, toutes les positions réelles vendues (glissement d'urgence), au plus `ms`. */
  async closeAll(reason: string, ms = 45_000, resume?: Record<string, unknown>, keep?: (pool: string) => boolean): Promise<void> {
    this.closing = true; // plus aucun achat ne peut être signé (buy et execute le revérifient)
    const deadline = Date.now() + ms;
    const settle = () => Promise.race([Promise.allSettled([...this.chains.values()]), new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now())))]);
    const sold = new Set<string>();
    // 11/12 (§40) : une position que le compte fictif suivi garde pour la séance suivante n'est pas vendue (marquée « carried »)
    const sellOpen = () => {
      for (const [pool, p] of this.positions)
        if (sold.has(pool)) continue;
        else if (keep?.(pool) && !this.closingEmergency()) p.carried = true;
        else (sold.add(pool), this.enqueue(pool, () => this.sell(pool, 1, reason, true)));
    };
    // audit P0 du 08/12 : 1) positions connues vendues tout de suite ; 2) on attend l'issue des achats déjà envoyés ;
    // 3) les positions qu'ils ont ouvertes (confirmées entre-temps) sont vendues à leur tour, dans le même délai.
    sellOpen();
    await settle();
    sellOpen();
    await settle();
    // ombre : positions simulées encore ouvertes vendues au prix du moment, comme le fictif en fin de séance
    for (const [pool, p] of [...this.shadowPos]) {
      if (keep?.(pool)) p.carried = true;
      else await this.shadowClose(pool, 1, reason).catch(() => undefined);
    }
    if (this.timer) clearInterval(this.timer);
    this.save();
    this.journal({ event: 'arret', raison: reason, positionsRestantes: this.positions.size, stats: this.stats, perteDuJour: this.guard.realizedSol, ...(this.c.mode === 'ombre' ? { ombreJour: +this.shadowDay.pnlSol.toFixed(6), ombreTrades: this.shadowDay.trades } : {}), ...(resume ? { resume } : {}) });
  }

  /** Arrêt d'urgence « VENDRE » ou batterie critique : tout est vendu, rien n'est gardé pour la séance suivante. */
  private closingEmergency(): boolean {
    return this.power === 'critique' || !!this.stopFile()?.toUpperCase().startsWith('VENDRE');
  }

  summary(): Record<string, unknown> {
    return { mode: this.c.mode, ...this.stats, positionsOuvertes: this.positions.size, pnlReelDuJourSol: +this.guard.realizedSol.toFixed(6), soldeSol: +this.walletSol.toFixed(6), jito: this.jito ? { envoyees: this.jito.sent, erreurs: this.jito.errors, sautees: this.jito.throttled, derniereErreur: this.jito.lastError } : 'non' };
  }
}

/**
 * Montant de token (u64, octets 64-71 du compte SPL, même place pour Token et Token-2022) du premier compte renvoyé par
 * la simulation ; undefined si aucun n'existe ou s'il est illisible. Pure (testée).
 */
export function simulatedTokenAmount(accounts: ReadonlyArray<{ data: unknown } | null> | null | undefined): bigint | undefined {
  for (const a of accounts ?? []) {
    const d = a?.data;
    const b64 = Array.isArray(d) && typeof d[0] === 'string' ? d[0] : undefined;
    if (!b64) continue;
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 72) continue;
    return buf.readBigUInt64LE(64);
  }
  return undefined;
}

interface ShadowPosition {
  mint: string;
  tokens: bigint;
  soldTokens: bigint;
  /** Mise + frais fixes de l'achat (lamports). */
  costLamports: number;
  /** SOL rendu par les ventes, frais fixes déduits (lamports). */
  outLamports: number;
  openedAt: number;
  /** 11/12 (§40) : gardée en fin de séance pour la suivante. */
  carried?: boolean;
}

/** SOL (lamports) qu'une vente de `qty` tokens rendrait au prix du pool lu dans `st` (formule du SDK, sans glissement). */
export function shadowSellLamports(st: Awaited<ReturnType<OnlinePumpAmmSdk['swapSolanaState']>>, qty: bigint): number {
  const { pool } = st;
  const r = sellBaseQuote({
    base: new BN(qty.toString()),
    slippage: 0,
    quoteTransferFee: st.quoteTransferFee,
    baseReserve: st.poolBaseAmount,
    quoteReserve: st.poolQuoteAmount,
    virtualQuoteReserves: pool.virtualQuoteReserves,
    feeBucketsTotal: pool.protocolFees.add(pool.creatorFees),
    baseMintAccount: st.baseMintAccount,
    baseMint: st.baseMint,
    coinCreator: pool.coinCreator,
    creator: pool.creator,
    feeConfig: st.feeConfig,
    globalConfig: st.globalConfig,
    quoteMint: pool.quoteMint,
    isMayhemMode: pool.isMayhemMode,
    creatorFeeBps: pool.creatorFeeBps,
  });
  return Number(r.uiQuote.toString());
}

/** Bilan de l'ombre du jour relu dans le journal (les séances redémarrent chaque heure). Pure sauf la lecture (testée). */
export function shadowDayFromJournal(file: string): { pnlSol: number; trades: number; gagnes: number } {
  const r = { pnlSol: 0, trades: 0, gagnes: 0 };
  if (!existsSync(file)) return r;
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    if (!l.includes('"ombre-vente"')) continue;
    try {
      const j = JSON.parse(l) as { event?: string; pnlSol?: number };
      if (j.event !== 'ombre-vente' || typeof j.pnlSol !== 'number') continue;
      r.pnlSol += j.pnlSol;
      r.trades++;
      if (j.pnlSol > 0) r.gagnes++;
    } catch {
      /* ligne coupée */
    }
  }
  return r;
}
