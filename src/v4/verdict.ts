/**
 * Plateforme v4 — verdict de validation sur TOUTES les journées disponibles (critères pré-enregistrés le 27/11).
 * ARGENT FICTIF. Aucune réussite ne déclenche quoi que ce soit en argent réel.
 *
 *   npx tsx src/v4/verdict.ts         (lit logs/v4/sessions-*.jsonl, logs/v4/rejeu/…, logs/v4/rejeu-delai/…)
 *
 * Unité statistique = la SESSION d'une heure (capital 10 SOL), jamais le trade isolé : les trades se chevauchent.
 */
import { NOUVELLES } from './strategies';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { env } from '../shared/env';
import { Rng } from '../shared/rng';

env.load();
const DIR = env.str('V4_DIR', 'logs/v4');
const OUT = env.str('V4_VERDICT_OUT', join(DIR, `verdict-${new Date().toISOString().slice(0, 10)}.md`));

/** Critères pré-enregistrés (plan du 27/11). */
export const CRITERIA = {
  minDays: 5,
  idealDays: 10,
  /** Une journée compte si elle a au moins ce nombre de sessions d'une heure. */
  minSessionsPerDay: 14,
  minTrades: 300,
  alpha: 0.001,
  costPerSidePct: 0.5,
  /** Pire recul du PnL cumulé d'une journée (comptes de recherche, 10 SOL) : pas au-delà de −3 % du capital. */
  maxDailyDrawdownPct: 3,
  /** Pertes sur rugs et ventes forcées ≤ 50 % des gains bruts. */
  maxRugForcedShareOfGains: 0.5,
  /** Reproductibilité : rejeu et live du même jour à moins de 0,5 point par session en moyenne, même signe. */
  maxReplayGapPt: 0.5,
};

interface S {
  day: string;
  label: string;
  id: string;
  role: string;
  pnlSol: number;
  pct: number;
  trades: number;
  witnessPct?: number[];
  pctCost: Record<string, number>;
  rugLossSol: number;
  forcedLossSol: number;
  grossWinSol?: number;
  rugs: number;
  forced: number;
  stop?: boolean;
  events?: string[];
}

function load(dir: string): S[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^sessions-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as S));
}

const mean = (x: number[]) => (x.length ? x.reduce((a, v) => a + v, 0) / x.length : Number.NaN);
const f2 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}` : 'n/a');
const ok = (b: boolean | undefined) => (b === undefined ? '—' : b ? '✅' : '❌');

/** Test de signe aléatoire sur les écarts par session + IC95 bootstrap (unités = sessions). */
export function sessionTest(diffs: number[], runs = 20_000, seed = 2711): { mean: number; p: number; ci: [number, number] } {
  const rng = new Rng(seed);
  const m = mean(diffs);
  let hit = 0;
  const boots: number[] = [];
  for (let r = 0; r < runs; r++) {
    let s = 0;
    let b = 0;
    for (const d of diffs) {
      s += rng.next() < 0.5 ? d : -d;
      b += diffs[Math.floor(rng.next() * diffs.length)] as number;
    }
    if (s / diffs.length >= m) hit++;
    boots.push(b / diffs.length);
  }
  boots.sort((a, b) => a - b);
  return { mean: m, p: (hit + 1) / (runs + 1), ci: [boots[Math.floor(0.025 * runs)] as number, boots[Math.floor(0.975 * runs)] as number] };
}

function main(): void {
  const live = load(DIR);
  const replay = load(join(DIR, 'rejeu'));
  const delay = load(join(DIR, 'rejeu-delai'));
  const L: string[] = [`# Verdict de validation — plateforme v4 (argent fictif) — ${new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}`, ''];
  const days = [...new Set(live.map((s) => s.day))].sort();
  L.push(`Journées lues : ${days.join(', ') || 'aucune'} (rejeu : ${[...new Set(replay.map((s) => s.day))].length}, rejeu +2 s : ${[...new Set(delay.map((s) => s.day))].length})`, '');
  L.push(
    `Critères pré-enregistrés : ≥ ${CRITERIA.minDays} journées complètes (idéal ${CRITERIA.idealDays}) · ≥ ${CRITERIA.minTrades} trades · PnL net > 0 · avantage sur les témoins, IC95 > 0 · p ≤ ${CRITERIA.alpha} (signe par session) · PnL > 0 avec +2 s · PnL > 0 avec +${CRITERIA.costPerSidePct} % par côté · pire journée ≥ −${CRITERIA.maxDailyDrawdownPct} % · rugs + ventes forcées ≤ ${CRITERIA.maxRugForcedShareOfGains * 100} % des gains · rejeu et live à < ${CRITERIA.maxReplayGapPt} pt par session.`,
    '',
  );
  L.push('| Stratégie | Rôle | Jours | Sessions | Trades | PnL net | Moy./session | Écart témoins (IC95) | p | +2 s | +0,5 %/côté | Pire journée | Rugs + forcées / gains | Rejeu − live | Validée |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  // V4_VERDICT_IDS=C,C+vendeurs,C-STRICT : n'affiche que ces stratégies (les archivées restent dans les journaux)
  const only = (process.env.V4_VERDICT_IDS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  // S1, S2, S3 (30/11 au soir) : toujours affichées quand une sélection est donnée (les planificateurs déjà lancés ne les listent pas)
  if (only.length) only.push(...NOUVELLES.map((d) => d.id));
  const ids = [...new Set(live.filter((s) => s.id !== 'PORTEFEUILLE').map((s) => s.id))].filter((id) => !only.length || only.includes(id));
  for (const id of ids) {
    const x = live.filter((s) => s.id === id);
    const fullDays = [...new Set(x.map((s) => s.day))].filter((d) => x.filter((s) => s.day === d).length >= CRITERIA.minSessionsPerDay);
    const trades = x.reduce((a, s) => a + s.trades, 0);
    const pnl = x.reduce((a, s) => a + s.pnlSol, 0);
    const diffs = x.filter((s) => s.witnessPct?.length).map((s) => s.pct - mean(s.witnessPct ?? []));
    const t = diffs.length ? sessionTest(diffs) : undefined;
    const d2 = delay.filter((s) => s.id === id);
    const delayPnl = d2.length ? d2.reduce((a, s) => a + s.pnlSol, 0) : undefined;
    const cost = x.reduce((a, s) => a + (s.pctCost?.[String(CRITERIA.costPerSidePct)] ?? Number.NaN), 0);
    let worstDay = 0;
    for (const d of new Set(x.map((s) => s.day))) {
      let c = 0;
      let pk = 0;
      for (const s of x.filter((q) => q.day === d).sort((a, b) => a.label.localeCompare(b.label))) {
        c += s.pct;
        pk = Math.max(pk, c);
        worstDay = Math.min(worstDay, c - pk);
      }
    }
    const gains = x.reduce((a, s) => a + (s.grossWinSol ?? 0), 0);
    const rf = -x.reduce((a, s) => a + s.rugLossSol + s.forcedLossSol, 0);
    const share = gains > 0 ? rf / gains : Number.POSITIVE_INFINITY;
    const r = replay.filter((s) => s.id === id);
    const common = x.filter((s) => r.some((q) => q.label === s.label));
    const gap = common.length ? mean(common.map((s) => (r.find((q) => q.label === s.label)?.pct ?? 0) - s.pct)) : undefined;
    const sameSign = common.length ? Math.sign(mean(common.map((s) => s.pct))) === Math.sign(mean(common.map((s) => r.find((q) => q.label === s.label)?.pct ?? 0))) : undefined;
    const checks = [
      fullDays.length >= CRITERIA.minDays,
      trades >= CRITERIA.minTrades,
      pnl > 0,
      t !== undefined && t.mean > 0 && t.ci[0] > 0,
      t !== undefined && t.p <= CRITERIA.alpha,
      delayPnl !== undefined && delayPnl > 0,
      cost > 0,
      worstDay >= -CRITERIA.maxDailyDrawdownPct,
      share <= CRITERIA.maxRugForcedShareOfGains,
      gap !== undefined && Math.abs(gap) <= CRITERIA.maxReplayGapPt && sameSign === true,
    ];
    L.push(
      `| **${id}** | ${x[0]?.role} | ${fullDays.length} ${ok(checks[0])} | ${x.length} | ${trades} ${ok(checks[1])} | ${f2(pnl)} SOL ${ok(checks[2])} | ${f2(mean(x.map((s) => s.pct)))} % | ${t ? `${f2(t.mean)} pt (${f2(t.ci[0])} ; ${f2(t.ci[1])})` : 'n/a'} ${ok(checks[3])} | ${t ? t.p.toFixed(4) : 'n/a'} ${ok(checks[4])} | ${delayPnl === undefined ? 'pas de rejeu' : `${f2(delayPnl)} SOL`} ${delayPnl === undefined ? '—' : ok(checks[5])} | ${f2(cost / Math.max(1, x.length))} %/session ${ok(checks[6])} | ${f2(worstDay)} % ${ok(checks[7])} | ${Number.isFinite(share) ? `${(share * 100).toFixed(0)} %` : 'n/a'} ${ok(checks[8])} | ${gap === undefined ? 'pas de rejeu' : `${f2(gap)} pt`} ${gap === undefined ? '—' : ok(checks[9])} | ${checks.every(Boolean) ? '✅ **validée**' : `❌ (${checks.filter(Boolean).length}/10)`} |`,
    );
  }
  const pf = live.filter((s) => s.id === 'PORTEFEUILLE');
  if (pf.length) {
    L.push('', '## Portefeuille commun (gestionnaire de risque)', '', '| Jour | Sessions | PnL net | Pire session | Stops de session | Remarques |', '|---|---|---|---|---|---|');
    for (const d of days) {
      const x = pf.filter((s) => s.day === d);
      L.push(`| ${d} | ${x.length} | ${f2(x.reduce((a, s) => a + s.pnlSol, 0))} SOL | ${f2(Math.min(...x.map((s) => s.pct)))} % | ${x.filter((s) => s.stop || (s.events ?? []).some((e) => e.startsWith('stop'))).length} | ${[...new Set(x.flatMap((s) => s.events ?? []).filter((e) => !e.startsWith('pause')))].join(' ; ') || '—'} |`);
    }
  }
  L.push(
    '',
    'Lecture : « Écart témoins » = rendement de la session − moyenne de ses 10 témoins du hasard (mêmes instants, même compte), en points de %. p = test de signe aléatoire sur ces écarts, une valeur par session (20 000 tirages). « Pire journée » = pire recul du PnL cumulé sur une journée, en % du capital de 10 SOL. Une stratégie n\'est « validée » que si les 10 critères passent ; même alors, rien ne passe automatiquement en argent réel.',
    '',
  );
  const text = L.join('\n');
  writeFileSync(OUT, text + '\n');
  console.log(text);
}

if (process.argv[1]?.endsWith('verdict.ts')) main();
