import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { after, type Swap } from '../src/2-parser/pumpswap';
import { PoolBook } from '../src/3-strategy/pumpswap-momentum';
import type { ETrade } from '../src/bot-e/trader';
import { bilan } from '../src/v4/garde/bilan';
import { maxSizeByImpact, sizeFor, type SizingInput } from '../src/v4/garde/capital';
import { allOff, allOn, GARDE, variantsFromEnv } from '../src/v4/garde/config';
import { Reliability } from '../src/v4/garde/fiabilite';
import { GardeMemory } from '../src/v4/garde/memory';
import { CircuitBreaker, LossGuard, newGuardState, volatilityStopPct } from '../src/v4/garde/protection';
import { diagnose, netBreakdown, riskStats, suggestions } from '../src/v4/garde/rendement';
import { organicScore, qualityScore, rugLevel, rugScore } from '../src/v4/garde/scores';
import { type ExitCtx, exitDecision } from '../src/v4/garde/sorties';
import { Market } from '../src/v4/market';
import { Platform } from '../src/v4/platform';
import { catalogue } from '../src/v4/strategies';

interface St {
  base: number;
  quote: number;
}

function mk(pool: string, slot: number, isBuy: boolean, sol: number, st: St, user: string, sig?: string): Swap {
  const quote = sol * 1e9;
  const base = isBuy ? (st.base * quote) / (st.quote + quote) : (st.base * quote) / (st.quote - quote);
  const chainTs = slot * 400;
  return { isBuy, pool, user, base, quote, poolBase: st.base, poolQuote: st.quote, feeBps: 30, chainTs, slot, receivedAt: chainTs + 500, ...(sig ? { sig } : {}) };
}
function swap(book: PoolBook, p: Platform, pool: string, slot: number, isBuy: boolean, sol: number, st: St, user: string): void {
  const s = mk(pool, slot, isBuy, sol, st, user);
  const a = after(s);
  st.base = a.base;
  st.quote = a.quote;
  if (book.apply(s)) p.onSwap(s, book.now);
}
function pump(book: PoolBook, p: Platform, pool: string, slot0: number): { st: St; slot: number } {
  const st = { base: 1e15, quote: 200e9 };
  let slot = slot0;
  for (let i = 0; i < 61; i++) swap(book, p, pool, (slot += 40), i % 2 === 0, 0.05, st, `calme-${i % 3}`);
  for (let i = 0; i < 9; i++) swap(book, p, pool, (slot += 3), true, 0.7, st, `acheteur-${pool}-${i}`);
  return { st, slot };
}
const officielles = () => catalogue().filter((d) => ['C', 'C+vendeurs', 'C-STRICT'].includes(d.id));
const garde = (rows: Array<Record<string, unknown>> = [], trades: ETrade[] = []) => ({
  variants: [
    { name: 'GARDE', modules: allOn() },
    { name: 'GARDE[aucun]', modules: allOff() },
  ],
  journal: (r: Record<string, unknown>) => rows.push(r),
  onTrade: (t: ETrade) => trades.push(t),
});

// ─────────────────────────── non-régression ───────────────────────────
test('garde : absente ou présente, les comptes existants (recherche, témoins, portefeuille) font EXACTEMENT les mêmes trades', () => {
  const run = (withGarde: boolean) => {
    const book = new PoolBook();
    const p = new Platform(book, { seed: 31, defs: officielles(), ...(withGarde ? { garde: garde() } : {}) });
    for (let k = 0; k < 4; k++) {
      const { st, slot } = pump(book, p, `G${k}`, 1000 + k * 4000);
      for (let i = 0; i < 40; i++) swap(book, p, `G${k}`, slot + 10 * (i + 1), i % 3 !== 0, 0.3, st, `suite-${i % 5}`);
    }
    p.finish();
    const sig = JSON.stringify([...p.accounts.map((a) => [a.name, a.trades.map((t) => [t.pool, t.pnlSol, t.reasons]), a.balance])]);
    return { sig, p };
  };
  const a = run(false);
  const b = run(true);
  assert.equal(a.sig, b.sig);
  assert.equal(a.p.garde, undefined, 'sans option : aucun objet GARDE');
  assert.ok(b.p.garde);
  assert.ok(!b.p.accounts.some((x) => x.name.startsWith('GARDE')), 'les comptes GARDE ne sont pas dans la liste des comptes existants (rapports inchangés)');
});

test('garde : variantsFromEnv — off par défaut, on, variantes, modules choisis, valeurs invalides refusées', () => {
  const save = { ...process.env };
  try {
    delete process.env.V4_GARDE;
    assert.deepEqual(variantsFromEnv(), []);
    process.env.V4_GARDE = 'on';
    assert.deepEqual(variantsFromEnv().map((v) => v.name), ['GARDE', 'GARDE[aucun]']);
    process.env.V4_GARDE = 'variantes';
    assert.equal(variantsFromEnv().length, 10);
    process.env.V4_GARDE = 'on';
    process.env.GARDE_MODULES = 'M1,M5';
    const g = variantsFromEnv()[0];
    assert.ok(g?.modules.M1 && g.modules.M5 && !g.modules.M4);
    process.env.GARDE_MODULES = 'M9';
    assert.throws(() => variantsFromEnv());
    process.env.V4_GARDE = 'oui';
    assert.throws(() => variantsFromEnv());
  } finally {
    process.env = save;
  }
});

// ─────────────────────────── intégration ───────────────────────────
test('garde : sur une poussée d’achats, GARDE[aucun] entre à la mise de base ; GARDE journalise scores et facteurs ou la raison du refus', () => {
  const book = new PoolBook();
  const rows: Array<Record<string, unknown>> = [];
  const p = new Platform(book, { seed: 32, defs: officielles(), garde: garde(rows) });
  pump(book, p, 'P1', 1000);
  const g = p.garde;
  assert.ok(g);
  const base = g.accounts.find((a) => a.v.name === 'GARDE[aucun]');
  const full = g.accounts.find((a) => a.v.name === 'GARDE');
  assert.ok(base && full);
  assert.equal(base.acct.orders.length + base.acct.open.size, 1);
  const o = base.acct.orders[0] ?? [...base.acct.open.values()][0];
  assert.ok(Math.abs((o?.size ?? 0) - 0.2) < 1e-12, 'sans M4 : 2 % de 10 SOL');
  assert.equal(rows[0]?.type, 'séance');
  assert.match(String(rows[0]?.rappel), /stop-loss ne garantit pas/);
  const engagedFull = full.acct.orders.length + full.acct.open.size;
  if (engagedFull) assert.ok(rows.some((r) => r.type === 'entrée' && r.compte === 'GARDE' && typeof (r.scores as Record<string, number>).rug === 'number'));
  else assert.ok(Object.keys(full.vetos).length > 0, 'refus compté avec sa raison');
  // pas de renfort : un second signal sur le même pool est refusé
  const d = g.decide(base, 'P1', 'C', book.now, 1);
  assert.equal(d.ok, false);
  assert.match(d.ok ? '' : d.why, /moyenne à la baisse/);
});

test('garde : fin de séance — trades dans leur propre journal, état et mémoire écrits, bilan lisible', () => {
  const dir = mkdtempSync(join(tmpdir(), 'garde-'));
  const trades: ETrade[] = [];
  const book = new PoolBook();
  const p = new Platform(book, { seed: 33, defs: officielles(), garde: { ...garde([], trades), day: '2026-12-01', label: 's', stateFile: join(dir, 'garde-etat-2026-12-01.json'), memoryFile: join(dir, 'garde-memoire.json'), sessionsFile: join(dir, 'garde-sessions-2026-12-01.jsonl') } });
  const { st, slot } = pump(book, p, 'P1', 1000);
  for (let i = 0; i < 30; i++) swap(book, p, 'P1', slot + 20 * (i + 1), i % 2 === 0, 0.4, st, `x-${i % 4}`);
  p.finish();
  assert.ok(trades.length >= 1);
  writeFileSync(join(dir, 'garde-trades-2026-12-01.jsonl'), trades.map((t) => JSON.stringify({ ...t, session: 's' })).join('\n'));
  const state = JSON.parse(readFileSync(join(dir, 'garde-etat-2026-12-01.json'), 'utf8')) as Record<string, { realized: number }>;
  assert.ok('GARDE[aucun]' in state);
  assert.ok(readFileSync(join(dir, 'garde-sessions-2026-12-01.jsonl'), 'utf8').includes('"compte":"GARDE[aucun]"'));
  const md = bilan(dir);
  assert.match(md, /GARDE\[aucun\]/);
  assert.match(md, /Du brut au net/);
});

// ─────────────────────────── M1 / M7 : retrait de liquidité ───────────────────────────
test('garde M1/M7 : un retrait de liquidité (√k en baisse) est vu, monte le score de rug et bloque l’entrée', () => {
  const book = new PoolBook();
  const m = new Market(book);
  const mem = new GardeMemory(book, m);
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  const feed = (s: Swap) => {
    if (book.apply(s)) {
      m.add(s, book.now);
      mem.onSwap(s, book.now);
    }
  };
  for (let i = 0; i < 20; i++) {
    const s = mk('R', (slot += 10), i % 2 === 0, 0.1, st, `u${i % 4}`);
    const a = after(s);
    st.base = a.base;
    st.quote = a.quote;
    feed(s);
  }
  // le créateur retire 40 % de la liquidité (base et cotation) entre deux swaps
  st.base *= 0.6;
  st.quote *= 0.6;
  feed(mk('R', (slot += 10), true, 0.1, st, 'u9'));
  const wd = mem.pools.get('R')?.liq.filter((e) => e.kind === 'retrait') ?? [];
  assert.equal(wd.length, 1);
  assert.ok(Math.abs((wd[0]?.ratio ?? 0) - 0.6) < 0.01);
  const r = rugScore(mem, m, 'R', book.now);
  assert.ok(r.score >= 60, `score ${r.score}`);
  assert.equal(rugLevel(r.score), r.score >= 80 ? 'critique' : 'élevé');
  const q = qualityScore(mem, m, 'R', book.now, 0.2, { rug: r.score, wallet: 80, organic: 80 });
  assert.equal(q.block, 'retrait de liquidité récent');
  assert.equal(mem.pools.get('R')?.collapsed, true, 'retrait ≥ 30 % = pool effondré');
  assert.equal(mem.collapses.length, 0, 'pool suivi depuis < 15 min : ne compte pas comme signal de marché dangereux');
});

test('garde M1 : une grosse liquidité ne retire aucun point de risque ; données on-chain inconnues ≠ sûr', () => {
  const book = new PoolBook();
  const m = new Market(book);
  const mem = new GardeMemory(book, m);
  const st = { base: 1e15, quote: 5000e9 };
  const s = mk('BIG', 1000, true, 1, st, 'a');
  book.apply(s);
  m.add(s, book.now);
  mem.onSwap(s, book.now);
  const r = rugScore(mem, m, 'BIG', book.now);
  assert.equal(r.parts.onchainInconnu, GARDE.rug.unknownPenalty);
  assert.ok(Object.values(r.parts).every((x) => x >= 0));
  mem.ingestProbe('BIG', { creator: 'Cre', creatorIsProgram: false, freezeAuthority: 'X', mintAuthority: null });
  const r2 = rugScore(mem, m, 'BIG', book.now);
  assert.equal(r2.parts.autoriteGel, 20);
  assert.equal(r2.parts.poolCreeParPortefeuille, 10);
});

// ─────────────────────────── M2 : prudence ───────────────────────────
test('garde M2 : un seul indice ne rend jamais un portefeuille suspect ; deux familles indépendantes, oui', () => {
  const book = new PoolBook();
  const mem = new GardeMemory(book, new Market(book));
  mem.wallets.set('w1', [[100, 'clusterBuy']]);
  assert.equal(mem.isSuspect('w1', 1000), false, 'timing seul');
  mem.wallets.set('w2', [[100, 'clusterBuy'], [200, 'clusterBuy']]);
  assert.equal(mem.isSuspect('w2', 1000), false, 'même famille deux fois');
  mem.wallets.set('w3', [[100, 'clusterBuy'], [200, 'syncSell']]);
  assert.equal(mem.isSuspect('w3', 1000), true, 'timing + ventes synchronisées');
  mem.wallets.set('w4', [[100, 'syncSell'], [200, 'soldBeforeDump']]);
  assert.equal(mem.isSuspect('w4', 1000), false, 'un seul effondrement ne compte pas comme historique');
  mem.wallets.set('w5', [[100, 'syncSell'], [200, 'soldBeforeDump'], [300, 'soldBeforeDump']]);
  assert.equal(mem.isSuspect('w5', 1000), true);
  assert.equal(mem.isSuspect('w5', 250), false, 'aucun indice postérieur à « maintenant » n’est vu (pas de regard vers le futur)');
});

// ─────────────────────────── M3 ───────────────────────────
test('garde M3 : allers-retours d’un même groupe = wash trading, score bas ; acheteurs indépendants = score haut', () => {
  const mkMarket = (users: (i: number) => string, sideOf: (i: number) => boolean) => {
    const book = new PoolBook();
    const m = new Market(book);
    const st = { base: 1e15, quote: 200e9 };
    for (let i = 0; i < 30; i++) {
      const s = mk('W', 1000 + i * 5, sideOf(i), 0.5, st, users(i));
      const a = after(s);
      st.base = a.base;
      st.quote = a.quote;
      if (book.apply(s)) m.add(s, book.now);
    }
    return organicScore(m, 'W', book.now);
  };
  const wash = mkMarket((i) => `w${i % 2}`, (i) => i % 4 < 2);
  const organic = mkMarket((i) => `indep-${i}`, (i) => i % 4 !== 0);
  assert.equal(wash.wash, true);
  assert.ok(wash.score < 50, `wash ${wash.score}`);
  assert.ok(organic.score > 70, `organique ${organic.score}`);
});

// ─────────────────────────── M4 ───────────────────────────
const sizing = (o: Partial<SizingInput> = {}): SizingInput => ({ capital: 10, balance: 10, exposure: 0, correlatedExposure: 0, quality: 90, rug: 10, wallet: 90, organic: 90, volPct: 0.5, roundTripLossPct: 0.8, maxSizeByImpact: 5, slPct: 5, lossRun: 0, dangerous: false, recentPnls: [], dayFactor: 1, ...o });

test('garde M4 : mise adaptative et plafonds (position 5 %, exposition 60 %, réserve 25 %, corrélés 15 %)', () => {
  const ok = sizeFor(sizing(), allOn());
  assert.ok(ok.size > 0.2 && ok.size <= 0.25 + 1e-12, `tout au vert : hausse encadrée ${ok.size}`);
  assert.ok(Math.abs(sizeFor(sizing({ quality: 20, wallet: 0 }), allOff()).size - 0.2) < 1e-12, 'sans module : mise fixe de base');
  assert.ok(sizeFor(sizing({ rug: 45 }), allOn()).size <= 0.1 + 1e-12, 'rug intermédiaire : ÷ 2');
  assert.ok(sizeFor(sizing({ lossRun: 2 }), allOn()).size <= 0.1 + 1e-12, '2 pertes de suite : ÷ 2');
  assert.ok(sizeFor(sizing({ dangerous: true }), allOn()).size <= 0.1 + 1e-12, 'marché dangereux : ÷ 2');
  assert.ok(Math.abs(sizeFor(sizing({ exposure: 5.9 }), allOn()).size - 0.1) < 1e-9, 'exposition plafonnée à 60 %');
  assert.ok(Math.abs(sizeFor(sizing({ balance: 2.6 }), allOn()).size - 0.1) < 1e-9, 'réserve liquide ≥ 25 %');
  assert.ok(Math.abs(sizeFor(sizing({ correlatedExposure: 1.45 }), allOn()).size - 0.05) < 1e-9, 'corrélés ≤ 15 %');
  const no = sizeFor(sizing({ exposure: 6 }), allOn());
  assert.equal(no.size, 0);
  assert.match(String(no.refused), /exposition/);
  assert.ok(Math.abs(sizeFor(sizing({ maxSizeByImpact: 0.07 }), allOn()).size - 0.07) < 1e-12, 'liquidité réelle exécutable');
  assert.ok(Math.abs(maxSizeByImpact((x) => x * 2, 1, 5) - 0.5) < 1e-6);
});

// ─────────────────────────── M5 ───────────────────────────
test('garde M5 : stop selon la volatilité, borné', () => {
  assert.equal(volatilityStopPct(Number.NaN), 5);
  assert.equal(volatilityStopPct(0.01), GARDE.losses.slMinPct);
  assert.equal(volatilityStopPct(5), GARDE.losses.slMaxPct);
});

test('garde M5 : limites stratégie / jour, stratégie dégradée, tokens similaires', () => {
  const g = new LossGuard(10);
  assert.equal(g.entryVeto('C', 'k', 0), null);
  g.onTrade(-0.06, 'C', 'k1', 1000);
  g.onTrade(-0.05, 'C', 'k2', 2000);
  assert.match(String(g.entryVeto('C', 'k3', 3000)), /stratégie C : perte du jour/);
  assert.equal(g.entryVeto('C-STRICT', 'k3', 3000), null, 'les autres stratégies continuent');
  const h = new LossGuard(10);
  h.onTrade(-0.01, 'C', 'same', 1000);
  h.onTrade(-0.01, 'C', 'same', 2000);
  assert.match(String(h.entryVeto('C-STRICT', 'same', 3000)), /profil de token bloqué/);
  assert.equal(h.entryVeto('C-STRICT', 'same', 3000 + GARDE.losses.similarBlockMs + 2000), null);
  const d = new LossGuard(10);
  for (let i = 0; i < 8; i++) d.onTrade(i % 4 === 0 ? 0.005 : -0.004, 'M', `k${i}`, 1000 * i);
  assert.match(String(d.entryVeto('M', 'z', 9000)), /dégradée/);
  const j = new LossGuard(10);
  j.onTrade(-0.31, 'A', 'a', 1);
  assert.match(String(j.entryVeto('B', 'b', 2)), /perte journalière/);
});

test('garde M5 : disjoncteur — se déclenche sur repli, ne reprend qu’une fois tout redevenu sain', () => {
  const st = newGuardState();
  const b = new CircuitBreaker(10, st);
  assert.equal(b.check({ now: 0, equity: 0.1, feedOk: true, collapses: 0 }), null);
  assert.match(String(b.check({ now: 1000, equity: -0.15, feedOk: true, collapses: 0 })), /repli/);
  assert.ok(b.tripped);
  assert.equal(b.resume({ now: 60_000, equity: -0.15, feedOk: true, collapses: 0 }, 0), null, 'pause minimale');
  assert.equal(b.resume({ now: 20 * 60_000, equity: -0.15, feedOk: true, collapses: 0 }, 1), null, 'position encore exposée');
  assert.match(String(b.resume({ now: 20 * 60_000, equity: -0.15, feedOk: true, collapses: 0 }, 0)), /reprise/);
  assert.equal(b.tripped, false);
  const c = new CircuitBreaker(10, newGuardState());
  assert.match(String(c.check({ now: 0, equity: 0, feedOk: true, collapses: 3 })), /marché dangereux/);
});

// ─────────────────────────── M6 ───────────────────────────
const ex = (o: Partial<ExitCtx> = {}): ExitCtx => ({ now: 60_000, px: 1, entryPx: 1, peakPx: 1, entryTc: 0, partialDone: false, slPct: 5, breakevenPct: 1, volPct: 1, exitImpactPct: 0.5, rug: 0, protect: 'aucune', flow15: { net: 1, buyers: 3 }, flow60: { net: 2, buyers: 6 }, earlySoldNow: 0, earlySoldAtEntry: 0, sellers30: 0, sellSol30: 0, reserveSol: 200, ...o });

test('garde M6 : sorties dynamiques', () => {
  const on = allOn();
  assert.match(String(exitDecision(ex({ rug: 85 }), on)?.reason), /rug critique/);
  assert.equal(exitDecision(ex({ rug: 85 }), on)?.slipPct, 100);
  assert.match(String(exitDecision(ex({ px: 0.94 }), on)?.reason), /^SL/);
  // après +5 %, retour à +0,9 % : stop relevé au seuil de rentabilité net (1 %)
  assert.match(String(exitDecision(ex({ peakPx: 1.05, px: 1.009 }), on)?.reason), /seuil de rentabilité/);
  assert.equal(exitDecision(ex({ px: 1.07, peakPx: 1.07 }), on)?.fraction, GARDE.exits.partialFraction);
  assert.match(String(exitDecision(ex({ px: 1.05, peakPx: 1.12, partialDone: true }), on)?.reason), /trailing/);
  assert.match(String(exitDecision(ex({ sellers30: 5, sellSol30: 8 }), on)?.reason), /distribution massive/);
  assert.match(String(exitDecision(ex({ earlySoldNow: 0.5, earlySoldAtEntry: 0.1 }), on)?.reason), /premiers acheteurs/);
  assert.equal(exitDecision(ex({ now: 11 * 60_000, px: 1.03, peakPx: 1.03, partialDone: true }), on), null, 'tendance propre : on laisse respirer');
  assert.match(String(exitDecision(ex({ now: 11 * 60_000, px: 1.03, peakPx: 1.03, partialDone: true, flow60: { net: -1, buyers: 2 } }), on)?.reason), /durée max/);
  assert.match(String(exitDecision(ex({ now: 21 * 60_000, px: 1.03, peakPx: 1.03, partialDone: true }), on)?.reason), /prolongée/);
  // sans M6 : sorties du portefeuille (SL 5 / TP 10 / 10 min)
  assert.match(String(exitDecision(ex({ px: 1.11, peakPx: 1.11 }), allOff())?.reason), /^TP/);
  assert.equal(exitDecision(ex({ px: 1.07, peakPx: 1.07 }), allOff()), null);
  assert.match(String(exitDecision(ex({ protect: 'sortie' }), on)?.reason), /disjoncteur/);
});

// ─────────────────────────── M8 ───────────────────────────
test('garde M8 : doublon, slot en arrière, prix incohérent, champs manquants, erreurs RPC', () => {
  const book = new PoolBook();
  const m = new Market(book);
  const r = new Reliability();
  const st = { base: 1e15, quote: 200e9 };
  const feed = (s: Swap) => {
    book.apply(s);
    m.add(s, book.now);
    return r.observe(s, book.now, m);
  };
  const s1 = mk('F', 1000, true, 0.1, st, 'a', 'sig1');
  assert.equal(feed(s1), null);
  assert.equal(feed(s1), 'transaction dupliquée');
  assert.match(String(feed(mk('F', 990, true, 0.1, st, 'b', 'sig2'))), /slot en arrière/);
  const bad = { ...mk('F', 1001, true, 0.1, st, 'c', 'sig3'), base: 1 };
  assert.match(String(feed(bad)), /prix incohérent/);
  assert.match(String(feed({ ...mk('F', 1002, true, 0.1, st, '', 'sig4') })), /champs manquants/);
  for (let i = 0; i < 3; i++) r.reportError(book.now);
  assert.match(String(feed(mk('F', 1003, true, 0.1, st, 'd', 'sig5'))), /erreurs RPC/);
});

test('garde M8 : profit net décomposé, PF, drawdown, diagnostic et pistes isolées', () => {
  const t = (pnl: number, o: Partial<ETrade> = {}): ETrade => ({ account: 'A', pool: 'p', entryTc: 0, exitTc: 60_000, solIn: 0.2, solOut: 0.2 + pnl, pnlSol: pnl, pnlPct: (pnl / 0.2) * 100, reasons: ['x'], entrySlippagePct: 0.8, exitSlippagePct: 0.8, entryDelayMs: 0, exitDelayMs: 0, feesSol: 0.0013, dataGap: false, sizeSol: 0.2, entryCostSol: 0.00065, exitCostSol: 0.00065, failedSellSol: 0, ...o });
  const ts = [t(0.02), t(-0.01), t(0.01), t(-0.15, { pnlPct: -75 })].map((x, i) => ({ ...x, exitTc: i * 1000 }));
  const n = netBreakdown(ts);
  assert.ok(Math.abs(n.grossSol - (n.netSol + n.priorityFeesSol + n.poolFeesSol + n.slippageBuySol + n.slippageSellSol + n.failedTxSol)) < 1e-12);
  assert.ok(n.priorityFeesSol > 0 && n.poolFeesSol > 0);
  assert.ok(Math.abs(n.rugLossSol + 0.15) < 1e-12);
  const r = riskStats(ts);
  assert.ok(Math.abs(r.profitFactor - 0.03 / 0.16) < 1e-9);
  assert.ok(Math.abs(r.maxDrawdownSol - 0.15) < 1e-9);
  assert.equal(r.rugs, 1);
  assert.equal(diagnose(t(-0.15, { pnlPct: -75 }), { peakPct: 0, anomaliesAtEntry: 0 }), 'rug');
  assert.equal(diagnose(t(-0.01), { peakPct: 10, anomaliesAtEntry: 0 }), 'sortie trop tardive');
  assert.equal(diagnose(t(-0.01), { peakPct: 0.5, anomaliesAtEntry: 0 }), 'faux signal');
  assert.equal(diagnose(t(-0.01), { peakPct: 0.5, anomaliesAtEntry: 1 }), 'manipulation');
  assert.equal(diagnose(t(0.01), { peakPct: 6, postMaxPct: 30, anomaliesAtEntry: 0 }), 'sortie trop précoce');
  assert.equal(diagnose(t(0.01), { peakPct: 6, postMaxPct: 2, anomaliesAtEntry: 0 }), 'entrée réussie');
  assert.equal(suggestions(Array(10).fill('faux signal')).length, 0, 'moins de 20 trades : aucune piste');
  const s = suggestions([...Array(12).fill('faux signal'), ...Array(10).fill('entrée réussie')]);
  assert.equal(s.length, 1);
  assert.match(s[0]?.suggestion ?? '', /seul/);
});

test('trader : exitPolicy remplace les règles de sortie du compte qui la porte, et lui seul', () => {
  const book = new PoolBook();
  const rows: Array<Record<string, unknown>> = [];
  const p = new Platform(book, { seed: 34, defs: officielles(), garde: garde(rows) });
  pump(book, p, 'P9', 1000);
  const base = p.garde?.accounts.find((a) => a.v.name === 'GARDE[aucun]');
  assert.ok(base?.acct.exitPolicy, 'les comptes GARDE portent une politique de sortie');
  assert.ok(p.accounts.every((a) => a.exitPolicy === undefined), 'aucun compte existant n’en porte');
});
