import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { after, type Swap } from '../src/2-parser/pumpswap';
import { PoolBook } from '../src/3-strategy/pumpswap-momentum';
import { Market } from '../src/v4/market';
import { Platform, RISK } from '../src/v4/platform';
import { catalogue } from '../src/v4/strategies';
import { sessionTest } from '../src/v4/verdict';

interface St {
  base: number;
  quote: number;
}

/** Un swap du pool `pool` au slot `slot` ; `lagMs` = retard de réception simulé. */
function swap(book: PoolBook, p: Platform, pool: string, slot: number, isBuy: boolean, sol: number, st: St, user: string, lagMs = 0): void {
  const quote = sol * 1e9;
  const base = isBuy ? (st.base * quote) / (st.quote + quote) : (st.base * quote) / (st.quote - quote);
  const chainTs = slot * 400;
  const s: Swap = { isBuy, pool, user, base, quote, poolBase: st.base, poolQuote: st.quote, feeBps: 30, chainTs, slot, receivedAt: chainTs + 500 + lagMs };
  const a = after(s);
  st.base = a.base;
  st.quote = a.quote;
  if (book.apply(s)) p.onSwap(s, book.now);
}

/** 16 min de marché calme (pool éligible et « vu depuis ≥ 15 min »), puis 9 acheteurs distincts × 0,7 SOL en 9 s. */
function pump(book: PoolBook, p: Platform, pool: string, slot0: number, lagMs = 0): { st: St; slot: number } {
  const st = { base: 1e15, quote: 200e9 };
  let slot = slot0;
  for (let i = 0; i < 61; i++) swap(book, p, pool, (slot += 40), i % 2 === 0, 0.05, st, `calme-${i % 3}`);
  for (let i = 0; i < 9; i++) swap(book, p, pool, (slot += 3), true, 0.7, st, `acheteur-${pool}-${i}`, lagMs);
  return { st, slot };
}

const group = (p: Platform, id: string) => {
  const g = p.groups.find((x) => x.def.id === id);
  assert.ok(g, id);
  return g;
};
const engaged = (a: { orders: unknown[]; open: Map<string, unknown> }) => a.orders.length + a.open.size;

test('v4 : C et E-réf entrent sur une vraie poussée d’achats ; le portefeuille ne prend qu’une position, à la mise de la stratégie retenue', () => {
  const book = new PoolBook();
  const p = new Platform(book, { seed: 1 });
  pump(book, p, 'P1', 1000);
  assert.equal(engaged(group(p, 'C').acct), 1);
  assert.equal(engaged(group(p, 'E-réf').acct), 1);
  assert.ok(group(p, 'C').witnesses.every((w) => engaged(w) === 1), 'les 10 témoins entrent au même instant');
  const pf = p.portfolio;
  assert.ok(pf);
  assert.equal(engaged(pf), 1, 'une seule position par pool, toutes stratégies confondues');
  // ordre encore en attente ou déjà exécuté : la mise doit être celle de la stratégie qui a eu la priorité
  const o = (pf.orders as Array<{ tag?: string; size?: number }>)[0] ?? [...(pf.open as Map<string, { tag?: string; size?: number }>).values()][0];
  assert.ok(o?.tag === 'E-réf' || o?.tag === 'C', `attribué à ${o?.tag}`);
  assert.equal(o?.size, Object.fromEntries(RISK.members)[o?.tag ?? '']);
});

test('v4 : qualité du flux — aucune entrée dans les 15 s qui suivent un trou, ni avec un retard > 10 s', () => {
  const book = new PoolBook();
  const p = new Platform(book, { seed: 2 });
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 61; i++) swap(book, p, 'P2', (slot += 40), i % 2 === 0, 0.05, st, `calme-${i % 3}`);
  p.onGap(book.now - 8000, book.now); // trou de 8 s qui vient de finir
  for (let i = 0; i < 9; i++) swap(book, p, 'P2', (slot += 3), true, 0.7, st, `a-${i}`);
  assert.equal(engaged(group(p, 'C').acct), 0, 'pas d’entrée juste après un trou');
  assert.ok(Object.keys(group(p, 'C').vetos).some((k) => k.startsWith('flux : trou')));

  const book2 = new PoolBook();
  const p2 = new Platform(book2, { seed: 3 });
  pump(book2, p2, 'P3', 1000, 12_000);
  assert.equal(engaged(group(p2, 'C').acct), 0, 'pas d’entrée avec 12 s de retard');
  assert.ok(Object.keys(group(p2, 'C').vetos).some((k) => k.startsWith('flux : retard')));
});

test('v4 : le délai d’exécution utilise le retard RÉEL du flux', () => {
  const book = new PoolBook();
  const p = new Platform(book, { seed: 4 });
  pump(book, p, 'P4', 1000, 6000);
  const o = (group(p, 'C').acct.orders as Array<{ at: number; decidedAt: number }>)[0];
  assert.ok(o, 'ordre en attente');
  assert.ok(o.at - o.decidedAt >= 6000 + 800 - 3 * 300, `délai ${o.at - o.decidedAt} ms pour 6 s de retard`);
});

test('v4 : gestionnaire de risque — 4 positions au plus, et perte journalière de −3 % ⇒ plus aucune entrée', () => {
  const book = new PoolBook();
  const p = new Platform(book, { seed: 5 });
  for (let k = 0; k < 6; k++) pump(book, p, `Q${k}`, 1000 + k * 5000);
  assert.ok(p.portfolio);
  assert.ok(engaged(p.portfolio) <= RISK.maxOpen, `${engaged(p.portfolio)} positions`);

  const dir = mkdtempSync(join(tmpdir(), 'v4-'));
  const f = join(dir, 'pf.json');
  writeFileSync(f, JSON.stringify({ realizedSol: -0.31 }));
  const b2 = new PoolBook();
  const p2 = new Platform(b2, { seed: 6, dailyFile: f });
  assert.equal(p2.portfolio?.blocked, true);
  pump(b2, p2, 'R1', 1000);
  assert.equal(engaged(p2.portfolio!), 0);
  assert.equal(engaged(group(p2, 'C').acct), 1, 'les comptes de recherche continuent (mesure), seul le portefeuille est arrêté');
});

test('v4 : MOMENTUM n’achète pas sur une seule grosse transaction', () => {
  const book = new PoolBook();
  const p = new Platform(book, { seed: 7, defs: catalogue().filter((d) => d.id === 'MOMENTUM'), portfolio: false });
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 61; i++) swap(book, p, 'M1', (slot += 40), i % 2 === 0, 0.05, st, `calme-${i % 3}`);
  for (let i = 0; i < 4; i++) swap(book, p, 'M1', (slot += 3), true, 2, st, 'baleine');
  assert.equal(engaged(group(p, 'MOMENTUM').acct), 0);
});

test('v4 : MOMENTUM entre sur une vraie accélération (acheteurs distincts en hausse, confirmée)', () => {
  const book = new PoolBook();
  const p = new Platform(book, { seed: 8, defs: catalogue().filter((d) => d.id === 'MOMENTUM'), portfolio: false });
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 61; i++) swap(book, p, 'M2', (slot += 40), i % 2 === 0, 0.05, st, `calme-${i % 3}`);
  // 3 fenêtres de 10 s (25 slots) : 1, puis 3, puis 6 acheteurs distincts
  let u = 0;
  for (const n of [1, 3, 6]) {
    const step = Math.floor(25 / n);
    for (let i = 0; i < n; i++) swap(book, p, 'M2', (slot += step), true, 0.4, st, `m-${u++}`);
    slot += 25 - step * n;
  }
  for (let i = 0; i < 3; i++) swap(book, p, 'M2', (slot += 3), true, 0.4, st, `m-${u++}`);
  assert.equal(engaged(group(p, 'MOMENTUM').acct), 1, JSON.stringify(Object.fromEntries(Object.entries(group(p, 'MOMENTUM').vetos).map(([k, v]) => [k, v.size]))));
});

test('v4 : un trade fermé porte les réserves, les prix déclencheur / obtenu et les coûts séparés', () => {
  const book = new PoolBook();
  const trades: Array<Record<string, unknown>> = [];
  const p = new Platform(book, { seed: 9, defs: catalogue().filter((d) => d.id === 'C'), portfolio: false, onTrade: (t) => trades.push(t as unknown as Record<string, unknown>) });
  const { st } = pump(book, p, 'T1', 1000);
  let slot = 1000 + 61 * 40 + 27;
  for (let i = 0; i < 40 && !trades.some((t) => t.account === 'C'); i++) swap(book, p, 'T1', (slot += 5), true, 3, st, `x-${i}`);
  const t = trades.find((x) => x.account === 'C');
  assert.ok(t, 'trade de C fermé');
  for (const k of ['entryReserveSol', 'entryReserveToken', 'exitReserveSol', 'entryTriggerPx', 'entryFillPx', 'exitTriggerPx', 'exitFillPx', 'entryCostSol', 'exitCostSol', 'sizeSol']) assert.equal(typeof t[k], 'number', k);
  assert.equal(t.forcedExit, false);
});

test('v4 : test par session — écarts tous positifs ⇒ p très petit ; écarts mélangés ⇒ p élevé', () => {
  const pos = sessionTest(Array.from({ length: 16 }, (_, i) => 0.5 + (i % 3) * 0.2));
  assert.ok(pos.p < 0.001 && pos.ci[0] > 0, JSON.stringify(pos));
  const mix = sessionTest([1, -1, 0.5, -0.5, 0.2, -0.3, 0.1, -0.1]);
  assert.ok(mix.p > 0.2, JSON.stringify(mix));
});

test('v4 : retard d’un swap = réception − heure du bloc − 0,5 s, borné', () => {
  const s = { chainTs: 1_000_000, receivedAt: 1_006_700 } as Swap;
  assert.equal(Market.lagOf(s), 6200);
  assert.equal(Market.lagOf({ chainTs: 0, receivedAt: 5 } as Swap), 0);
});
