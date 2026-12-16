/**
 * Banc d'essai PumpSwap HORS LIGNE (argent fictif, 25/11 soir) : variantes de la Règle A rejouées sur exactement
 * les mêmes données, le même carnet de pools, la même exécution simulée (délai, frais réels du pool, slippage,
 * tx ratées) et la même graine. Ce n'est PAS une validation : la journée du 25/11 sert ici de journée de
 * DÉVELOPPEMENT. Toute variante retenue devra être pré-enregistrée puis jugée sur de nouvelles journées.
 *
 * Données : sens des pools corrigé (WSOL en base), trous du flux gérés comme en live (ordres exécutés à leur heure
 * sur les dernières réserves connues, trades marqués), doublons écartés, swaps triés par slot.
 *   LAB_FILES=a.jsonl,b.jsonl (défaut : fichiers pumpswap de la journée DAY_FROM → DAY_TO)
 *   LAB_MINTS=logs/pool-mints.jsonl   LAB_RANDOM=20   LAB_OUT=logs/lab-pumpswap-2026-11-25
 */
import { writeFileSync } from 'node:fs';
import { logStream } from './shared/log-files';
import { createInterface } from 'node:readline';
import { orient, PoolMints } from './1-data/pool-mints';
import { spot, type Swap } from './2-parser/pumpswap';
import { QUALITY_FILTERS, ruleCPass, TickWindow, uniqueBuyers, type FilterCtx } from './3-strategy/pumpswap-filters';
import { chainMs, DATA_GAP_MS, ECO_EXEC, PoolBook, PumpSwapTrader, RULE_A, type PumpSwapRule, type PumpSwapTrade } from './3-strategy/pumpswap-momentum';
import { dayFiles, tradingDay } from './shared/day-files';
import { env } from './shared/env';
import { Rng } from './shared/rng';

env.load();
if (!env.bool('DRY_RUN', true)) {
  console.error('DRY_RUN=false refusé : ce projet ne contient aucune exécution réelle.');
  process.exit(1);
}

export interface Variant {
  id: string;
  family: string;
  label: string;
  rule: PumpSwapRule;
  minBuyers: number;
  filter?: (c: FilterCtx) => boolean;
  /** Signal ignoré si un trou du flux a eu lieu dans la fenêtre de 60 s (fenêtre incomplète). */
  strict?: boolean;
}

export function variants(): Variant[] {
  const v: Variant[] = [];
  for (const n of [0, 5, 8, 10, 12]) v.push({ id: n === 0 ? 'A' : `B${n}`, family: '1. acheteurs uniques (60 s)', label: n === 0 ? 'Règle A (aucun minimum)' : `≥ ${n} acheteurs`, rule: RULE_A, minBuyers: n });
  for (const f of QUALITY_FILTERS) v.push({ id: `B8+${f.id}`, family: '2. filtres un par un (sur B8)', label: f.label, rule: RULE_A, minBuyers: 8, filter: f.pass });
  v.push({ id: 'B8-sortieB', family: '3. sorties (sur B8)', label: 'SL −4 % / TP +8 % / 10 min', rule: { ...RULE_A, stopLossPct: 4, takeProfitPct: 8 }, minBuyers: 8 });
  v.push({ id: 'B8-sortieC', family: '3. sorties (sur B8)', label: 'SL −5 % / TP +12 % / 10 min', rule: { ...RULE_A, takeProfitPct: 12 }, minBuyers: 8 });
  v.push({ id: 'C', family: '0. anti-rug', label: 'Règle C (relatif 1 %, pool ≥ 15 min, ≥ 5 acheteurs, top ≤ 50 %)', rule: RULE_A, minBuyers: 0, filter: ruleCPass });
  v.push({ id: 'A-strict', family: '4. fenêtre complète', label: 'A, signal ignoré si trou du flux < 60 s', rule: RULE_A, minBuyers: 0, strict: true });
  v.push({ id: 'B8-strict', family: '4. fenêtre complète', label: 'B8, signal ignoré si trou du flux < 60 s', rule: RULE_A, minBuyers: 8, strict: true });
  return v;
}

interface Meta {
  hour: number;
  /** Journée (heure de Paris), pour le bootstrap par journée sur plusieurs jours. */
  day: string;
  liqSol: number;
}

interface Row extends PumpSwapTrade, Meta {
  exitLiqSol: number;
  feeBuySol: number;
  feeSellSol: number;
  networkSol: number;
  grossPct: number;
}

/** Décomposition des coûts d'un trade (frais du pool au taux réel de l'événement). */
export function costs(t: PumpSwapTrade, feeBps: number, positionSol: number, prioSol: number, rentSol: number): { feeBuySol: number; feeSellSol: number; networkSol: number; grossPct: number } {
  const f = feeBps / 10_000;
  const feeBuySol = positionSol * f;
  const sellNet = t.solOut + prioSol - rentSol; // SOL reçus du pool, frais de vente déjà déduits
  const feeSellSol = (sellNet / (1 - f)) * f;
  const networkSol = 2 * prioSol;
  const grossPct = ((t.pnlSol + feeBuySol + feeSellSol + networkSol) / t.solIn) * 100;
  return { feeBuySol, feeSellSol, networkSol, grossPct };
}

async function main(): Promise<void> {
  const d = tradingDay((k, x) => env.str(k, x));
  const files = env.list('LAB_FILES').length ? env.list('LAB_FILES') : dayFiles('logs', 'pumpswap-20', d.from, d.to, 100_000);
  const nRandom = env.num('LAB_RANDOM', 20);
  const out = env.str('LAB_OUT', 'logs/lab-pumpswap-2026-11-25');
  const exec = { ...ECO_EXEC, feedLagMs: env.num('FEED_SIM_LAG_MS', 400) };
  const V = variants();
  console.log(`${files.length} fichiers, ${V.length} variantes, ${nRandom} témoins par variante`);

  // 1. sens des pools (seuls les pools assez actifs pour être éligibles sont résolus)
  const mints = new PoolMints(env.str('RPC_URL', 'https://api.mainnet-beta.solana.com'), env.str('LAB_MINTS', 'logs/pool-mints.jsonl'));
  const count = new Map<string, number>();
  for (const f of files)
    for await (const line of createInterface({ input: logStream(f) })) {
      const m = /"pool":"([^"]+)"/.exec(line);
      if (m?.[1]) count.set(m[1], (count.get(m[1]) ?? 0) + 1);
    }
  const wanted = [...count].filter(([p, c]) => c >= RULE_A.minSwaps && !mints.map.has(p)).map(([p]) => p);
  if (wanted.length) await mints.resolveAll(wanted);
  console.log(`sens des pools : ${wanted.length} pools résolus par RPC, erreurs ${mints.errors + mints.timeouts}`);

  // 2. traders
  const book = new PoolBook();
  const win = new TickWindow(60_000);
  const meta = new Map<PumpSwapTrader, Map<string, Meta>>();
  const rows = new Map<string, Row[]>();
  const sink = (id: string, tr: () => PumpSwapTrader) => (t: PumpSwapTrade) => {
    const m = meta.get(tr())?.get(t.pool) ?? { hour: -1, day: '?', liqSol: 0 };
    (rows.get(id) ?? rows.set(id, []).get(id))?.push({ ...t, ...m, exitLiqSol: (book.get(t.pool)?.quote ?? 0) / 1e9, ...costs(t, book.feeTier(t.pool) ?? 30, exec.positionSol, exec.priorityFeeSol, exec.ataRentSol) });
  };
  const main: PumpSwapTrader[] = [];
  const rand: PumpSwapTrader[][] = [];
  V.forEach((v, i) => {
    let me: PumpSwapTrader;
    me = new PumpSwapTrader(v.id, book, v.rule, exec, 7, sink(v.id, () => me));
    main.push(me);
    meta.set(me, new Map());
    rand.push(Array.from({ length: nRandom }, (_, k) => new PumpSwapTrader(`${v.id}#${k}`, book, v.rule, exec, 1000 + 100 * i + k)));
  });
  const rng = new Rng(2026);
  // index des témoins par pool détenu (sinon 400 traders × 7 M swaps)
  const byPool = new Map<string, Set<PumpSwapTrader>>();
  const held = new Map<PumpSwapTrader, Set<string>>();
  const busy = new Set<PumpSwapTrader>();
  const refresh = (t: PumpSwapTrader) => {
    for (const p of held.get(t) ?? []) byPool.get(p)?.delete(t);
    const h = t.holding();
    held.set(t, h);
    if (h.size) busy.add(t);
    else busy.delete(t);
    for (const p of h) (byPool.get(p) ?? byPool.set(p, new Set()).get(p))?.add(t);
  };

  const firstSeen = new Map<string, number>();
  let lastGap = -Infinity;
  let gaps = 0;
  let dups = 0;
  let swaps = 0;
  let lastTick = 0;
  let lastPrune = 0;
  let hourAnchor = { tc: 0, chainTs: 0 };
  for (const f of files) {
    const seen = new Set<string>();
    const list: Swap[] = [];
    for await (const line of createInterface({ input: logStream(f) })) {
      try {
        const e = JSON.parse(line) as Swap & { ts: number };
        if (typeof e.slot !== 'number' || !e.slot || typeof e.pool !== 'string') continue;
        const key = `${e.sig}|${e.pool}|${e.base}|${e.quote}|${e.isBuy}`;
        if (seen.has(key)) {
          dups++;
          continue;
        }
        seen.add(key);
        const o = mints.map.get(e.pool);
        if (o === undefined) continue; // pool jamais éligible (< 50 swaps) ou sens inconnu
        const s = orient({ ...e, receivedAt: e.ts }, o);
        if (s) list.push(s);
      } catch {
        /* ligne tronquée */
      }
    }
    list.sort((a, b) => a.slot - b.slot || a.receivedAt - b.receivedAt);
    for (const s of list) {
      const prev = book.now;
      if (prev > 0 && chainMs(s) - prev > DATA_GAP_MS) {
        gaps++;
        lastGap = chainMs(s);
        for (const t of main) t.onGap(prev);
        for (const t of [...busy]) {
          t.onGap(prev);
          refresh(t);
        }
      }
      if (!book.apply(s)) continue;
      swaps++;
      const now = book.now;
      if (s.chainTs > 0 && now - hourAnchor.tc > 60_000) hourAnchor = { tc: now, chainTs: s.chainTs };
      if (!firstSeen.has(s.pool)) firstSeen.set(s.pool, now);
      const st = book.get(s.pool);
      if (st) win.add(s.pool, { tc: now, isBuy: s.isBuy, sol: s.quote / 1e9, user: s.user, px: spot(st.base, st.quote), quoteSol: st.quote / 1e9 });
      const sigA = book.eligible(s.pool, RULE_A) && book.netBuySol(s.pool, RULE_A.windowMs) > RULE_A.netBuySol;
      if (sigA && st) {
        const w = win.get(s.pool, now);
        const ub = uniqueBuyers(w);
        const ctx: FilterCtx = { now, w, base: st.base, quote: st.quote, positionSol: exec.positionSol, poolAgeMs: now - (firstSeen.get(s.pool) ?? now), netSol: book.netBuySol(s.pool, RULE_A.windowMs) };
        const wall = hourAnchor.chainTs + (now - hourAnchor.tc);
        const paris = new Date(wall + 3_600_000); // heure de Paris (UTC+1 en novembre)
        const hour = paris.getUTCHours();
        const day = paris.toISOString().slice(0, 10);
        let eligiblePools: string[] | undefined;
        V.forEach((v, i) => {
          const me = main[i];
          if (!me || ub < v.minBuyers || (v.filter && !v.filter(ctx)) || (v.strict && now - lastGap < 60_000)) return;
          if (!me.canEnter(s.pool, now)) return;
          me.enter(s.pool, now);
          meta.get(me)?.set(s.pool, { hour, day, liqSol: st.quote / 1e9 });
          eligiblePools ??= [...book.pools.keys()].filter((k) => book.eligible(k, RULE_A));
          for (const r of rand[i] ?? []) {
            const free = eligiblePools.filter((k) => r.canEnter(k, now));
            if (free.length) {
              r.enter(rng.pick(free), now);
              refresh(r);
            }
          }
        });
      }
      for (const t of main) t.onSwap(s);
      for (const t of [...(byPool.get(s.pool) ?? [])]) {
        t.onSwap(s);
        refresh(t);
      }
      if (now - lastTick >= 1000) {
        lastTick = now;
        for (const t of [...busy]) {
          t.onSwap(undefined);
          refresh(t);
        }
      }
      if (now - lastPrune > 60_000) {
        lastPrune = now;
        const keep = new Set<string>([...main.flatMap((t) => [...t.holding()]), ...[...held.values()].flatMap((h) => [...h])]);
        book.prune(keep);
        win.forget((k) => book.pools.has(k));
      }
    }
    console.log(`${f} : ${list.length} swaps orientés`);
  }
  for (const t of [...main, ...rand.flat()]) t.closeAll();

  // 3. rapport
  const f2 = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : Number.NaN);
  const median = (a: number[]) => {
    const s = [...a].sort((x, y) => x - y);
    return s.length ? (s[Math.floor((s.length - 1) / 2)]! + s[Math.ceil((s.length - 1) / 2)]!) / 2 : Number.NaN;
  };
  const brng = new Rng(99);
  /**
   * IC 95 % de la moyenne par bootstrap PAR GROUPE de trades corrélés : par journée s'il y a ≥ 3 journées
   * (validation multi-jours), sinon par heure.
   */
  const byDay = new Set([...rows.values()].flat().map((t) => t.day)).size >= 3;
  const hourBoot = (r: Row[]): [number, number] => {
    const by = new Map<string, number[]>();
    for (const t of r) {
      const k = byDay ? t.day : `${t.day} ${t.hour}`;
      (by.get(k) ?? by.set(k, []).get(k))?.push(t.pnlPct);
    }
    const groups = [...by.values()];
    if (groups.length < 3) return [Number.NaN, Number.NaN];
    const ms: number[] = [];
    for (let k = 0; k < 2000; k++) {
      const pick: number[] = [];
      for (let j = 0; j < groups.length; j++) pick.push(...(groups[brng.int(0, groups.length - 1)] ?? []));
      ms.push(mean(pick));
    }
    ms.sort((a, b) => a - b);
    return [ms[50] ?? Number.NaN, ms[1949] ?? Number.NaN];
  };
  const maxDD = (r: Row[]) => {
    let eq = 0;
    let peak = 0;
    let dd = 0;
    for (const t of [...r].sort((a, b) => a.exitTc - b.exitTc)) {
      eq += t.pnlSol;
      peak = Math.max(peak, eq);
      dd = Math.min(dd, eq - peak);
    }
    return dd;
  };
  const md: string[] = [
    `# Banc d'essai PumpSwap — ${files.length} h de données du 25/11 (journée de DÉVELOPPEMENT, pas de validation)`,
    '',
    `Même carnet de pools, même exécution simulée (délai ~1,2 s, frais réels du pool lus dans chaque swap, slippage, 5 % de tx ratées), graine 7 pour toutes les variantes. ${swaps} swaps orientés, ${gaps} trous du flux > 5 s, ${dups} doublons écartés. p = part des ${nRandom} témoins aléatoires (mêmes instants, pool éligible au hasard, mêmes sorties) qui font au moins aussi bien. IC95 = bootstrap ${byDay ? 'par journée' : 'par heure'}.`,
    '',
  ];
  const summary: Record<string, unknown>[] = [];
  let family = '';
  V.forEach((v, i) => {
    const r = rows.get(v.id) ?? [];
    const pct = r.map((t) => t.pnlPct);
    const wins = r.filter((t) => t.pnlSol > 0).reduce((a, t) => a + t.pnlSol, 0);
    const losses = -r.filter((t) => t.pnlSol <= 0).reduce((a, t) => a + t.pnlSol, 0);
    const m = mean(pct);
    const rm = (rand[i] ?? []).filter((t) => t.trades.length).map((t) => mean(t.trades.map((x) => x.pnlPct)));
    const p = rm.length ? rm.filter((x) => x >= m).length / rm.length : Number.NaN;
    const [lo, hi] = hourBoot(r);
    const hours = new Map<number, number[]>();
    for (const t of r) (hours.get(t.hour) ?? hours.set(t.hour, []).get(t.hour))?.push(t.pnlPct);
    const am = r.filter((t) => t.hour < 8).map((t) => t.pnlPct);
    const pm = r.filter((t) => t.hour >= 8).map((t) => t.pnlPct);
    const clean = r.filter((t) => !t.dataGap).map((t) => t.pnlPct);
    const s = {
      id: v.id,
      family: v.family,
      label: v.label,
      trades: r.length,
      meanPct: m,
      medianPct: median(pct),
      pnlSol: r.reduce((a, t) => a + t.pnlSol, 0),
      profitFactor: losses > 0 ? wins / losses : Number.POSITIVE_INFINITY,
      winRatePct: r.length ? (r.filter((t) => t.pnlSol > 0).length / r.length) * 100 : 0,
      maxDdSol: maxDD(r),
      ci: [lo, hi],
      p,
      randomMeanPct: mean(rm),
      hoursPositive: [...hours.values()].filter((h) => mean(h) > 0).length,
      hours: hours.size,
      amPct: mean(am),
      amN: am.length,
      pmPct: mean(pm),
      pmN: pm.length,
      cleanPct: mean(clean),
      cleanN: clean.length,
      rugs: r.filter((t) => t.pnlPct < -90).length,
      grossPct: mean(r.map((t) => t.grossPct)),
      feeBuySol: mean(r.map((t) => t.feeBuySol)),
      feeSellSol: mean(r.map((t) => t.feeSellSol)),
      networkSol: mean(r.map((t) => t.networkSol)),
      entrySlipPct: mean(r.map((t) => t.entrySlippagePct)),
      byLiq: [
        [10, 50],
        [50, 200],
        [200, 1000],
        [1000, Infinity],
      ].map(([a, b]) => {
        const x = r.filter((t) => t.liqSol >= (a ?? 0) && t.liqSol < (b ?? Infinity)).map((t) => t.pnlPct);
        return { range: `${a}-${b === Infinity ? '∞' : b} SOL`, n: x.length, meanPct: mean(x) };
      }),
      byHour: [...hours].sort((a, b) => a[0] - b[0]).map(([h, x]) => ({ h, n: x.length, meanPct: mean(x) })),
    };
    summary.push(s);
    if (v.family !== family) {
      family = v.family;
      md.push(`## ${family}`, '', '| Variante | Trades | Moy. | Méd. | IC95 (heures) | PnL SOL | PF | Gagn. | DD max | Hasard | p | Heures + | 00-08h | 08-16h | Sans trou | Rugs |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    }
    md.push(
      `| **${v.id}** ${v.label} | ${s.trades} | ${f2(m)} % | ${f2(s.medianPct)} % | ${f2(lo)} ; ${f2(hi)} | ${f2(s.pnlSol)} | ${s.profitFactor.toFixed(2)} | ${s.winRatePct.toFixed(0)} % | ${s.maxDdSol.toFixed(2)} | ${f2(s.randomMeanPct)} % | ${p.toFixed(2)} | ${s.hoursPositive}/${s.hours} | ${f2(s.amPct)} % (${s.amN}) | ${f2(s.pmPct)} % (${s.pmN}) | ${f2(s.cleanPct)} % (${s.cleanN}) | ${s.rugs} |`,
    );
  });
  // risques extrêmes et comparaison trade par trade avec A (même pool, entrée à ± 5 s)
  const rowsA = rows.get('A') ?? [];
  const same = (x: Row, y: Row) => x.pool === y.pool && Math.abs(x.entryTc - y.entryTc) <= 5_000;
  md.push('', '## Pertes extrêmes, rugs et latence', '', 'Prix de sortie = vente simulée de NOS tokens dans le pool (réserves au moment de l\'exécution, frais déduits), pas le dernier prix affiché. « Évités » / « rejetés » : trades de A (même pool, entrée à ± 5 s) que la variante n\'a pas pris.', '', '| Variante | Trades | Pertes ≥ 50 % | Rugs (≤ −90 %) | Taux de rug | Délai moyen décision → exécution | Rugs de A évités | Bons trades de A rejetés | Réserve SOL à la sortie des rugs (médiane) |', '|---|---|---|---|---|---|---|---|---|');
  for (const v of V) {
    const r = rows.get(v.id) ?? [];
    const rugs = r.filter((t) => t.pnlPct <= -90);
    const missed = v.id === 'A' ? [] : rowsA.filter((a) => !r.some((x) => same(x, a)));
    const ex = rugs.map((t) => t.exitLiqSol).sort((a, b) => a - b);
    md.push(`| ${v.id} | ${r.length} | ${r.filter((t) => t.pnlPct <= -50).length} | ${rugs.length} | ${r.length ? ((rugs.length / r.length) * 100).toFixed(1) : '0'} % | ${mean(r.map((t) => t.delayMs)).toFixed(0)} ms | ${v.id === 'A' ? '—' : `${missed.filter((a) => a.pnlPct <= -90).length}/${rowsA.filter((a) => a.pnlPct <= -90).length}`} | ${v.id === 'A' ? '—' : `${missed.filter((a) => a.pnlSol > 0).length}/${rowsA.filter((a) => a.pnlSol > 0).length}`} | ${ex.length ? `${(ex[Math.floor(ex.length / 2)] ?? 0).toFixed(3)} SOL` : '—'} |`);
  }
  for (const id of ['A', 'C']) {
    const rugs = (rows.get(id) ?? []).filter((t) => t.pnlPct <= -50);
    md.push('', `### Détail des pertes ≥ 50 % — ${id}`, '', '| Pool | Heure | Réserve SOL à l\'entrée | Réserve SOL à la sortie | Tenu | Raison | PnL |', '|---|---|---|---|---|---|---|');
    for (const t of rugs) md.push(`| ${t.pool.slice(0, 8)}… | ${t.hour}h | ${t.liqSol.toFixed(1)} | ${t.exitLiqSol.toFixed(3)} | ${((t.exitTc - t.entryTc) / 1000).toFixed(0)} s | ${t.reason} | ${f2(t.pnlPct)} % |`);
  }
  md.push('', '## Coûts moyens par trade (mise 0,25 SOL)', '', '| Variante | PnL avant frais | PnL après frais | Frais achat | Frais vente | Réseau + priorité | Slippage d\'achat |', '|---|---|---|---|---|---|---|');
  for (const s of summary as Array<{ id: string; grossPct: number; meanPct: number; feeBuySol: number; feeSellSol: number; networkSol: number; entrySlipPct: number }>)
    md.push(`| ${s.id} | ${f2(s.grossPct)} % | ${f2(s.meanPct)} % | ${s.feeBuySol.toFixed(5)} SOL | ${s.feeSellSol.toFixed(5)} SOL | ${s.networkSol.toFixed(5)} SOL | ${f2(s.entrySlipPct)} % |`);
  md.push('', '## Par tranche de liquidité (réserve SOL à la décision)', '', '| Variante | 10-50 SOL | 50-200 | 200-1000 | > 1000 |', '|---|---|---|---|---|');
  for (const s of summary as Array<{ id: string; byLiq: Array<{ n: number; meanPct: number }> }>) md.push(`| ${s.id} | ${s.byLiq.map((b) => (b.n ? `${f2(b.meanPct)} % (${b.n})` : '—')).join(' | ')} |`);
  const hrs = [...new Set((summary as Array<{ byHour: Array<{ h: number }> }>).flatMap((s) => s.byHour.map((b) => b.h)))].sort((a, b) => a - b);
  md.push('', '## Par heure (moyenne par trade)', '', `| Variante | ${hrs.map((h) => `${h}h`).join(' | ')} |`, `|---|${hrs.map(() => '---').join('|')}|`);
  for (const s of summary as Array<{ id: string; byHour: Array<{ h: number; n: number; meanPct: number }> }>)
    md.push(`| ${s.id} | ${hrs.map((h) => { const b = s.byHour.find((x) => x.h === h); return b ? f2(b.meanPct) : '—'; }).join(' | ')} |`);
  md.push('', "Rappel : 20 variantes testées sur une seule journée ⇒ la meilleure l'est en partie par chance. Rien ici n'est validé.");
  writeFileSync(`${out}.md`, md.join('\n') + '\n');
  writeFileSync(`${out}.json`, JSON.stringify(summary, null, 1));
  console.log(`rapport : ${out}.md`);
}

if (process.argv[1]?.endsWith('pumpswap-lab.ts')) await main();
