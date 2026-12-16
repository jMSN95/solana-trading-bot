/**
 * Étude hors ligne de V3 pump.fun (argent fictif, 25/11 soir) sur les données du 25/11 — journée de DÉVELOPPEMENT :
 *  - sorties « le créateur vend » : détectées à temps ? prix à la décision, slippage, PnL ;
 *  - V3 avec et sans cette sortie (mêmes données, même graine) : pertes évitées ou causées ;
 *  - entrées par tranche d'âge (10-20 s, 20-40 s, 40-60 s), tous les autres paramètres V3 inchangés ;
 *  - rendement AVANT frais (prix du flux) contre après frais, par version.
 *   V3LAB_FILES=a.jsonl,…  (défaut : fichiers events de la journée)   V3LAB_OUT=logs/lab-v3-2026-11-25.md
 */
import { writeFileSync } from 'node:fs';
import { makeChainClock } from './1-data/chain-clock';
import { ReplaySource } from './1-data/replay';
import { loadPaperConfig } from './5-execution/paper-executor';
import { dayFiles, tradingDay } from './shared/day-files';
import { env } from './shared/env';
import type { MarketEvent } from './types';
import { V3Engine, type V3Trade } from './v3/engine';
import { V3 } from './v3/params';

env.load();
if (!env.bool('DRY_RUN', true)) {
  console.error('DRY_RUN=false refusé : ce projet ne contient aucune exécution réelle.');
  process.exit(1);
}

async function loadEvents(file: string): Promise<MarketEvent[]> {
  const out: MarketEvent[] = [];
  const clock = makeChainClock();
  for await (const raw of new ReplaySource(file).events()) for (const e of clock ? clock.process(raw) : [raw]) out.push(e);
  for (const e of clock?.flush() ?? []) out.push(e);
  return out;
}

const d = tradingDay((k, x) => env.str(k, x));
const files = env.list('V3LAB_FILES').length ? env.list('V3LAB_FILES') : dayFiles('logs', 'events-', d.from, d.to, 1_000_000);
const OUT = env.str('V3LAB_OUT', 'logs/lab-v3-2026-11-25.md');
const versions: Array<{ id: string; label: string; make: () => V3Engine }> = [
  { id: 'V3', label: 'V3 tel que pré-enregistré', make: () => new V3Engine({ paper: { ...loadPaperConfig(), seed: 1 } }) },
  { id: 'V3-sans-créateur', label: 'V3 sans la sortie « le créateur vend »', make: () => new V3Engine({ paper: { ...loadPaperConfig(), seed: 1 }, exitOnCreatorSell: false }) },
  { id: 'âge 10-20 s', label: 'V3, entrée seulement entre 10 et 20 s', make: () => new V3Engine({ paper: { ...loadPaperConfig(), seed: 1 }, params: { ...V3, minAgeSec: 10, maxAgeSec: 20 } }) },
  { id: 'âge 20-40 s', label: 'V3, entrée seulement entre 20 et 40 s', make: () => new V3Engine({ paper: { ...loadPaperConfig(), seed: 1 }, params: { ...V3, minAgeSec: 20, maxAgeSec: 40 } }) },
  { id: 'âge 40-60 s', label: 'V3, entrée seulement entre 40 et 60 s', make: () => new V3Engine({ paper: { ...loadPaperConfig(), seed: 1 }, params: { ...V3, minAgeSec: 40, maxAgeSec: 60 } }) },
];

const trades = new Map<string, V3Trade[]>(versions.map((v) => [v.id, []]));
for (const f of files) {
  const events = await loadEvents(f);
  const engines = versions.map((v) => ({ id: v.id, e: v.make() }));
  for (const ev of events) for (const x of engines) await x.e.handle(ev);
  for (const x of engines) trades.get(x.id)?.push(...(await x.e.finish()).trades);
  console.log(`${f} : ${events.length} événements, V3 ${engines[0]?.e.trades.length ?? 0} trades`);
}

const f2 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}` : '—');
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : Number.NaN);
const md: string[] = [
  `# V3 pump.fun — étude du 25/11 (${files.length} h, journée de DÉVELOPPEMENT, rien n'est validé)`,
  '',
  'Mêmes données, même graine pour toutes les versions. « Avant frais » = PnL théorique au prix du flux (décision d\'achat → décisions de vente), sans frais, slippage ni délai. Frais pump.fun : 1,25 % par transaction (2,5 % l\'aller-retour) + priorité.',
  '',
  '| Version | Trades | Avant frais | Après frais | Coût moyen | PnL SOL | Gagnants | Profit factor |',
  '|---|---|---|---|---|---|---|---|',
];
for (const v of versions) {
  const t = trades.get(v.id) ?? [];
  const gross = mean(t.map((x) => x.theoreticalPnlPct));
  const net = mean(t.map((x) => x.pnlPct));
  const w = t.filter((x) => x.pnlSol > 0).reduce((a, x) => a + x.pnlSol, 0);
  const l = -t.filter((x) => x.pnlSol <= 0).reduce((a, x) => a + x.pnlSol, 0);
  md.push(`| **${v.id}** ${v.label} | ${t.length} | ${f2(gross)} % | ${f2(net)} % | ${f2(net - gross)} pt | ${f2(t.reduce((a, x) => a + x.pnlSol, 0))} | ${t.length ? ((t.filter((x) => x.pnlSol > 0).length / t.length) * 100).toFixed(0) : 0} % | ${l > 0 ? (w / l).toFixed(2) : '—'} |`);
}

// sorties « le créateur vend »
const base = trades.get('V3') ?? [];
const noCreator = trades.get('V3-sans-créateur') ?? [];
const cs = base.filter((t) => t.exitReason === 'le créateur vend');
md.push('', `## Sorties « le créateur vend » (${cs.length} trades sur ${base.length})`, '', '| Token | Tenu | Prix à la décision vs entrée | Slippage à la vente | Délai décision → vente | PnL V3 | Même token sans la sortie | Raison alors |', '|---|---|---|---|---|---|---|---|');
let avoided = 0;
let matched = 0;
for (const t of cs) {
  const s = t.sells[0];
  const chg = s ? (s.spotAtDecision / t.entrySpot - 1) * 100 : Number.NaN;
  const alt = noCreator.find((x) => x.mint === t.mint);
  if (alt) {
    matched++;
    avoided += alt.pnlPct - t.pnlPct;
  }
  md.push(`| ${t.symbol || t.mint.slice(0, 6)} | ${t.holdSec.toFixed(0)} s | ${f2(chg)} % | ${f2(s?.slippagePct ?? Number.NaN)} % | ${s ? (s.at - s.decidedAt).toFixed(0) : '—'} ms | ${f2(t.pnlPct)} % | ${alt ? `${f2(alt.pnlPct)} %` : 'pas acheté'} | ${alt?.exitReason ?? '—'} |`);
}
md.push(
  '',
  matched
    ? `Sur ces ${matched} tokens, sans la sortie créateur le PnL moyen aurait été de ${f2(avoided / matched)} pt ${avoided > 0 ? 'MEILLEUR' : 'PIRE'} (positif = la sortie a coûté, négatif = elle a évité des pertes).`
    : 'Aucun token comparable.',
  '',
  `Version sans sortie créateur, sur toute la journée : ${noCreator.length} trades, ${f2(mean(noCreator.map((x) => x.pnlPct)))} %/trade contre ${f2(mean(base.map((x) => x.pnlPct)))} % pour V3.`,
  '',
  "Rappel : 33 trades environ sur une journée ; ces chiffres orientent l'étude, ils ne prouvent rien.",
);
writeFileSync(OUT, md.join('\n') + '\n');
console.log(`rapport : ${OUT}`);
