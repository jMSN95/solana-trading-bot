/**
 * Pilote du flux de secours (Helius, facturé au volume : 20 crédits par Mo reçu).
 *
 * Avant le 25/11 : secours branché seulement si TOUS les flux gratuits se taisaient ≥ 5 s. Constat du 25/11 :
 * les flux gratuits ne se taisent presque jamais, ils RALENTISSENT (PumpSwap : retard médian 11 à 17 s, 70 % des
 * trades live touchés par un trou > 5 s) → le secours n'a presque jamais servi.
 *
 * Désormais : branché si silence ≥ 5 s OU retard médian (heure de réception − heure du bloc, 10 dernières s)
 * > 3 s pendant 5 s ; débranché après 2 min de flux principaux sains (silence ≤ 2 s et retard ≤ 3 s).
 * Plafond de crédits PAR JOUR, partagé par tous les processus via logs/helius-usage-AAAAMMJJ.jsonl :
 * au-delà, le secours n'est plus branché (le plan gratuit Helius ne couvre pas une journée de PumpSwap).
 *
 * 27/11 (offre Developer, 10 M crédits/mois) :
 *  - le fichier du jour est RELU toutes les 15 s : avant, chaque processus ne relisait la consommation des autres
 *    qu'une fois par jour, et deux bots pouvaient chacun dépenser le plafond entier ;
 *  - plafond MENSUEL en plus (HELIUS_MONTHLY_CREDITS, cycle de facturation à partir de HELIUS_CYCLE_DAY), avec arrêt
 *    à HELIUS_MONTHLY_STOP_PCT % (95 %) pour ne jamais payer de dépassement par accident ;
 *  - alertes à 70, 80 et 90 % du budget du jour et du mois (une fois chacune) ;
 *  - secours branché TOUT DE SUITE si tous les flux principaux sont déconnectés, ou s'ils décrochent ≥ 3 fois en
 *    60 s (flux instables), sans attendre 5 s de silence.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';

export const CREDITS_PER_MB = 20;

export interface GovernorOptions {
  label: string;
  silenceMs?: number;
  lagMs?: number;
  lagForMs?: number;
  holdMs?: number;
  /** Crédits Helius autorisés par jour (tous processus confondus). 0 = illimité. */
  dailyCredits?: number;
  /** Part du plafond du jour réservée à CE flux (label) ; 0 = pas de sous-plafond. */
  labelDailyCredits?: number;
  /** Crédits du mois (cycle de facturation) ; 0 = pas de contrôle mensuel. */
  monthlyCredits?: number;
  /** Jour du mois où commence le cycle de facturation Helius (1 à 28). */
  cycleDay?: number;
  /** Arrêt à ce pourcentage du budget mensuel (marge avant tout dépassement facturé). */
  monthlyStopPct?: number;
  /**
   * Répartition adaptative : le stock du mois doit durer au moins ce nombre de jours. Allocation du jour =
   * (stock jusqu'à l'arrêt − déjà consommé les jours précédents du cycle) / jours restants. 0 = désactivé.
   */
  minDays?: number;
  usageDir?: string;
  now?: () => number;
}

const day = (t: number): string => {
  const d = new Date(t);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};

export class BackupGovernor {
  active = false;
  activations = 0;
  activeMs = 0;
  /** Raison de la dernière activation (silence / retard) et blocage par le plafond. */
  lastReason = '';
  budgetBlocked = false;
  private since = 0;
  private healthySince = 0;
  private lastPrimary: number;
  private lagSince = 0;
  private readonly lags: Array<{ t: number; lag: number }> = [];
  private bytesUnsaved = 0;
  /** Crédits RPC (1 par requête Helius) pas encore enregistrés. */
  private rpcUnsaved = 0;
  private usedToday = 0;
  private usedTodayLabel = 0;
  private usageDay = '';
  private lastRead = 0;
  private usedPriorDays = 0;
  private priorKey = '';
  private readonly alerted = new Set<string>();
  private readonly drops: number[] = [];
  private primariesDown = false;
  /** Secondes où le secours est resté branché faute de flux principal sain, par cause (pour comprendre un maintien long). */
  readonly heldBy = { retard: 0, silence: 0, instable: 0, coupe: 0 };
  private readonly o: Required<Omit<GovernorOptions, 'now'>> & { now: () => number };

  constructor(o: GovernorOptions) {
    this.o = { silenceMs: 5000, lagMs: 3000, lagForMs: 5000, holdMs: 120_000, dailyCredits: 0, labelDailyCredits: 0, monthlyCredits: 0, cycleDay: 1, monthlyStopPct: 95, minDays: 0, usageDir: 'logs', now: Date.now, ...o };
    this.lastPrimary = this.o.now();
  }

  private get usageFile(): string {
    return `${this.o.usageDir}/helius-usage-${day(this.o.now())}.jsonl`;
  }

  private unsaved(): number {
    return (this.bytesUnsaved / 1e6) * CREDITS_PER_MB + this.rpcUnsaved;
  }

  /** Crédits déjà consommés aujourd'hui (tous processus), relus sur disque toutes les 15 s. */
  creditsToday(): number {
    const f = this.usageFile;
    const t = this.o.now();
    if (this.usageDay !== f || t - this.lastRead >= 15_000) {
      this.usageDay = f;
      this.lastRead = t;
      this.usedToday = sumFile(f);
      this.usedTodayLabel = sumFile(f, this.o.label);
    }
    return this.usedToday + this.unsaved();
  }

  /** Crédits consommés aujourd'hui par CE flux (label), tous processus. */
  creditsTodayLabel(): number {
    this.creditsToday();
    return this.usedTodayLabel + this.unsaved();
  }

  /** Début du cycle de facturation en cours (AAAAMMJJ). */
  private cycleStart(): string {
    const d = new Date(this.o.now());
    const cd = Math.min(28, Math.max(1, Math.round(this.o.cycleDay)));
    const start = new Date(d.getFullYear(), d.getMonth() - (d.getDate() < cd ? 1 : 0), cd);
    return day(start.getTime());
  }

  /** Crédits du cycle de facturation en cours (tous processus) : jours passés relus une fois par jour + aujourd'hui. */
  creditsThisCycle(): number {
    const start = this.cycleStart();
    const today = day(this.o.now());
    const key = `${start}-${today}`;
    if (key !== this.priorKey) {
      this.priorKey = key;
      this.usedPriorDays = 0;
      let names: string[] = [];
      try {
        names = readdirSync(this.o.usageDir);
      } catch {
        /* dossier absent */
      }
      for (const n of names) {
        const m = /^helius-usage-(\d{8})\.jsonl$/.exec(n);
        if (m && m[1]! >= start && m[1]! < today) this.usedPriorDays += sumFile(`${this.o.usageDir}/${n}`);
      }
    }
    return this.usedPriorDays + this.creditsToday();
  }

  /** Allocation adaptative du jour (crédits), ou null si la répartition est désactivée. */
  dailyAllowance(): number | null {
    if (this.o.minDays <= 0 || this.o.monthlyCredits <= 0) return null;
    this.creditsThisCycle();
    const start = this.cycleStart();
    const s = new Date(+start.slice(0, 4), +start.slice(4, 6) - 1, +start.slice(6, 8)).getTime();
    const d = new Date(this.o.now());
    const today = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const elapsed = Math.round((today - s) / 86_400_000);
    const left = Math.max(1, this.o.minDays - elapsed);
    const stock = (this.o.monthlyCredits * this.o.monthlyStopPct) / 100 - this.usedPriorDays;
    return Math.max(0, stock / left);
  }

  /** Plafond (jour ou mois) qui serait dépassé avec `credits` de plus, sinon null. */
  limitHit(credits = 0): string | null {
    const allowance = this.dailyAllowance();
    if (allowance !== null && this.creditsToday() + credits >= allowance)
      return `allocation du jour (${Math.round(allowance)} crédits, pour que le stock dure ${this.o.minDays} jours)`;
    if (this.o.dailyCredits > 0 && this.creditsToday() + credits >= this.o.dailyCredits) return `plafond du jour (${this.o.dailyCredits} crédits)`;
    if (this.o.labelDailyCredits > 0 && this.creditsTodayLabel() + credits >= this.o.labelDailyCredits)
      return `part du jour de ${this.o.label} (${this.o.labelDailyCredits} crédits)`;
    const stop = (this.o.monthlyCredits * this.o.monthlyStopPct) / 100;
    if (this.o.monthlyCredits > 0 && this.creditsThisCycle() + credits >= stop)
      return `plafond du mois (${this.o.monthlyStopPct} % de ${this.o.monthlyCredits} crédits)`;
    return null;
  }

  /** Alertes de budget pas encore données (70, 80, 90 % du jour et du mois). */
  alerts(): string[] {
    const out: string[] = [];
    const check = (scope: 'jour' | 'mois', used: number, cap: number, period: string) => {
      if (cap <= 0) return;
      for (const pct of [90, 80, 70]) {
        const k = `${scope}-${period}-${pct}`;
        if (used >= (cap * pct) / 100) {
          if (!this.alerted.has(k)) {
            for (const lower of [70, 80, 90]) if (lower <= pct) this.alerted.add(`${scope}-${period}-${lower}`);
            out.push(`BUDGET HELIUS : ${pct} % du budget du ${scope} atteint (${Math.round(used)} / ${cap} crédits)`);
          }
          break;
        }
      }
    };
    const allowance = this.dailyAllowance();
    const dayCap = allowance !== null && (this.o.dailyCredits <= 0 || allowance < this.o.dailyCredits) ? Math.round(allowance) : this.o.dailyCredits;
    check('jour', this.creditsToday(), dayCap, day(this.o.now()));
    check('mois', this.creditsThisCycle(), this.o.monthlyCredits, this.cycleStart());
    return out;
  }

  /** Un flux principal vient de décrocher : ≥ 3 décrochages en 60 s = flux instables. */
  primaryDropped(): void {
    const t = this.o.now();
    this.drops.push(t);
    while (this.drops[0] !== undefined && t - this.drops[0] > 60_000) this.drops.shift();
  }

  /** Nombre de flux principaux encore connectés et abonnés (0 = tous tombés : secours immédiat). */
  primariesConnected(n: number): void {
    this.primariesDown = n === 0;
  }

  /** Requêtes RPC Helius (rattrapage) : 1 crédit chacune, comptées dans le même plafond du jour. */
  rpcCredits(n: number): void {
    this.rpcUnsaved += n;
    if (this.rpcUnsaved >= 200) this.save();
  }

  /** true si `credits` de plus feraient dépasser le plafond du jour ou du mois. */
  wouldExceed(credits: number): boolean {
    return this.limitHit(credits) !== null;
  }

  /** Message reçu sur un flux principal ; `lagMs` = réception − heure du bloc, si connue. */
  primary(lagMs?: number): void {
    const t = this.o.now();
    this.lastPrimary = t;
    if (lagMs !== undefined && Number.isFinite(lagMs)) {
      this.lags.push({ t, lag: lagMs });
      while (this.lags.length > 2000 || (this.lags[0] && t - this.lags[0].t > 10_000)) this.lags.shift();
    }
  }

  /** Octets reçus sur le flux de secours (comptés pour le plafond de crédits). */
  backupBytes(n: number): void {
    this.bytesUnsaved += n;
    if (this.bytesUnsaved > 5e6) this.save();
  }

  /** Enregistre la consommation sur disque (partagée entre processus). */
  save(): void {
    if (this.bytesUnsaved <= 0 && this.rpcUnsaved <= 0) return;
    const credits = (this.bytesUnsaved / 1e6) * CREDITS_PER_MB + this.rpcUnsaved;
    this.creditsToday();
    try {
      appendFileSync(this.usageFile, JSON.stringify({ at: new Date(this.o.now()).toISOString(), label: this.o.label, credits: Math.round(credits) }) + '\n');
      this.usedToday += credits;
      this.usedTodayLabel += credits;
      this.bytesUnsaved = 0;
      this.rpcUnsaved = 0;
    } catch {
      /* disque : on réessaiera */
    }
  }

  medianLag(): number | null {
    const t = this.o.now();
    const xs = this.lags.filter((x) => t - x.t <= 10_000).map((x) => x.lag).sort((a, b) => a - b);
    return xs.length ? (xs[Math.floor(xs.length / 2)] ?? null) : null;
  }

  private overBudget(): boolean {
    return this.limitHit() !== null;
  }

  /** À appeler chaque seconde : 'on' = brancher le secours, 'off' = le débrancher, null = rien. */
  tick(): 'on' | 'off' | null {
    const t = this.o.now();
    const silence = t - this.lastPrimary;
    const lag = this.medianLag();
    const slow = lag !== null && lag > this.o.lagMs;
    if (slow) {
      if (this.lagSince === 0) this.lagSince = t;
    } else this.lagSince = 0;
    const laggy = slow && t - this.lagSince >= this.o.lagForMs;
    if (this.active && this.overBudget()) {
      this.budgetBlocked = true;
      return this.stop(t);
    }
    const unstable = this.drops.length >= 3;
    const down = this.primariesDown && silence >= 500;
    if (!this.active) {
      if (!(silence >= this.o.silenceMs || laggy || unstable || down)) return null;
      if (this.overBudget()) {
        this.budgetBlocked = true;
        return null;
      }
      this.active = true;
      this.activations++;
      this.since = t;
      this.healthySince = 0;
      this.lastReason = down
        ? 'tous les flux principaux déconnectés'
        : silence >= this.o.silenceMs
          ? `flux muets depuis ${(silence / 1000).toFixed(0)} s`
          : laggy
            ? `retard médian ${((lag ?? 0) / 1000).toFixed(1)} s`
            : `flux principaux instables (${this.drops.length} décrochages en 60 s)`;
      return 'on';
    }
    if (silence > 2000 || slow || unstable || this.primariesDown) {
      if (this.primariesDown) this.heldBy.coupe++;
      else if (silence > 2000) this.heldBy.silence++;
      else if (unstable) this.heldBy.instable++;
      else this.heldBy.retard++;
      this.healthySince = 0;
      return null;
    }
    if (this.healthySince === 0) this.healthySince = t;
    return t - this.healthySince >= this.o.holdMs ? this.stop(t) : null;
  }

  private stop(t: number): 'off' {
    this.active = false;
    this.activeMs += t - this.since;
    this.save();
    return 'off';
  }

  /** Fin de session : compte le temps branché et enregistre la consommation. */
  close(): void {
    if (this.active) this.activeMs += this.o.now() - this.since;
    this.save();
  }

  /** Retard médian du flux principal vu par le gouverneur, et causes du maintien du secours (ligne d'état). */
  telemetry(): string {
    const lag = this.medianLag();
    const h = this.heldBy;
    return `retardPrincipal=${lag === null ? '?' : Math.round(lag)}ms maintien(s)=retard ${h.retard}, silence ${h.silence}, instable ${h.instable}, coupé ${h.coupe}`;
  }

  summary(): string {
    const a = this.dailyAllowance();
    const month = (this.o.monthlyCredits ? `, ${Math.round(this.creditsThisCycle())} / ${this.o.monthlyCredits} sur le mois` : '') + (a !== null ? `, allocation du jour ${Math.round(a)}` : '');
    return `${this.activations} activation(s), ${(this.activeMs / 1000).toFixed(0)} s branché, ${Math.round(this.creditsToday())} crédits aujourd'hui${this.o.dailyCredits ? ` / ${this.o.dailyCredits}` : ''}${month}${this.budgetBlocked ? ' (plafond atteint)' : ''}`;
  }
}

function sumFile(f: string, label?: string): number {
  let n = 0;
  if (!existsSync(f)) return 0;
  try {
    for (const l of readFileSync(f, 'utf8').split('\n')) {
      if (!l) continue;
      try {
        const r = JSON.parse(l) as { credits: number; label?: string };
        if (label === undefined || r.label === label) n += r.credits || 0;
      } catch {
        /* ligne tronquée */
      }
    }
  } catch {
    /* lecture impossible : 0 */
  }
  return n;
}
