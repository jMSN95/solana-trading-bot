/**
 * Verdict des trades PumpSwap LIVE d'une journée (critères PRÉ-ENREGISTRÉS le 25/11 à 18h, pour le 26/11).
 * ARGENT FICTIF. Juge les règles A, C et D chacune contre SES 10 témoins du hasard tirés en direct
 * (mêmes instants, pool éligible au hasard ; le témoin d'origine de A, graine 7, est compté avec les 10).
 *
 * Une règle est retenue seulement si, sur la journée :
 *   1. ≥ 100 trades ;               2. moyenne nette > 0 ;         3. positive sans son meilleur trade ;
 *   4. ≥ 60 % des heures positives ; 5. bat au moins 9 de ses 10 témoins (moyenne par trade) ;
 *   6. permutation (règle contre trades de ses témoins réunis) p < 0,05 / 3 = 0,0167 (3 règles testées).
 * Les résultats sont aussi donnés SANS les trades touchés par un trou du flux (`dataGap`) et en médiane,
 * pour information (le critère porte sur tous les trades).
 *
 *   VERDICT_DAY=2026-11-26 npx tsx src/live-verdict.ts   → logs/verdict-live-2026-11-26.md
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dayFiles } from './shared/day-files';
import { env } from './shared/env';
import { Rng } from './shared/rng';

env.load();
const DIR = env.str('LOG_DIR', 'logs');
const DAY = env.str('VERDICT_DAY', '2026-11-26');
const FROM = Date.parse(env.str('DAY_FROM', `${DAY}T00:00:00+01:00`));
const TO = Date.parse(env.str('DAY_TO', `${DAY}T16:00:00+01:00`));
const OUT = env.str('VERDICT_OUT', join(DIR, `verdict-live-${DAY}.md`));
const ALPHA = 0.05 / 3;

interface T {
  strategy: string;
  pnlPct: number;
  pnlSol: number;
  dataGap?: boolean;
  at: string;
}

const files = env.list('VERDICT_FILES').length ? env.list('VERDICT_FILES') : dayFiles(DIR, 'pumpswap-trades-', FROM, TO, 1);
const trades: T[] = [];
for (const f of files)
  for (const l of readFileSync(f, 'utf8').split('\n')) {
    try {
      const t = JSON.parse(l) as T;
      const at = Date.parse(t.at);
      if (at >= FROM && at < TO + 30 * 60_000) trades.push(t);
    } catch {
      /* ligne vide */
    }
  }

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : Number.NaN);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[Math.floor(s.length / 2)] ?? Number.NaN) : Number.NaN;
};

/** p unilatéral : la moyenne de `a` dépasse-t-elle celle de `b` plus que par hasard ? */
function permutation(a: number[], b: number[], runs = 10_000): number {
  if (!a.length || !b.length) return Number.NaN;
  const obs = mean(a) - mean(b);
  const all = [...a, ...b];
  const rng = new Rng(2611);
  let hit = 0;
  for (let r = 0; r < runs; r++) {
    for (let i = all.length - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      [all[i], all[j]] = [all[j] as number, all[i] as number];
    }
    if (mean(all.slice(0, a.length)) - mean(all.slice(a.length)) >= obs) hit++;
  }
  return (hit + 1) / (runs + 1);
}

const f2 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}` : 'n/a');
const RULES: Array<{ key: string; name: string; randoms: (s: string) => boolean }> = [
  { key: 'pumpswap-A', name: 'Règle A (référence)', randoms: (s) => s === 'pumpswap-hasard' || s.startsWith('hasard-A-') },
  { key: 'pumpswap-C', name: 'Règle C = A + anti-rug', randoms: (s) => s.startsWith('hasard-C-') },
  { key: 'pumpswap-D', name: 'Règle D = gagnante du tournoi (T3 U15 E3)', randoms: (s) => s.startsWith('hasard-D-') },
];

const lines = [`# Verdict live PumpSwap — ${DAY} (argent fictif, critères pré-enregistrés le 25/11 à 18h)`, '', `Fichiers : ${files.length} — trades lus : ${trades.length}`, ''];
lines.push('| Règle | Trades | Moy. | Médiane | Sans le meilleur | Heures + | Témoins battus | p perm. | Sans trous du flux | Retenue |', '|---|---|---|---|---|---|---|---|---|---|');
for (const r of RULES) {
  const mine = trades.filter((t) => t.strategy === r.key);
  const x = mine.map((t) => t.pnlPct);
  const rs = trades.filter((t) => r.randoms(t.strategy));
  const seeds = new Map<string, number[]>();
  for (const t of rs) (seeds.get(t.strategy) ?? seeds.set(t.strategy, []).get(t.strategy))?.push(t.pnlPct);
  const m = mean(x);
  const beaten = [...seeds.values()].filter((v) => mean(v) < m).length;
  const hours = new Map<number, number>();
  for (const t of mine) hours.set(Math.floor(Date.parse(t.at) / 3_600_000), (hours.get(Math.floor(Date.parse(t.at) / 3_600_000)) ?? 0) + t.pnlSol);
  const hPos = [...hours.values()].filter((v) => v > 0).length;
  const woBest = x.length > 1 ? (x.reduce((a, v) => a + v, 0) - Math.max(...x)) / (x.length - 1) : Number.NaN;
  const p = permutation(x, rs.map((t) => t.pnlPct));
  const clean = mine.filter((t) => !t.dataGap).map((t) => t.pnlPct);
  const ok = x.length >= 100 && m > 0 && woBest > 0 && hPos >= Math.ceil(0.6 * hours.size) && beaten >= Math.min(9, seeds.size) && seeds.size > 0 && p < ALPHA;
  lines.push(
    `| ${r.name} | ${x.length} | ${f2(m)} % | ${f2(median(x))} % | ${f2(woBest)} % | ${hPos}/${hours.size} | ${beaten}/${seeds.size} | ${Number.isFinite(p) ? p.toFixed(4) : 'n/a'} | ${clean.length} tr, ${f2(mean(clean))} % | ${ok ? '✅' : '❌'} |`,
  );
}
lines.push(
  '',
  `Retenue = ≥ 100 trades, moyenne > 0, positive sans le meilleur, ≥ 60 % des heures positives, bat ≥ 9 témoins sur 10, permutation p < ${ALPHA.toFixed(4)} (0,05 / 3 règles).`,
  'Même retenue, une règle demande une 2ᵉ journée identique avant tout argent réel.',
  '',
);
const text = lines.join('\n');
console.log(text);
appendFileSync(OUT, text + '\n');
