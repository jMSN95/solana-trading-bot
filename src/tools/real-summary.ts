/**
 * Bilan de l'exécution RÉELLE pour Obsidian (08/12 au soir, demande de l'utilisateur : « je ne vois que du fictif »).
 * Lit les lignes du journal du LiveTrader (logs/live/journal-JOUR.jsonl) et en tire les trades réels (achat → vente
 * totale), le résultat net (ventes, loyers rendus, frais d'échec) et la santé de la mécanique. Fonctions PURES (testées).
 */

export type Row = Record<string, unknown>;

export interface RealTrade {
  pool: string;
  openedAt: string;
  closedAt?: string;
  /** SOL payés à l'achat (frais et loyer du compte compris). */
  solIn: number;
  /** Résultat de la vente (reçu − payé) ; absent tant que la position est ouverte. */
  pnlSol?: number;
  reason?: string;
  sig?: string;
  /** Perte de plus de la moitié de la mise : pool vidé (rug). */
  rug: boolean;
}

export interface RealSummary {
  trades: RealTrade[];
  closed: number;
  wins: number;
  losses: number;
  rugs: number;
  /** Somme des résultats des ventes (sans les loyers rendus ni les frais d'échec). */
  tradesPnl: number;
  /** Loyers rendus à la fermeture des comptes, après une vente (événement « loyer-credite »). */
  rentBack: number;
  /** Frais des transactions échouées sur la chaîne (événement « frais-echec », négatif). */
  failedFees: number;
  /** tradesPnl + rentBack + failedFees. */
  net: number;
  /** Mécanique. */
  buyFailures: number;
  buyCancelled: number;
  sellImpossible: number;
  /** Ventes encore ratées à la fin du journal (aucune vente totale du pool après l'échec). */
  sellFailures: number;
  /** Ventes ratées puis passées à un essai suivant (sans conséquence, hors frais d'échec). */
  sellRetried: number;
  /** Comptes de token toujours pas fermés à la fin du journal (aucune fermeture réussie après l'échec). */
  closeFailures: number;
  /** Fermetures ratées puis réussies plus tard (2e essai ou balayage du démarrage). */
  closeRetried: number;
  stopsForErrors: number;
  inflightProblems: number;
  /** Dernier solde lu par le bot (événement « demarrage ») et le premier de la période. */
  walletFirst?: number;
  walletLast?: number;
  /** Résultat net (ventes, loyers, frais) arrêté au moment du dernier solde lu, et positions ouvertes à ce moment-là :
   * le critère « journal = wallet » ne se compare qu'avec ces deux-là (sinon un trade fini après l'heure pleine fausse tout). */
  netAtWalletLast?: number;
  openAtWalletLast?: number;
  /** Résultat net déjà compté au premier solde lu (soustrait pour comparer la même période). */
  netAtWalletFirst?: number;
  /** Refus d'achat par motif simplifié (plafond, STOP, solde, erreurs…). */
  refusals: Record<string, number>;
}

const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0);

/** Motif d'un refus d'achat, en quelques mots. */
export function refusalKind(raison: unknown): string {
  const r = String(raison ?? '');
  if (/perte possible|perte du jour/.test(r)) return 'plafond de perte du jour';
  if (/STOP|arrêt d'urgence/.test(r)) return 'STOP manuel';
  if (/solde libre/.test(r)) return 'solde insuffisant';
  if (/erreurs? d'exécution/.test(r)) return "pause après erreurs";
  if (/maximum/.test(r)) return 'positions au maximum';
  if (/batterie/.test(r)) return 'Mac sur batterie';
  if (/fin de séance/.test(r)) return "fin d'heure";
  return 'autre';
}

/** Bilan des lignes de journal (dans l'ordre), mode réel seulement. */
export function summarize(rows: Row[]): RealSummary {
  const open = new Map<string, RealTrade>();
  const trades: RealTrade[] = [];
  const s: RealSummary = {
    trades, closed: 0, wins: 0, losses: 0, rugs: 0, tradesPnl: 0, rentBack: 0, failedFees: 0, net: 0,
    buyFailures: 0, buyCancelled: 0, sellImpossible: 0, sellFailures: 0, sellRetried: 0, closeFailures: 0, closeRetried: 0, stopsForErrors: 0, inflightProblems: 0, refusals: {},
  };
  // 09/12 : le compteur prenait chaque essai raté pour un échec définitif (3 ventes « ratées » toutes passées au 2e
  // essai en < 1 s, 5 comptes « non fermés » tous fermés ensuite). On ne garde en échec que ce qui n'a jamais abouti.
  const sellPending = new Set<string>();
  const closePending = new Set<string>();
  for (const r of rows) {
    if (r.mode !== 'reel') continue;
    const e = String(r.event ?? '');
    const pool = String(r.pool ?? '');
    switch (e) {
      case 'demarrage':
        if (typeof r.soldeSol === 'number') {
          if (s.walletFirst === undefined) {
            s.walletFirst = r.soldeSol;
            s.netAtWalletFirst = s.tradesPnl + s.rentBack + s.failedFees;
          }
          s.walletLast = r.soldeSol;
          s.netAtWalletLast = s.tradesPnl + s.rentBack + s.failedFees;
          s.openAtWalletLast = open.size;
        }
        break;
      // une seule position par pool à la fois (LiveTrader.positions est indexé par pool) : pas d'écrasement possible
      case 'achat': {
        const t: RealTrade = { pool, openedAt: String(r.at ?? ''), solIn: num(r.solIn), sig: typeof r.sig === 'string' ? r.sig : undefined, rug: false };
        open.set(pool, t);
        trades.push(t);
        break;
      }
      case 'achat-retrouve': {
        const t: RealTrade = { pool, openedAt: String(r.at ?? ''), solIn: num(r.solIn), sig: typeof r.sig === 'string' ? r.sig : undefined, rug: false };
        open.set(pool, t);
        trades.push(t);
        break;
      }
      case 'vente-totale': {
        if (sellPending.delete(pool)) s.sellRetried++;
        const t = open.get(pool);
        if (!t) break;
        open.delete(pool);
        t.closedAt = String(r.at ?? '');
        t.pnlSol = num(r.pnlSol);
        t.reason = typeof r.reason === 'string' ? r.reason : undefined;
        t.rug = t.solIn > 0 && t.pnlSol < -0.5 * t.solIn;
        s.closed++;
        s.tradesPnl += t.pnlSol;
        if (t.rug) s.rugs++;
        else if (t.pnlSol > 0) s.wins++;
        else s.losses++;
        break;
      }
      case 'loyer-credite':
        s.rentBack += num(r.sol);
        break;
      case 'frais-echec':
        s.failedFees += num(r.sol);
        break;
      case 'echec-achat':
        s.buyFailures++;
        break;
      case 'achat-annule':
        s.buyCancelled++;
        break;
      case 'vente-impossible':
        s.sellImpossible++;
        break;
      case 'echec-vente':
        sellPending.add(pool);
        break;
      case 'fermeture-echec':
        closePending.add(String(r.mint ?? r.sig ?? r.at ?? ''));
        break;
      case 'comptes-fermes': {
        // avec mint : fermeture de ce token ; sans mint : balayage de tous les comptes vides (démarrage) ou ancien
        // journal (avant le 09/12 soir, la fermeture d'un token ne notait pas son mint) → tout ce qui attendait est fermé
        const m = typeof r.mint === 'string' ? r.mint : undefined;
        if (m) {
          if (closePending.delete(m)) s.closeRetried++;
        } else {
          s.closeRetried += closePending.size;
          closePending.clear();
        }
        break;
      }
      case 'achats-coupes':
        s.stopsForErrors++;
        break;
      case 'achat-en-vol-abandonne':
      case 'achat-en-vol-illisible':
      case 'achat-en-vol-sans-token':
        s.inflightProblems++;
        break;
      case 'achat-refuse': {
        const k = refusalKind(r.raison);
        s.refusals[k] = (s.refusals[k] ?? 0) + 1;
        break;
      }
    }
  }
  s.sellFailures = sellPending.size;
  s.closeFailures = closePending.size;
  s.net = s.tradesPnl + s.rentBack + s.failedFees;
  return s;
}

/** Critère 3 du § 28 : le résultat du journal colle-t-il au solde du wallet (±tol) ? null = pas encore vérifiable. */
export function walletMatches(s: RealSummary, tol = 0.005): { ok: boolean | null; journal?: number; wallet?: number } {
  if (s.walletFirst === undefined || s.walletLast === undefined || s.netAtWalletLast === undefined) return { ok: null };
  const wallet = s.walletLast - s.walletFirst;
  const journal = s.netAtWalletLast - (s.netAtWalletFirst ?? 0);
  if ((s.openAtWalletLast ?? 0) > 0) return { ok: null, journal, wallet };
  return { ok: Math.abs(wallet - journal) <= tol, journal, wallet };
}

/** Heure de Paris « JJ/MM HHhMM » d'une date ISO. */
export function parisTime(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  return `${g('day')}/${g('month')} ${g('hour')}h${g('minute')}`;
}

/** Durée « 2 min 30 » entre deux dates ISO. */
export function duration(a: string | undefined, b: string | undefined): string {
  const ms = Date.parse(b ?? '') - Date.parse(a ?? '');
  if (!Number.isFinite(ms)) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')}`;
}

/** Résultat cumulé vente après vente, dans l'ordre des ventes (pour la courbe du réel). */
export function cumulative(trades: RealTrade[]): number[] {
  let c = 0;
  return trades
    .filter((t) => t.pnlSol !== undefined)
    .sort((x, y) => String(x.closedAt).localeCompare(String(y.closedAt)))
    .map((t) => (c += t.pnlSol!));
}
