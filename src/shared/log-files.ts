/**
 * Lecture des journaux, compressés ou non (étape 0 bis, 30/11). Les swaps bruts de plus de quelques jours sont
 * compressés en .gz par scripts/log-rotate.sh ; les rapports de séance gardent l'ancien nom (…jsonl). On lit donc
 * `f` s'il existe, sinon `f.gz` : les rejeux et les études marchent avant comme après la compression.
 */
import { createReadStream, existsSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

/** Chemin réel d'un journal : `f`, sinon `f.gz` s'il existe. */
export function resolveLog(f: string): string {
  if (existsSync(f) || f.endsWith('.gz')) return f;
  return existsSync(`${f}.gz`) ? `${f}.gz` : f;
}

/** Flux d'octets du journal, décompressé à la volée si besoin (à donner à readline.createInterface). */
export function logStream(f: string): Readable {
  const p = resolveLog(f);
  const s = createReadStream(p);
  if (!p.endsWith('.gz')) return s;
  const z = createGunzip();
  s.on('error', (e) => z.destroy(e));
  return s.pipe(z);
}
