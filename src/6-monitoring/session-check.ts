// Séance précédente terminée sans bilan (06/12, avec l'avis de Gemini) : un processus tué par SIGKILL ne peut rien écrire
// lui-même (aucun gestionnaire ne s'exécute). C'est donc la séance SUIVANTE, au démarrage, qui vérifie que le journal de la
// précédente se termine par « sortie du processus » et, sinon, le signale (console + Telegram) une seule fois.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SESSION_RE = /^pumpswap-session-(\d{8})-(\d{4})\.txt$/;

/** Nom du journal de la séance précédente si elle n'a pas de bilan (pur : lecture seule). */
export function previousWithoutBilan(names: string[], read: (name: string) => string): string | undefined {
  const sessions = names.filter((n) => SESSION_RE.test(n)).sort();
  // la dernière est la séance en cours (le lanceur y écrit la version avant de lancer le bot)
  const prev = sessions.at(-2);
  if (!prev) return undefined;
  return read(prev).includes('sortie du processus') ? undefined : prev;
}

/** « 06/12 18h00 » à partir du nom du journal. */
export function sessionLabel(name: string): string {
  const m = SESSION_RE.exec(name);
  return m ? `${m[1]!.slice(6, 8)}/${m[1]!.slice(4, 6)} ${m[2]!.slice(0, 2)}h${m[2]!.slice(2)}` : name;
}

/**
 * Vérifie la séance précédente dans `logDir` ; renvoie le libellé à signaler, ou undefined (rien à dire, déjà signalé,
 * ou journal trop ancien : plus de 3 h). Les séances signalées sont notées dans `memo` pour ne pas répéter l'alerte.
 */
export function checkPreviousSession(logDir: string, memo: string, nowMs = Date.now()): string | undefined {
  let names: string[];
  try {
    names = readdirSync(logDir);
  } catch {
    return undefined;
  }
  const prev = previousWithoutBilan(names, (n) => readFileSync(join(logDir, n), 'utf8'));
  if (!prev) return undefined;
  if (nowMs - statSync(join(logDir, prev)).mtimeMs > 3 * 3600_000) return undefined;
  const done: string[] = existsSync(memo) ? (JSON.parse(readFileSync(memo, 'utf8')) as string[]) : [];
  if (done.includes(prev)) return undefined;
  writeFileSync(memo, JSON.stringify([...done, prev].slice(-50)));
  return sessionLabel(prev);
}
