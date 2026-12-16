/**
 * Bilan de la journée du Bot E (critères PRÉ-ENREGISTRÉS le 25/11 à 18h, pour le 26/11). ARGENT FICTIF.
 * Pour chaque version de sortie, sur les sessions d'une heure de la journée :
 *   - objectif de travail : +2 % net réalisé par session (compté, pas garanti) ;
 *   - retenue seulement si : ≥ 50 trades sur la journée, PnL moyen par session > 0, ≥ 60 % des sessions ≥ 0,
 *     et la somme des sessions bat au moins 9 des 10 témoins (somme de leurs sessions).
 *   BOTE_SESSIONS=logs/bot-e/sessions-2026-11-26.jsonl BOTE_OUT=logs/bot-e-2026-11-26.md npx tsx src/bot-e/day.ts
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { env } from '../shared/env';

env.load();
const SF = env.str('BOTE_SESSIONS', 'logs/bot-e/sessions-2026-11-26.jsonl');
const OUT = env.str('BOTE_OUT', 'logs/bot-e-2026-11-26.md');
interface S {
  label: string;
  exit: string;
  pct: number;
  trades: number;
  rugs: number;
  target: boolean;
  stop: boolean;
  randomPct: number[];
}
const rows: S[] = existsSync(SF) ? readFileSync(SF, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as S) : [];
const f2 = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;
const lines = ['', '---', '', `# Bilan de la journée — Bot E (${new Set(rows.map((r) => r.label)).size} sessions d'une heure, argent fictif)`, ''];
lines.push('| Version | Sessions | Trades | PnL moyen / session | Somme | Sessions ≥ +2 % | Sessions ≥ 0 | Stops −1 % | Rugs | Témoins battus (somme) | Retenue |', '|---|---|---|---|---|---|---|---|---|---|---|');
for (const exit of [...new Set(rows.map((r) => r.exit))]) {
  const s = rows.filter((r) => r.exit === exit);
  const sum = s.reduce((a, r) => a + r.pct, 0);
  const trades = s.reduce((a, r) => a + r.trades, 0);
  const nR = Math.max(0, ...s.map((r) => r.randomPct.length));
  const rSums = Array.from({ length: nR }, (_, i) => s.reduce((a, r) => a + (r.randomPct[i] ?? 0), 0));
  const beaten = rSums.filter((x) => x < sum).length;
  const pos = s.filter((r) => r.pct >= 0).length;
  const ok = trades >= 50 && sum / s.length > 0 && pos >= Math.ceil(0.6 * s.length) && beaten >= 9;
  lines.push(`| ${exit} | ${s.length} | ${trades} | ${f2(sum / s.length)} % | ${f2(sum)} % | ${s.filter((r) => r.pct >= 2).length}/${s.length} | ${pos}/${s.length} | ${s.filter((r) => r.stop).length} | ${s.reduce((a, r) => a + r.rugs, 0)} | ${beaten}/${nR} | ${ok ? '✅' : '❌'} |`);
}
lines.push('', 'Retenue = ≥ 50 trades, PnL moyen par session > 0, ≥ 60 % des sessions ≥ 0, somme des sessions meilleure que ≥ 9 témoins sur 10.', "Données : flux public (manque ~90 % des swaps PumpSwap). Même retenue, une 2ᵉ journée identique est exigée avant tout argent réel.", '');
const text = lines.join('\n');
console.log(text);
appendFileSync(OUT, text + '\n');
