/**
 * Retard du flux de données, mesuré en continu.
 *
 * Chaque TradeEvent porte l'heure du bloc (en secondes, arrondie vers le bas). Retard estimé =
 * heure de réception − heure du bloc − 500 ms (correction moyenne de l'arrondi à la seconde).
 * On garde la médiane glissante des derniers trades : robuste aux valeurs aberrantes.
 *
 * Mesuré le 24/11/2026 sur le flux public Solana : de ~1 s à ~8 s selon la charge.
 */
export class FeedLag {
  private readonly samples: number[] = [];
  private cached: number | null = null;

  constructor(
    private readonly window = 200,
    /** Échantillons minimum avant de faire confiance à la mesure. */
    private readonly minSamples = 20,
  ) {}

  add(receivedAt: number, chainTs: number | undefined): void {
    if (chainTs === undefined) return;
    this.samples.push(Math.max(0, receivedAt - chainTs - 500));
    if (this.samples.length > this.window) this.samples.shift();
    this.cached = null;
  }

  /** Médiane glissante (ms), ou null si pas encore assez de mesures (ex. simulation). */
  medianMs(): number | null {
    if (this.samples.length < this.minSamples) return null;
    if (this.cached === null) {
      const s = [...this.samples].sort((a, b) => a - b);
      this.cached = s[Math.floor(s.length / 2)] ?? null;
    }
    return this.cached;
  }
}
