/**
 * Duel C+vendeurs contre C+vendeurs-G4 (compte test du 03/12, PARAMETRES.md section 24) — ARGENT FICTIF, lecture seule.
 * Compare les deux comptes sur les MÊMES séances (V4_DIR/sessions-*.jsonl) et suit les 5 critères pré-enregistrés.
 * Usage : npx tsx src/tools/duel-g4.ts   (écrit aussi V4_DIR/duel-g4.md ; le coffre Obsidian en fait la note « Duel G4 »)
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Row {
  id: string;
  day: string;
  label: string;
  pnlSol: number;
  trades: number;
  meanPct: number;
  rugs: number;
  rugLossSol: number;
  witnessPct?: number[];
  witnessTrades?: number[];
}
export const REF = 'C+vendeurs';
export const TEST = 'C+vendeurs-G4';
/** Critère 5 : 60 % du gain par trade du rejeu (4,93 %). */
export const MIN_PCT_PER_TRADE = 0.6 * 4.93;
export const MIN_SESSIONS = 30;
/** Jour « complet » : au moins 20 séances communes (journée 24/7). */
export const FULL_DAY_SESSIONS = 20;

interface Side {
  pnl: number;
  trades: number;
  pctPerTrade: number;
  rugs: number;
  rugLoss: number;
  worst: number;
  witnessPctPerTrade: number;
}
const side = (rows: Row[]): Side => {
  const trades = rows.reduce((a, r) => a + r.trades, 0);
  let wSum = 0;
  let wN = 0;
  for (const r of rows) (r.witnessPct ?? []).forEach((p, i) => ((wSum += p * (r.witnessTrades?.[i] ?? 0)), (wN += r.witnessTrades?.[i] ?? 0)));
  return {
    pnl: rows.reduce((a, r) => a + r.pnlSol, 0),
    trades,
    pctPerTrade: trades ? rows.reduce((a, r) => a + r.meanPct * r.trades, 0) / trades : 0,
    rugs: rows.reduce((a, r) => a + r.rugs, 0),
    rugLoss: rows.reduce((a, r) => a + r.rugLossSol, 0),
    worst: rows.length ? Math.min(...rows.map((r) => r.pnlSol)) : 0,
    witnessPctPerTrade: wN ? wSum / wN : Number.NaN,
  };
};

export interface Duel {
  sessions: number;
  ref: Side;
  test: Side;
  days: Array<{ day: string; sessions: number; ref: number; test: number }>;
  criteria: Array<{ name: string; ok: boolean; detail: string }>;
  verdict: 'en cours' | 'G4 RETENUE' | 'G4 NON RETENUE';
}

/** Pure (testée) : compare les deux comptes sur les séances où les deux ont tourné. */
export function duel(rows: Row[]): Duel {
  const by = (id: string) => new Map(rows.filter((r) => r.id === id).map((r) => [r.label, r]));
  const a = by(REF);
  const b = by(TEST);
  const labels = [...b.keys()].filter((l) => a.has(l)).sort();
  const ra = labels.map((l) => a.get(l)!);
  const rb = labels.map((l) => b.get(l)!);
  const ref = side(ra);
  const test = side(rb);
  const dayMap = new Map<string, { day: string; sessions: number; ref: number; test: number }>();
  labels.forEach((_l, i) => {
    const d = ra[i]!.day;
    const x = dayMap.get(d) ?? { day: d, sessions: 0, ref: 0, test: 0 };
    x.sessions++;
    x.ref += ra[i]!.pnlSol;
    x.test += rb[i]!.pnlSol;
    dayMap.set(d, x);
  });
  const days = [...dayMap.values()];
  const full = days.filter((d) => d.sessions >= FULL_DAY_SESSIONS);
  const fullWins = full.filter((d) => d.test > d.ref).length;
  const criteria = [
    { name: '1. gain total G4 > C+vendeurs', ok: test.pnl > ref.pnl, detail: `${test.pnl.toFixed(2)} contre ${ref.pnl.toFixed(2)} SOL` },
    { name: '2. G4 meilleure ≥ 70 % des jours complets', ok: full.length > 0 && fullWins / full.length >= 0.7, detail: `${fullWins}/${full.length} jours complets (≥ ${FULL_DAY_SESSIONS} séances)` },
    { name: '3. pire séance G4 ≥ pire C+vendeurs − 0,2 SOL', ok: test.worst >= ref.worst - 0.2, detail: `${test.worst.toFixed(2)} contre ${ref.worst.toFixed(2)} SOL` },
    { name: '4. G4 bat ses 10 témoins du hasard', ok: test.pctPerTrade > test.witnessPctPerTrade, detail: `${test.pctPerTrade.toFixed(2)} contre ${test.witnessPctPerTrade.toFixed(2)} %/trade` },
    { name: `5. gain par trade ≥ ${MIN_PCT_PER_TRADE.toFixed(2)} % (60 % du rejeu)`, ok: test.pctPerTrade >= MIN_PCT_PER_TRADE, detail: `${test.pctPerTrade.toFixed(2)} %/trade` },
  ];
  const verdict = labels.length < MIN_SESSIONS ? 'en cours' : criteria.every((c) => c.ok) ? 'G4 RETENUE' : 'G4 NON RETENUE';
  return { sessions: labels.length, ref, test, days, criteria, verdict };
}

export function markdown(d: Duel): string {
  const row = (n: string, s: Side) =>
    `| ${n} | ${s.pnl.toFixed(2)} | ${s.trades} | ${s.pctPerTrade.toFixed(2)} | ${s.rugs} (${s.rugLoss.toFixed(2)}) | ${s.worst.toFixed(2)} | ${Number.isFinite(s.witnessPctPerTrade) ? s.witnessPctPerTrade.toFixed(2) : '—'} |`;
  return (
    `# Duel C+vendeurs contre G4 — ${d.verdict.toUpperCase()}\n\n` +
    `Argent fictif. Mêmes séances (${d.sessions} ; verdict à partir de ${MIN_SESSIONS}). Règles : PARAMETRES.md section 24.\n\n` +
    `| Compte | Gain (SOL) | Trades | %/trade | Rugs (SOL) | Pire séance | Témoins %/trade |\n|---|---|---|---|---|---|---|\n` +
    `${row(REF + ' (actuelle)', d.ref)}\n${row(TEST, d.test)}\n\n` +
    `## Critères\n\n${d.criteria.map((c) => `- ${c.ok ? '✅' : '❌'} ${c.name} — ${c.detail}`).join('\n')}\n\n` +
    `## Par jour\n\n| Jour | Séances | C+vendeurs | G4 | Meilleure |\n|---|---|---|---|---|\n` +
    `${d.days.map((x) => `| ${x.day} | ${x.sessions}${x.sessions < FULL_DAY_SESSIONS ? ' (partiel)' : ''} | ${x.ref.toFixed(2)} | ${x.test.toFixed(2)} | ${x.test > x.ref ? 'G4' : 'C+vendeurs'} |`).join('\n') || '| — | 0 | | | |'}\n`
  );
}

export function loadRows(dir: string): Row[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^sessions-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .sort()
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Row))
    .filter((r) => r.id === REF || r.id === TEST);
}

if (process.argv[1]?.endsWith('duel-g4.ts')) {
  const dir = process.env.V4_DIR ?? 'logs/v4';
  const md = markdown(duel(loadRows(dir)));
  writeFileSync(join(dir, 'duel-g4.md'), md);
  console.log(md);
}
