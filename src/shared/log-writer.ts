/**
 * Écriture tamponnée d'un journal JSONL (étape 0 bis, 30/11). ARGENT FICTIF, aucune décision n'en dépend.
 *
 * Avant : un appendFileSync par swap brut (des centaines par seconde avec Helius), synchrone sur le chemin de décision.
 * Maintenant : les lignes sont gardées en mémoire et écrites en UN appel toutes les `flushMs` ou dès `maxBytes`,
 * dans le même ordre et avec exactement les mêmes octets. Vidage à la fermeture et à la sortie du processus
 * (process.exit, fin normale, exception non rattrapée). Seul un arrêt brutal (SIGKILL, coupure de courant) peut
 * perdre au plus `flushMs` de lignes.
 */
import { appendFileSync } from 'node:fs';

export class BufferedAppender {
  private buf: string[] = [];
  private bytes = 0;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly onExit = (): void => this.flush();
  /** Lignes écrites, appels d'écriture, échecs d'écriture (les lignes restent en mémoire pour le prochain essai). */
  lines = 0;
  writes = 0;
  failures = 0;

  constructor(
    readonly path: string,
    private readonly o = { flushMs: 1000, maxBytes: 1 << 20 },
  ) {
    this.timer = setInterval(() => this.flush(), o.flushMs);
    this.timer.unref?.(); // n'empêche jamais le processus de s'arrêter
    process.on('exit', this.onExit);
  }

  /** `line` sans retour à la ligne final (ajouté ici). */
  write(line: string): void {
    if (this.closed) {
      appendFileSync(this.path, line + '\n');
      this.lines++;
      this.writes++;
      return;
    }
    this.buf.push(line);
    this.bytes += line.length + 1;
    this.lines++;
    if (this.bytes >= this.o.maxBytes) this.flush();
  }

  flush(): void {
    if (!this.buf.length) return;
    const data = this.buf.join('\n') + '\n';
    try {
      appendFileSync(this.path, data);
      this.writes++;
      this.buf = [];
      this.bytes = 0;
    } catch {
      this.failures++; // disque plein, etc. : on garde les lignes, nouvel essai au prochain vidage
    }
  }

  /** Vide le tampon et repasse en écriture directe (lignes tardives éventuelles). */
  close(): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    process.off('exit', this.onExit);
  }
}
