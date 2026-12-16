/**
 * Ombre contre fictif (10/12 soir, audit avant le réel) — lecture seule, ARGENT FICTIF.
 *
 * Pour chaque achat simulé par l'ombre (simulation-achat avec tokensSimules), cherche le trade fictif du compte suivi sur
 * le même pool et compare les prix d'entrée : prix de l'ombre = lamports misés ÷ tokens que la simulation aurait donnés ;
 * prix du fictif = entryFillPx (lamports ÷ tokens, même unité). Un écart positif = l'ombre (donc le réel) paie plus cher.
 *
 *   npx tsx src/tools/ombre-vs-fictif.ts [compte=PN-30-A] [depuis=2026-12-10]
 *
 * Seuils retenus avant le réel (PARAMETRES §37) : ≥ 80 % de simulations d'achat réussies et écart médian ≤ 3 %.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const LOGS = process.env.LOG_DIR ?? 'logs';
const account = process.argv[2] ?? 'PN-30-A';
const since = process.argv[3] ?? '2026-12-10';

type J = { at: string; event: string; pool?: string; ok?: boolean; tokensSimules?: string; lamportsMise?: number; msSimulation?: number };
type T = { account: string; pool: string; entryFillPx?: number; at?: string; session?: string };

const lines = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
const parse = <X>(l: string): X | null => {
  try {
    return JSON.parse(l) as X;
  } catch {
    return null;
  }
};

export function median(xs: number[]): number {
  if (!xs.length) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function main(): void {
  const days = readdirSync(join(LOGS, 'live'))
    .map((f) => /^journal-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)?.[1])
    .filter((d): d is string => !!d && d >= since)
    .sort();
  const sims = days.flatMap((d) => lines(join(LOGS, 'live', `journal-${d}.jsonl`)).map((l) => parse<J>(l))).filter((j): j is J => !!j && j.event === 'simulation-achat');
  const fict = new Map<string, number>();
  for (const d of days)
    for (const l of lines(join(LOGS, 'v4', `trades-${d}.jsonl`))) {
      const t = parse<T>(l);
      if (t && t.account === account && t.entryFillPx && !fict.has(t.pool)) fict.set(t.pool, t.entryFillPx);
    }
  const ok = sims.filter((s) => s.ok).length;
  const gaps: number[] = [];
  const ms: number[] = [];
  for (const s of sims) {
    if (!s.ok || !s.tokensSimules || !s.lamportsMise || !s.pool) continue;
    const f = fict.get(s.pool);
    const tok = Number(s.tokensSimules);
    if (!f || !(tok > 0)) continue;
    gaps.push(((s.lamportsMise / tok) / f - 1) * 100);
    if (s.msSimulation !== undefined) ms.push(s.msSimulation);
  }
  const pct = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)} %` : '—');
  console.log(`Ombre contre fictif (${account}, depuis le ${since})`);
  console.log(`  achats simulés : ${sims.length}, réussis : ${ok} (${sims.length ? ((ok / sims.length) * 100).toFixed(1) : '—'} %) — seuil ≥ 80 %`);
  console.log(`  comparés au fictif : ${gaps.length} ; écart de prix médian ${pct(median(gaps))} (seuil ≤ 3 %) ; pire ${pct(Math.max(...gaps))}`);
  if (ms.length) console.log(`  durée médiane d'une simulation : ${Math.round(median(ms))} ms`);
}

if (process.argv[1]?.endsWith('ombre-vs-fictif.ts')) main();
