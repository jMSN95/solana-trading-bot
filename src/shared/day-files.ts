/**
 * Fichiers de logs d'une plage horaire. Les noms portent l'heure UTC (`events-2026-11-24T23-00-12-345Z.jsonl`) :
 * la journée « 25/11, 00h → 16h, heure de Paris » commence donc par des fichiers datés du 24/11 à 23h UTC.
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Heure UTC encodée dans le nom (null si absente). */
export function stampOf(name: string): number | null {
  const m = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(name);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : null;
}

/** Fichiers `prefix…jsonl` du dossier dont l'heure de début est dans [from, to[, triés. */
export function dayFiles(dir: string, prefix: string, from: number, to: number, minBytes = 0): string[] {
  return readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.jsonl'))
    .map((f) => ({ f, t: stampOf(f) }))
    .filter((x): x is { f: string; t: number } => x.t !== null && x.t >= from && x.t < to)
    .sort((a, b) => a.t - b.t)
    .map((x) => join(dir, x.f))
    .filter((p) => statSync(p).size >= minBytes);
}

/** Journée de trading (heure de Paris) : DAY_FROM / DAY_TO, défaut 25/11 00h → 16h. */
export function tradingDay(get: (k: string, d: string) => string): { from: number; to: number } {
  return {
    from: Date.parse(get('DAY_FROM', '2026-11-25T00:00:00+01:00')),
    to: Date.parse(get('DAY_TO', '2026-11-25T16:00:00+01:00')),
  };
}
