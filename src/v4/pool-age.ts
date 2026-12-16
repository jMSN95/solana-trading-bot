/**
 * Âge des pools QUI SURVIT aux séances d'une heure (compte test C+vendeurs-âge90×2, 01/12/2026) — ARGENT FICTIF.
 *
 * Pourquoi : Market.ageMs mesure l'âge depuis la première apparition du pool dans la séance en cours (le fichier
 * logs/pool-first-seen.jsonl n'est plus écrit depuis le 28/11), donc jamais plus d'environ une heure. L'étude du
 * 01/12 (C+vendeurs, 27/11 → 01/12, âges reconstruits depuis les swaps bruts) montre que les rugs (retrait de 100 %
 * de la liquidité) sont plus fréquents dans les pools vus depuis plus de 75-90 min.
 *
 * Ce module ne change RIEN pour les stratégies existantes : seul le compte test le lit. Fichier séparé (par défaut
 * V4_DIR/pool-age.jsonl), une ligne {pool, tc} par nouveau pool, temps chaîne (slot × 400 ms) comme Market.
 * Au chargement, les pools vus depuis plus de `keepMs` (3 jours) sont oubliés et le fichier est réécrit (compactage).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { BufferedAppender } from '../shared/log-writer';

export class PoolAge {
  private readonly first = new Map<string, number>();
  private readonly out?: BufferedAppender;

  constructor(
    readonly file?: string,
    /** Fichiers {pool, tc} à lire en plus au premier démarrage (amorçage). */
    seedFiles: string[] = [],
    readonly keepMs = 3 * 24 * 3_600_000,
  ) {
    const fresh = !file || !existsSync(file);
    for (const f of [...(file && !fresh ? [file] : []), ...(fresh ? seedFiles : [])]) {
      if (!existsSync(f)) continue;
      for (const l of readFileSync(f, 'utf8').split('\n')) {
        if (!l) continue;
        try {
          const r = JSON.parse(l) as { pool: string; tc: number };
          if (typeof r.pool === 'string' && Number.isFinite(r.tc)) this.first.set(r.pool, Math.min(r.tc, this.first.get(r.pool) ?? Infinity));
        } catch {
          /* ligne incomplète (arrêt brutal) : ignorée */
        }
      }
    }
    if (!file) return;
    // compactage : on oublie les pools vus il y a plus de keepMs (par rapport au plus récent du fichier)
    let newest = -Infinity;
    for (const tc of this.first.values()) newest = Math.max(newest, tc);
    for (const [p, tc] of this.first) if (newest - tc > keepMs) this.first.delete(p);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, [...this.first].map(([pool, tc]) => JSON.stringify({ pool, tc })).join('\n') + (this.first.size ? '\n' : ''));
    renameSync(tmp, file);
    this.out = new BufferedAppender(file);
  }

  /** À chaque swap accepté, `now` = temps chaîne du carnet. */
  observe(pool: string, now: number): void {
    if (this.first.has(pool)) return;
    this.first.set(pool, now);
    this.out?.write(JSON.stringify({ pool, tc: now }));
  }

  /** Âge depuis la première apparition dans NOS données (toutes séances confondues) ; 0 si jamais vu. */
  ageMs(pool: string, now: number): number {
    const f = this.first.get(pool);
    return f === undefined ? 0 : now - f;
  }

  /** Pool déjà vu (cette séance ou une précédente). */
  has(pool: string): boolean {
    return this.first.has(pool);
  }

  /** Copie des pools connus à cet instant (10/12 : « vu avant cette séance » pour PN-30 et MIG-X5). */
  snapshot(): Set<string> {
    return new Set(this.first.keys());
  }

  get size(): number {
    return this.first.size;
  }

  flush(): void {
    this.out?.flush();
  }
}
