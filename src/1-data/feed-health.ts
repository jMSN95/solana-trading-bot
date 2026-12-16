/**
 * Santé du flux temps réel : GARDE CENTRALE des achats. Le bot sait-il que ses données sont À JOUR et COMPLÈTES ?
 *
 * Achats suspendus (les ventes, stop-loss et protections des positions continuent) tant que :
 *  - le flux est coupé : aucun message d'aucun flux depuis `gapMs` ;
 *  - le rattrapage des événements manqués est en cours ;
 *  - le dernier rattrapage est INCOMPLET (des transactions de la coupure n'ont pas pu être relues) : `incompleteHoldMs`
 *    (10 min) de flux sain, le temps que les fenêtres d'analyse ne contiennent plus que des données complètes ;
 *  - moins de `cooldownMs` (60 s) depuis la reprise du flux ou la fin du rattrapage : les événements rattrapés arrivent
 *    en rafale, ce qui fausserait les fenêtres « dernières N secondes » (une rafale ressemblerait à du momentum) ;
 *  - la file d'événements a débordé (événements perdus) depuis moins de `cooldownMs` ;
 *  - retard anormal : retard médian des 10 dernières secondes > `maxLagMs` ; reprise après `lagRecoverMs` sous le seuil
 *    (10 s : un retard ne fait pas perdre d'événements, inutile d'attendre 60 s) ;
 *  - données incohérentes : plus de `maxRejectPct` % d'événements invraisemblables sur 10 s (≥ 20 événements).
 *
 * Aucune règle d'achat ni de vente n'est modifiée : c'est un contrôle de qualité des données, en amont.
 */
export interface FeedHealthOptions {
  /** Silence de TOUS les flux au-delà duquel on parle de coupure (ms). */
  gapMs?: number;
  /** Attente après la reprise, le rattrapage ou une perte avant de réautoriser les achats (ms). */
  cooldownMs?: number;
  /** Attente après un rattrapage incomplet (ms). */
  incompleteHoldMs?: number;
  /** Retard médian (10 s) au-delà duquel les achats sont suspendus (ms) ; 0 = pas de contrôle. */
  maxLagMs?: number;
  lagRecoverMs?: number;
  maxRejectPct?: number;
}

export interface RecoveryOutcome {
  /** Signatures trouvées dans le trou (transactions réussies). */
  signatures: number;
  /** Événements relus et réinjectés. */
  recovered: number;
  /** Déjà reçues par un flux (doublons écartés). */
  alreadySeen: number;
  /** Non relues : budget, erreur RPC ou délai dépassé. */
  missed: number;
  /** Événements plus anciens que l'état déjà connu (réinjectés sans écraser l'état récent). */
  stale: number;
  complete: boolean;
}

/** Percentiles d'une liste de retards (ms). */
export function percentiles(xs: number[]): { n: number; p50: number | null; p90: number | null; p99: number | null; max: number | null } {
  if (!xs.length) return { n: 0, p50: null, p90: null, p99: null, max: null };
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]!);
  return { n: s.length, p50: q(0.5), p90: q(0.9), p99: q(0.99), max: Math.round(s[s.length - 1]!) };
}

export class FeedHealth {
  readonly gapMs: number;
  readonly cooldownMs: number;
  readonly incompleteHoldMs: number;
  readonly maxLagMs: number;
  readonly lagRecoverMs: number;
  readonly maxRejectPct: number;
  inGap = false;
  gapSince = 0;
  gaps = 0;
  gapMsTotal = 0;
  longestGapMs = 0;
  recovering = false;
  recoveries = 0;
  incompleteRecoveries = 0;
  recoveredEvents = 0;
  missedTx = 0;
  queueDropped = 0;
  duplicates = 0;
  rejected = 0;
  lagBlocks = 0;
  private lastDropAt = -Infinity;
  private resumedAt = -Infinity;
  private incompleteAt = -Infinity;
  private lagBadSince = 0;
  private lagOkSince = -Infinity;
  private lagBlocked = false;
  private blocked = false;
  private lastReason: string | null = null;
  private everReceived = false;
  /** Retards récents (réception − heure du bloc) des événements arrivés en premier. */
  private readonly lags: Array<{ t: number; lag: number }> = [];
  /** Échantillon de retards de la session (statistiques). */
  private readonly lagSample: number[] = [];
  private lagSeen = 0;
  private readonly quality: Array<{ t: number; ok: number; bad: number }> = [];

  constructor(o: FeedHealthOptions = {}) {
    this.gapMs = o.gapMs ?? 3000;
    this.cooldownMs = o.cooldownMs ?? 60_000;
    this.incompleteHoldMs = o.incompleteHoldMs ?? 600_000;
    this.maxLagMs = o.maxLagMs ?? 0;
    this.lagRecoverMs = o.lagRecoverMs ?? 10_000;
    this.maxRejectPct = o.maxRejectPct ?? 20;
  }

  /** Un message est arrivé (n'importe quel flux). Renvoie la durée de la coupure qui se termine, sinon null. */
  received(t: number): number | null {
    this.everReceived = true;
    if (!this.inGap) return null;
    this.inGap = false;
    const d = t - this.gapSince;
    this.gapMsTotal += d;
    this.longestGapMs = Math.max(this.longestGapMs, d);
    this.resumedAt = t;
    return d;
  }

  /** À appeler chaque seconde avec l'heure du dernier message reçu. true = une coupure commence. */
  checkSilence(t: number, lastMessageAt: number): boolean {
    if (!this.everReceived || this.inGap || t - lastMessageAt < this.gapMs) return false;
    this.inGap = true;
    this.gapSince = lastMessageAt;
    this.gaps++;
    return true;
  }

  /** Retard d'un événement arrivé en premier (réception − heure du bloc, ms). */
  lag(t: number, lagMs: number): void {
    if (!Number.isFinite(lagMs)) return;
    const v = Math.max(0, lagMs);
    this.lags.push({ t, lag: v });
    while (this.lags.length > 5000 || (this.lags[0] && t - this.lags[0].t > 10_000)) this.lags.shift();
    // échantillon réservoir (taille fixe) pour les percentiles de la session
    this.lagSeen++;
    if (this.lagSample.length < 20_000) this.lagSample.push(v);
    else {
      const j = Math.floor(Math.random() * this.lagSeen);
      if (j < this.lagSample.length) this.lagSample[j] = v;
    }
  }

  /** Événements décodés : `ok` vraisemblables, `bad` rejetés comme invraisemblables. */
  decoded(t: number, ok: number, bad: number): void {
    if (bad) this.rejected += bad;
    const last = this.quality[this.quality.length - 1];
    if (last && t - last.t < 1000) {
      last.ok += ok;
      last.bad += bad;
    } else this.quality.push({ t, ok, bad });
    while (this.quality[0] && t - this.quality[0].t > 10_000) this.quality.shift();
  }

  duplicate(): void {
    this.duplicates++;
  }

  medianLag(t: number): number | null {
    const xs = this.lags.filter((x) => t - x.t <= 10_000).map((x) => x.lag);
    return percentiles(xs).p50;
  }

  /** Statistiques de retard : 10 dernières secondes et toute la session. */
  latency(t: number): { recent: ReturnType<typeof percentiles>; session: ReturnType<typeof percentiles> } {
    return { recent: percentiles(this.lags.filter((x) => t - x.t <= 10_000).map((x) => x.lag)), session: percentiles(this.lagSample) };
  }

  recoveryStarted(): void {
    this.recovering = true;
    this.recoveries++;
  }

  recoveryEnded(t: number, r: RecoveryOutcome): void {
    this.recovering = false;
    this.recoveredEvents += r.recovered;
    this.missedTx += r.missed;
    this.resumedAt = Math.max(this.resumedAt, t);
    if (!r.complete) {
      this.incompleteRecoveries++;
      this.incompleteAt = t;
    }
  }

  dropped(t: number): void {
    this.queueDropped++;
    this.lastDropAt = t;
  }

  private updateLag(t: number): void {
    if (this.maxLagMs <= 0) return;
    const m = this.medianLag(t);
    if (m !== null && m > this.maxLagMs) {
      if (!this.lagBadSince) this.lagBadSince = t;
      this.lagOkSince = -Infinity;
      if (!this.lagBlocked && t - this.lagBadSince >= 3000) {
        this.lagBlocked = true;
        this.lagBlocks++;
      }
    } else {
      this.lagBadSince = 0;
      if (this.lagOkSince === -Infinity) this.lagOkSince = t;
      if (this.lagBlocked && t - this.lagOkSince >= this.lagRecoverMs) this.lagBlocked = false;
    }
  }

  /** Raison de suspendre les achats, ou null si les données sont jugées à jour et complètes. */
  blockReason(t: number): string | null {
    if (this.inGap) return `flux coupé depuis ${((t - this.gapSince) / 1000).toFixed(0)} s`;
    if (this.recovering) return 'rattrapage des événements manqués en cours';
    if (t - this.incompleteAt < this.incompleteHoldMs)
      return `rattrapage incomplet : ${this.missedTx} transaction(s) non relue(s), attente de ${(this.incompleteHoldMs / 60_000).toFixed(0)} min de flux complet (encore ${((this.incompleteHoldMs - (t - this.incompleteAt)) / 1000).toFixed(0)} s)`;
    if (t - this.lastDropAt < this.cooldownMs) return `file saturée : ${this.queueDropped} événement(s) perdu(s), données incomplètes`;
    if (t - this.resumedAt < this.cooldownMs)
      return `stabilisation après reprise du flux : ${((t - this.resumedAt) / 1000).toFixed(0)} s sur ${(this.cooldownMs / 1000).toFixed(0)} s`;
    this.updateLag(t);
    if (this.lagBlocked) {
      const m = this.medianLag(t);
      return `retard anormal du flux : ${m === null ? 'inconnu' : `${(m / 1000).toFixed(1)} s`} (max ${(this.maxLagMs / 1000).toFixed(1)} s)`;
    }
    let ok = 0;
    let bad = 0;
    for (const q of this.quality) if (t - q.t <= 10_000) (ok += q.ok), (bad += q.bad);
    if (ok + bad >= 20 && (bad * 100) / (ok + bad) > this.maxRejectPct)
      return `données incohérentes : ${bad} événement(s) invraisemblable(s) sur ${ok + bad} en 10 s`;
    return null;
  }

  /** Changement d'état depuis le dernier appel : 'blocked' (avec raison), 'changed' (autre raison), 'resumed' ou null. */
  transition(t: number): { kind: 'blocked' | 'changed' | 'resumed'; reason: string | null } | null {
    const r = this.blockReason(t);
    const b = r !== null;
    const kindOf = (x: string | null) => (x ?? '').split(/[:0-9]/)[0];
    if (b === this.blocked) {
      if (b && kindOf(r) !== kindOf(this.lastReason)) {
        this.lastReason = r;
        return { kind: 'changed', reason: r };
      }
      return null;
    }
    this.blocked = b;
    this.lastReason = r;
    return { kind: b ? 'blocked' : 'resumed', reason: r };
  }

  summary(): string {
    const l = percentiles(this.lagSample);
    return (
      `${this.gaps} coupure(s), ${(this.gapMsTotal / 1000).toFixed(0)} s sans flux (plus longue ${(this.longestGapMs / 1000).toFixed(0)} s), ` +
      `${this.recoveries} rattrapage(s) dont ${this.incompleteRecoveries} incomplet(s) : ${this.recoveredEvents} événement(s) récupéré(s), ${this.missedTx} transaction(s) non relue(s), ` +
      `${this.queueDropped} perte(s) de file, ${this.duplicates} doublon(s) écarté(s), ${this.rejected} événement(s) invraisemblable(s), ${this.lagBlocks} suspension(s) pour retard ; ` +
      `retard p50 ${l.p50 ?? '?'} ms, p90 ${l.p90 ?? '?'} ms, p99 ${l.p99 ?? '?'} ms`
    );
  }
}
