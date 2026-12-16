/**
 * GARDE — bilan comparatif (lecture seule des journaux). ARGENT FICTIF.
 *   V4_DIR=logs/v4 npx tsx src/v4/garde/bilan.ts            → V4_DIR/garde-bilan.md
 * Compare, sur les mêmes signaux : GARDE (modules actifs), GARDE[aucun] (même compte sans module), chaque
 * GARDE[seul:Mx] (mode « variantes »), et le PORTEFEUILLE (trades-JOUR.jsonl). Un module n'est dit « utile » que
 * s'il améliore le net ET le rapport net / drawdown ET ne creuse ni la pire perte ni le nombre de rugs, sur au moins
 * 30 séances : sinon « à valider ». Un backtest ou un rejeu ne prouve jamais une rentabilité future.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ETrade } from '../../bot-e/trader';
import { MODULE_NAME, MODULES, referenceLimits, SL_DISCLAIMER } from './config';
import { type Diagnosis, netBreakdown, riskStats, suggestions } from './rendement';

type T = ETrade & { session?: string };

function readJsonl<R>(f: string): R[] {
  if (!existsSync(f)) return [];
  const out: R[] = [];
  for (const l of readFileSync(f, 'utf8').split('\n'))
    try {
      if (l.trim()) out.push(JSON.parse(l) as R);
    } catch {
      /* ligne tronquée */
    }
  return out;
}

const f4 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(4)}` : 'n/a');
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : x === Number.POSITIVE_INFINITY ? '∞' : 'n/a');
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)} %` : 'n/a');

export function bilan(dir: string): string {
  const files = readdirSync(dir);
  const days = [...new Set(files.map((f) => /^garde-trades-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)?.[1]).filter((d): d is string => !!d))].sort();
  const garde: T[] = days.flatMap((d) => readJsonl<T>(join(dir, `garde-trades-${d}.jsonl`)));
  const pf: T[] = days.flatMap((d) => readJsonl<T>(join(dir, `trades-${d}.jsonl`))).filter((t) => t.account === 'PORTEFEUILLE');
  const sessions = days.flatMap((d) => readJsonl<{ compte: string; label: string; diagnostics: Diagnosis[]; achatsRates: number; refus: Record<string, number> }>(join(dir, `garde-sessions-${d}.jsonl`)));
  const accounts = [...new Set(garde.map((t) => t.account))].sort();
  const by = (a: string) => (a === 'PORTEFEUILLE' ? pf : garde.filter((t) => t.account === a));
  const nSessions = (a: string) => new Set(by(a).map((t) => t.session)).size;
  const L: string[] = [];
  L.push(`# GARDE — bilan comparatif (argent fictif) — ${days[0] ?? '—'} → ${days.at(-1) ?? '—'}`, '');
  L.push('Mêmes signaux pour tous les comptes. Unité de capital : 10 SOL simulés ; plafonds en % (équivalents sur une base de 500 : ' + Object.entries(referenceLimits()).map(([k, v]) => `${k} ${v}`).join(', ') + ').', '');
  L.push(`> ${SL_DISCLAIMER}`, '> Un rejeu ou un backtest ne prouve pas une rentabilité future. Aucun changement ne se juge au taux de réussite seul.', '');
  L.push('## 1. Rendement net et risque', '');
  L.push('| Compte | Séances | Trades | Net SOL | Réussite | PF | Espérance | Gain/perte moy. | Pire perte | Drawdown max | Net / DD | Rugs | Frais |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const a of [...accounts, ...(pf.length ? ['PORTEFEUILLE'] : [])]) {
    const r = riskStats(by(a));
    L.push(`| ${a} | ${nSessions(a)} | ${r.trades} | ${f4(r.netSol)} | ${pct(r.winRate)} | ${f2(r.profitFactor)} | ${f4(r.expectancySol)} | ${f2(r.payoff)} | ${f4(r.worstSol)} | ${f4(r.maxDrawdownSol)} | ${f2(r.netOverDrawdown)} | ${r.rugs} | ${f4(r.feesSol)} |`);
  }
  L.push('', '## 2. Du brut au net (SOL)', '');
  L.push('| Compte | Brut | Priority fees | Frais du pool | Slippage achat (est.) | Slippage vente (est.) | Ventes ratées | dont rugs | Net | Capital immobilisé (SOL·h) | Achats ratés |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const a of [...accounts, ...(pf.length ? ['PORTEFEUILLE'] : [])]) {
    const n = netBreakdown(by(a));
    const failed = sessions.filter((s) => s.compte === a).reduce((x, s) => x + (s.achatsRates ?? 0), 0);
    L.push(`| ${a} | ${f4(n.grossSol)} | ${f4(-n.priorityFeesSol)} | ${f4(-n.poolFeesSol)} | ${f4(-n.slippageBuySol)} | ${f4(-n.slippageSellSol)} | ${f4(-n.failedTxSol)} | ${f4(n.rugLossSol)} | ${f4(n.netSol)} | ${f2(n.capitalHoursSol)} | ${a === 'PORTEFEUILLE' ? '—' : failed} |`);
  }
  L.push('', '## 3. Chaque module contre GARDE[aucun] (même compte, mêmes signaux, sans module)', '');
  const base = riskStats(by('GARDE[aucun]'));
  const singles = accounts.filter((a) => a.startsWith('GARDE[seul:') || a === 'GARDE');
  if (!by('GARDE[aucun]').length) L.push('Pas encore de trade pour GARDE[aucun].');
  else {
    L.push('| Compte | Δ net | Δ net/DD | Δ pire perte | Δ rugs | Séances | Verdict |', '|---|---|---|---|---|---|---|');
    for (const a of singles) {
      const r = riskStats(by(a));
      const better = r.netSol > base.netSol && (r.netOverDrawdown > base.netOverDrawdown || !Number.isFinite(base.netOverDrawdown)) && r.worstSol >= base.worstSol && r.rugs <= base.rugs;
      const enough = Math.min(nSessions(a), nSessions('GARDE[aucun]')) >= 30;
      L.push(`| ${a} | ${f4(r.netSol - base.netSol)} | ${f2(r.netOverDrawdown - base.netOverDrawdown)} | ${f4(r.worstSol - base.worstSol)} | ${r.rugs - base.rugs} | ${nSessions(a)} | ${!enough ? 'à valider (< 30 séances)' : better ? 'utile (mesuré)' : 'pas d’amélioration mesurée'} |`);
    }
  }
  L.push('', '## 4. Diagnostic post-trade', '');
  for (const a of accounts) {
    const d = sessions.filter((s) => s.compte === a).flatMap((s) => s.diagnostics ?? []);
    if (!d.length) continue;
    const c = new Map<string, number>();
    for (const x of d) c.set(x, (c.get(x) ?? 0) + 1);
    L.push(`- **${a}** : ${[...c].sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    for (const s of suggestions(d)) L.push(`  - ${s.category} (${pct(s.share)}) → piste isolée : ${s.suggestion}`);
  }
  L.push('', '## 5. Refus par raison (pools distincts, cumul des séances)', '');
  for (const a of accounts) {
    const r = new Map<string, number>();
    for (const s of sessions.filter((x) => x.compte === a)) for (const [k, v] of Object.entries(s.refus ?? {})) r.set(k, (r.get(k) ?? 0) + v);
    if (r.size) L.push(`- **${a}** : ${[...r].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, v]) => `${k} ${v}`).join(' ; ')}`);
  }
  L.push('', `Modules : ${MODULES.map((m) => `${m} ${MODULE_NAME[m]}`).join(', ')}.`);
  return L.join('\n') + '\n';
}

if (process.argv[1]?.endsWith('bilan.ts')) {
  const dir = process.env.V4_DIR ?? 'logs/v4';
  const out = process.env.GARDE_BILAN_OUT ?? join(dir, 'garde-bilan.md');
  writeFileSync(out, bilan(dir));
  console.log(`bilan GARDE : ${out}`);
}
