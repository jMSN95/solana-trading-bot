import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { after, type Swap } from '../src/2-parser/pumpswap';
import { PoolBook } from '../src/3-strategy/pumpswap-momentum';
import { computeState, load } from '../src/v4/horaires';
import { Platform, RISK } from '../src/v4/platform';
import { nyToEpoch } from '../src/v4/jours-us';
import { BASE, BASE_PARIS, baseLevel, classify, HourGate, hourStats, type HTrade, type Level, parisHour, parisHourOfSlot, parisParts, parisToEpoch, type ScheduleState, SLOT_TZ, type Slot, slotHour, slotLabel, toSlotTz } from '../src/v4/schedule';
import { catalogue, OFFICIELLES } from '../src/v4/strategies';

// ─────────────── fuseau horaire ───────────────
test('horaires : heure de Paris en hiver (UTC+1) et en été (UTC+2), changements d’heure compris', () => {
  assert.equal(parisHour(Date.parse('2026-11-30T02:30:00Z')), 3, 'hiver : 02h30 UTC = 03h30 Paris');
  assert.equal(parisHour(Date.parse('2026-07-01T01:30:00Z')), 3, 'été : 01h30 UTC = 03h30 Paris');
  // 29/03/2026 : 02h00 → 03h00 ; 25/10/2026 : 03h00 → 02h00
  assert.equal(parisHour(Date.parse('2026-03-29T00:59:00Z')), 1);
  assert.equal(parisHour(Date.parse('2026-03-29T01:00:00Z')), 3);
  assert.equal(parisHour(Date.parse('2026-10-25T00:30:00Z')), 2);
  assert.equal(parisHour(Date.parse('2026-10-25T01:30:00Z')), 2);
  for (const [day, h] of [['2026-11-30', 3], ['2026-07-01', 10], ['2026-03-29', 4], ['2026-10-25', 12]] as const) {
    const t = parisToEpoch(day, h, 27);
    assert.deepEqual(parisParts(t), { day, hour: h, minute: 27 }, `${day} ${h}h27`);
  }
});

test('horaires : configuration de départ = celle demandée le 30/11 (exprimée en heure de Paris)', () => {
  const want: Record<number, string> = { 0: 'activité réduite', 1: 'activité réduite', 2: 'activité réduite', 9: 'activité réduite', 11: 'activité réduite', 13: 'activité réduite', 14: 'activité réduite', 15: 'activité réduite', 3: 'priorité maximale', 4: 'priorité maximale', 5: 'priorité maximale', 6: 'priorité élevée', 7: 'priorité élevée', 8: 'priorité élevée', 10: 'priorité élevée', 12: 'priorité élevée' };
  for (let h = 0; h < 24; h++) assert.equal(BASE_PARIS[h], want[h] ?? 'tests contrôlés', `${h}h`);
  for (let h = 0; h < 24; h++) assert.equal(BASE[h], BASE_PARIS[(h + 6) % 24], `${h}h NY = ${(h + 6) % 24}h Paris (hiver)`);
  assert.deepEqual([21, 22, 23, 0, 1, 2, 4, 6].map(baseLevel), [1, 1, 1, 1, 1, 1, 1, 1]);
  assert.ok([18, 19, 20, 3, 5, 7, 8, 9, 10, 14, 17].every((h) => baseLevel(h) === 2), 'aucune heure désactivée au départ');
});

test('horaires : créneaux en heure de NEW YORK, quelle que soit l’heure de Paris (y compris les semaines où l’écart est de 5 h)', () => {
  assert.equal(SLOT_TZ, 'America/New_York');
  assert.equal(slotHour(Date.parse('2026-12-01T14:30:00Z')), 9, 'hiver : 15h30 Paris = 09h30 NY (ouverture de Wall Street)');
  assert.equal(slotHour(Date.parse('2026-07-01T13:30:00Z')), 9, 'été : 15h30 Paris = 09h30 NY');
  // 2027 : New York passe à l'heure d'été le 14/03, Paris le 28/03 → écart de 5 h entre les deux
  const gap = Date.parse('2027-03-20T13:30:00Z');
  assert.equal(slotHour(gap), 9, '20/03/2027 : ouverture de Wall Street = créneau 09h NY');
  assert.equal(parisHour(gap), 14, '… qui tombe à 14h30 à Paris, pas 15h30');
  assert.equal(parisHourOfSlot(9, gap), 14);
  assert.equal(parisHourOfSlot(9, Date.parse('2026-12-01T12:00:00Z')), 15);
  assert.equal(slotLabel(18, Date.parse('2026-12-01T12:00:00Z')), '18h NY (00h Paris)');
  // le filtre en direct suit New York : même créneau NY ⇒ même niveau, même si l'heure de Paris diffère
  const st = state({ C: Array.from({ length: 24 }, (_, h) => (h === 9 ? 3 : 1)) as Level[] });
  st.tz = SLOT_TZ;
  assert.equal(new HourGate('adaptatif', st, nyToEpoch('2026-12-01', 9, 40)).level('C', 0), 3, '09h40 NY en hiver');
  assert.equal(new HourGate('adaptatif', st, nyToEpoch('2027-03-20', 9, 40)).level('C', 0), 3, '09h40 NY pendant l’écart de 5 h');
  assert.equal(new HourGate('adaptatif', st, nyToEpoch('2027-03-20', 10, 40)).level('C', 0), 1, '10h40 NY = 15h40 Paris : autre créneau');
});

test('horaires : ancien calendrier (heure de Paris, sans fuseau) converti en heure de New York au chargement', () => {
  const old = state({ C: Array.from({ length: 24 }, (_, h) => (h === 3 ? 3 : 1)) as Level[] }); // 03h Paris suspendu
  const conv = toSlotTz(old);
  assert.equal(conv.tz, SLOT_TZ);
  assert.equal(conv.strategies.C?.[21]?.level, 3, '03h Paris = 21h NY');
  assert.equal(conv.strategies.C?.[21]?.hour, 21);
  assert.equal(new HourGate('adaptatif', old, parisToEpoch('2026-12-01', 3, 30)).level('C', 0), 3, 'même instant réel suspendu qu’avant');
  assert.equal(new HourGate('adaptatif', old, parisToEpoch('2026-12-01', 4, 30)).level('C', 0), 1);
  assert.equal(toSlotTz(conv), conv, 'déjà en heure de New York : inchangé');
});

// ─────────────── classification ───────────────
/** `days` jours de `perDay` trades, marge `pct` (ou fonction), à l'heure `hour`. */
function mk(hour: number, days: number, perDay: number, pct: (d: number, i: number) => number): HTrade[] {
  const out: HTrade[] = [];
  for (let d = 0; d < days; d++)
    for (let i = 0; i < perDay; i++) {
      const p = pct(d, i);
      out.push({ day: `2026-11-${String(10 + d).padStart(2, '0')}`, hour, pnlPct: p, pnlSol: (0.25 * p) / 100, solIn: 0.25, exitMs: d * 86_400_000 + i * 60_000 });
    }
  return out;
}
const good = (_d: number, i: number) => (i % 5 === 0 ? -5 : 8);

test('horaires : échantillon insuffisant ⇒ niveau de départ (créneau expérimental), jamais de changement', () => {
  for (const [days, per] of [[2, 60], [3, 15], [5, 5]] as const) {
    const s = classify(hourStats(14, mk(14, days, per, good)), 0.01);
    assert.equal(s.verdict, 'insuffisant', `${days} j × ${per}`);
    assert.equal(s.level, baseLevel(14));
  }
  assert.equal(classify(hourStats(20, []), 0.01).level, 2, '20h sans données : tests contrôlés = N2');
});

test('horaires : promotion seulement avec ≥ 4 jours ; une seule bonne journée ne change rien', () => {
  assert.equal(classify(hourStats(14, mk(14, 1, 200, good)), 0.01).level, 2, 'une très bonne journée');
  const three = classify(hourStats(14, mk(14, 3, 30, good)), 0.01);
  assert.equal(three.verdict, 'bon');
  assert.equal(three.level, 2, '3 jours : promotion attendue');
  assert.equal(classify(hourStats(14, mk(14, 4, 30, good)), 0.01).level, 1, '4 jours réguliers ⇒ N1');
});

test('horaires : taux de réussite ≠ rentabilité — 90 % de gagnants mais pertes plus grosses ⇒ jamais N1', () => {
  const ts = mk(14, 5, 30, (_d, i) => (i % 10 === 0 ? -40 : 2)); // 90 % de gagnants, marge moyenne −2,2 %
  const s = classify(hourStats(14, ts), 0.01);
  assert.ok(hourStats(14, ts).winRate > 0.85);
  assert.notEqual(s.level, 1);
  assert.equal(s.verdict, 'dangereux', s.reasons.join(' ; '));
});

test('horaires : dégradation durable ⇒ N3 ; rugs anormaux ⇒ N3 ; drawdown d’un créneau gagnant ⇒ plafonné N2', () => {
  const bad = classify(hourStats(3, mk(3, 3, 30, (_d, i) => (i % 2 ? -6 : 3))), 0.01);
  assert.equal(bad.level, 3, bad.reasons.join(' ; '));
  // rugs : 4 trades à −95 % sur 90, PnL négatif ; taux global de la stratégie 1 %
  const rug = classify(hourStats(6, mk(6, 3, 30, (d, i) => (i === 0 && d < 3 ? -95 : i === 1 && d === 0 ? -95 : 2))), 0.01);
  assert.equal(rug.level, 3, rug.reasons.join(' ; '));
  assert.ok(rug.reasons.some((r) => r.startsWith('rugs anormaux')));
  // 2 rugs groupés par jour (drawdown −0,5 SOL) mais créneau très gagnant
  const dd = classify(hourStats(7, mk(7, 4, 40, (_d, i) => (i === 3 || i === 4 ? -100 : 9))), 0.05);
  assert.equal(dd.level, 2, dd.reasons.join(' ; '));
});

test('horaires : un créneau mitigé (PF < 1,2, IC qui contient 0) ⇒ N2 même au départ N1', () => {
  const s = classify(hourStats(4, mk(4, 4, 30, (_d, i) => (i % 2 ? 5.5 : -5))), 0.01);
  assert.equal(s.verdict, 'mitigé');
  assert.equal(s.level, 2);
});

// ─────────────── filtre en direct ───────────────
function state(levels: Record<string, Level | Level[]>): ScheduleState {
  const strategies: Record<string, Slot[]> = {};
  for (const [id, l] of Object.entries(levels))
    strategies[id] = Array.from({ length: 24 }, (_, h) => ({ hour: h, base: BASE[h] as Slot['base'], baseLevel: baseLevel(h), verdict: 'mitigé', level: Array.isArray(l) ? (l[h] as Level) : l, reasons: [] }));
  return { computedAt: 'test', days: [], strategies };
}

test('horaires : modes off / fixe / adaptatif, et calendrier propre à chaque stratégie', () => {
  const at3 = parisToEpoch('2026-11-30', 3, 10);
  const at14 = parisToEpoch('2026-11-30', 14, 10);
  const st = state({ C: 3, 'C-STRICT': 1 });
  const g = (mode: 'off' | 'fixe' | 'adaptatif', t: number) => {
    const x = new HourGate(mode, st, t);
    x.mark(0);
    return x;
  };
  assert.equal(g('off', at3).level('C', 0), 1);
  assert.equal(g('fixe', at3).level('C', 0), 1, '03h fixe = N1');
  assert.equal(g('fixe', at14).level('C', 0), 2, '14h fixe = N2');
  assert.equal(g('adaptatif', at3).level('C', 0), 3, 'C suspendue par son calendrier');
  assert.equal(g('adaptatif', at3).level('C-STRICT', 0), 1, 'C-STRICT a son propre calendrier');
  assert.equal(g('adaptatif', at14).level('C+vendeurs', 0), 2, 'stratégie absente du calendrier ⇒ départ');
  // rejeu : l'horloge avance avec le temps chaîne depuis le premier swap
  const r = new HourGate('fixe', undefined, parisToEpoch('2026-11-30', 2, 30));
  r.mark(1_000_000);
  assert.equal(r.level('C', 1_000_000), 2, '02h30');
  assert.equal(r.level('C', 1_000_000 + 40 * 60_000), 1, '03h10');
  assert.equal(HourGate.maxOpen(2, 4), 2);
  assert.equal(HourGate.maxOpen(3, 4), 0);
});

interface St {
  base: number;
  quote: number;
}
function swap(book: PoolBook, p: Platform, pool: string, slot: number, isBuy: boolean, sol: number, st: St, user: string): void {
  const quote = sol * 1e9;
  const base = isBuy ? (st.base * quote) / (st.quote + quote) : (st.base * quote) / (st.quote - quote);
  const chainTs = slot * 400;
  const s: Swap = { isBuy, pool, user, base, quote, poolBase: st.base, poolQuote: st.quote, feeBps: 30, chainTs, slot, receivedAt: chainTs + 500 };
  const a = after(s);
  st.base = a.base;
  st.quote = a.quote;
  if (book.apply(s)) p.onSwap(s, book.now);
}
function pump(book: PoolBook, p: Platform, pool: string, slot0: number): void {
  const st = { base: 1e15, quote: 200e9 };
  let slot = slot0;
  for (let i = 0; i < 61; i++) swap(book, p, pool, (slot += 40), i % 2 === 0, 0.05, st, `calme-${i % 3}`);
  for (let i = 0; i < 9; i++) swap(book, p, pool, (slot += 3), true, 0.7, st, `acheteur-${pool}-${i}`);
}
const engaged = (a: { orders: unknown[]; open: Map<string, unknown> }) => a.orders.length + a.open.size;
const officielles = () => catalogue().filter((d) => OFFICIELLES.includes(d.id));
const grp = (p: Platform, id: string) => {
  const g = p.groups.find((x) => x.def.id === id);
  assert.ok(g, id);
  return g;
};

test('horaires : créneau suspendu pour C ⇒ le jumeau C@horaire n’entre pas, C (recherche) et ses témoins continuent ; C-STRICT reste indépendante', () => {
  const book = new PoolBook();
  const gate = new HourGate('adaptatif', state({ C: 3, 'C+vendeurs': 3, 'C-STRICT': 1 }), parisToEpoch('2026-11-30', 4, 0));
  const p = new Platform(book, { seed: 11, defs: officielles(), gate });
  pump(book, p, 'H1', 1000);
  const c = grp(p, 'C');
  assert.equal(engaged(c.acct), 1, 'compte de recherche inchangé');
  assert.ok(c.witnesses.every((w) => engaged(w) === 1), 'témoins inchangés');
  assert.equal(engaged(c.twin!), 0);
  assert.equal(c.twinVetos['horaire : créneau suspendu (N3)']?.size, 1);
  assert.equal(engaged(grp(p, 'C-STRICT').twin!), 1, 'C-STRICT@horaire entre (N1)');
  // portefeuille : C-STRICT passe avant C, elle est en N1 → la position est prise par C-STRICT, à sa mise fixe
  const pf = p.portfolio!;
  assert.equal(engaged(pf), 1);
  const o = (pf.orders as Array<{ tag?: string; size?: number }>)[0] ?? [...(pf.open as Map<string, { tag?: string; size?: number }>).values()][0];
  assert.equal(o?.tag, 'C-STRICT');
  assert.equal(o?.size, Object.fromEntries(RISK.members)['C-STRICT'], 'mise inchangée');
});

test('horaires : tout suspendu ⇒ le portefeuille n’entre pas, la mesure continue', () => {
  const book = new PoolBook();
  const p = new Platform(book, { seed: 12, defs: officielles(), gate: new HourGate('adaptatif', state({ C: 3, 'C+vendeurs': 3, 'C-STRICT': 3 }), parisToEpoch('2026-11-30', 4, 0)) });
  pump(book, p, 'H2', 1000);
  assert.equal(engaged(p.portfolio!), 0);
  assert.equal(p.pfVetos['horaire : créneau suspendu (N3)']?.size, 1);
  for (const id of OFFICIELLES) assert.equal(engaged(grp(p, id).acct), 1, `${id} mesure toujours`);
});

test('horaires : N2 ⇒ moitié des positions simultanées, même mise ; N1 ⇒ comme la stratégie', () => {
  const run = (lvl: Level) => {
    const book = new PoolBook();
    const p = new Platform(book, { seed: 13, defs: catalogue().filter((d) => d.id === 'C-STRICT'), portfolio: false, gate: new HourGate('adaptatif', state({ 'C-STRICT': lvl }), parisToEpoch('2026-11-30', 10, 0)) });
    // 5 pools en même temps : 16 min de calme entrelacé, puis une poussée d'achats sur chacun
    const sts = Array.from({ length: 5 }, () => ({ base: 1e15, quote: 200e9 }));
    let slot = 1000;
    for (let i = 0; i < 61; i++) for (let k = 0; k < 5; k++) swap(book, p, `N${k}`, (slot += 8), i % 2 === 0, 0.05, sts[k] as St, `calme-${i % 3}`);
    for (let k = 0; k < 5; k++) for (let i = 0; i < 9; i++) swap(book, p, `N${k}`, (slot += 3), true, 0.7, sts[k] as St, `acheteur-N${k}-${i}`);
    return grp(p, 'C-STRICT');
  };
  const n2 = run(2);
  assert.equal(engaged(n2.acct), 4, 'recherche : 4 positions');
  assert.equal(engaged(n2.twin!), 2, 'N2 : 2 positions');
  const sizes = (n2.twin!.orders as Array<{ size?: number }>).map((o) => o.size);
  assert.ok(sizes.every((s) => s === n2.acct.size), 'mise identique à la stratégie');
  assert.equal(engaged(run(1).twin!), 4);
});

test('horaires : N2 ⇒ filtres renforcés (C entre, C@horaire refuse si le signal ne passe pas C-STRICT)', () => {
  const book = new PoolBook();
  const p = new Platform(book, { seed: 14, defs: catalogue().filter((d) => d.id === 'C'), portfolio: false, gate: new HourGate('adaptatif', state({ C: 2 }), parisToEpoch('2026-11-30', 9, 0)) });
  // poussée de 5 acheteurs seulement (+ 1 wallet calme) : passe C (≥ 5) mais pas les filtres renforcés (≥ 8 acheteurs sur 60 s)
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 61; i++) swap(book, p, 'W1', (slot += 40), i % 2 === 0, 0.05, st, 'calme');
  for (let i = 0; i < 5; i++) swap(book, p, 'W1', (slot += 3), true, 1.3, st, `b-${i}`);
  const c = grp(p, 'C');
  assert.equal(engaged(c.acct), 1);
  assert.equal(engaged(c.twin!), 0);
  assert.equal(c.twinVetos['horaire : N2, filtres renforcés']?.size, 1);
});

test('horaires : mode off ⇒ aucun jumeau, mêmes ordres qu’avant pour la recherche et le portefeuille', () => {
  const runIt = (gate?: HourGate) => {
    const book = new PoolBook();
    const p = new Platform(book, { seed: 15, defs: officielles(), ...(gate ? { gate } : {}) });
    for (let k = 0; k < 3; k++) pump(book, p, `O${k}`, 1000 + k * 4000);
    return p;
  };
  const a = runIt();
  const b = runIt(new HourGate('off'));
  const c = runIt(new HourGate('adaptatif', state({ C: 3, 'C+vendeurs': 3, 'C-STRICT': 3 }), parisToEpoch('2026-11-30', 4, 0)));
  assert.ok(b.groups.every((g) => !g.twin));
  const sig = (p: Platform) => JSON.stringify(p.groups.map((g) => [g.acct, ...g.witnesses].map((x) => [x.orders, [...x.open.keys()]])));
  assert.equal(sig(a), sig(b));
  assert.equal(sig(a), sig(c), 'le calendrier ne change rien aux comptes de recherche ni aux témoins');
  assert.equal(JSON.stringify(a.portfolio!.orders), JSON.stringify(b.portfolio!.orders));
});

test('horaires : arrêt de sécurité — perte journalière atteinte ⇒ le portefeuille reste bloqué même en N1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hor-'));
  const f = join(dir, 'pf.json');
  writeFileSync(f, JSON.stringify({ realizedSol: -0.31 }));
  const book = new PoolBook();
  const p = new Platform(book, { seed: 16, defs: officielles(), dailyFile: f, gate: new HourGate('adaptatif', state({ C: 1, 'C+vendeurs': 1, 'C-STRICT': 1 }), parisToEpoch('2026-11-30', 4, 0)) });
  pump(book, p, 'S1', 1000);
  assert.equal(p.portfolio!.blocked, true);
  assert.equal(engaged(p.portfolio!), 0);
});

// ─────────────── calcul à partir des journaux ───────────────
test('horaires : calendrier calculé depuis les journaux, stratégie par stratégie, témoins et jumeaux exclus', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hor-'));
  const days = ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23'];
  for (const day of days) {
    const lines: string[] = [];
    const at = (h: number, i: number) => new Date(nyToEpoch(day, h, 5 + (i % 50))).toISOString(); // heure de New York
    for (let i = 0; i < 30; i++) {
      lines.push(JSON.stringify({ account: 'A', entryTc: 0, exitTc: 60_000, solIn: 0.25, pnlSol: i % 5 ? 0.02 : -0.0125, pnlPct: i % 5 ? 8 : -5, at: at(4, i) }));
      lines.push(JSON.stringify({ account: 'B', entryTc: 0, exitTc: 60_000, solIn: 0.25, pnlSol: i % 2 ? -0.015 : 0.0075, pnlPct: i % 2 ? -6 : 3, at: at(4, i) }));
      lines.push(JSON.stringify({ account: 'A-hasard-1', entryTc: 0, exitTc: 60_000, solIn: 0.25, pnlSol: -0.25, pnlPct: -100, at: at(4, i) }));
      lines.push(JSON.stringify({ account: 'A@horaire', entryTc: 0, exitTc: 60_000, solIn: 0.25, pnlSol: -0.25, pnlPct: -100, at: at(4, i) }));
    }
    writeFileSync(join(dir, `trades-${day}.jsonl`), lines.join('\n') + '\n');
  }
  const b = await load(dir, days);
  const st = computeState(b);
  assert.deepEqual(Object.keys(st.strategies).sort(), ['A', 'B']);
  assert.equal(st.tz, SLOT_TZ);
  assert.equal(st.strategies.A?.[4]?.level, 1, 'A : rentable et régulière à 04h');
  assert.equal(st.strategies.B?.[4]?.level, 3, 'B : perd à 04h ⇒ suspendue, sans effet sur A');
  assert.equal(st.strategies.A?.[5]?.verdict, 'insuffisant');
  assert.ok((b.witness.get('A')?.[4]?.length ?? 0) > 0, 'témoins rangés à part');
});

// ─────────────── aucun ordre réel ───────────────
test('horaires : aucun ordre réel possible — DRY_RUN=false refusé, aucune signature de transaction dans le code', () => {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/pumpswap-main.ts'], { env: { ...process.env, DRY_RUN: 'false', V4: 'false' }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /DRY_RUN=false refusé/);
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') ? [join(d, e.name)] : []));
  // refonte du 01/12 : l'exécution réelle existe, mais SEULEMENT dans src/5-execution/live (activée par LIVE_MODE)
  for (const f of walk('src')) if (!f.startsWith(join('src', '5-execution', 'live'))) assert.doesNotMatch(readFileSync(f, 'utf8'), /sendTransaction|sendRawTransaction|Keypair\.from|secretKey/, f);
});

test('exécution réelle : LIVE_MODE=reel refusé sans confirmation, sans clé ou en rejeu', () => {
  const run = (extra: Record<string, string>) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/pumpswap-main.ts'], {
      env: { ...process.env, V4_STRATEGIES: 'officiel', LIVE_MODE: 'reel', LIVE_RPC_URL: 'https://rpc.exemple', LIVE_SOL_PER_TRADE: '0.1', LIVE_MAX_DAILY_LOSS_SOL: '0.1', LIVE_CONFIRM: '', LIVE_KEYPAIR_FILE: '', PUMPSWAP_SOURCE: 'replay', REPLAY_FILES: '/dev/null', ...extra },
      encoding: 'utf8',
      timeout: 60_000,
    });
  const r = run({});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /mal réglée/);
  assert.match(r.stderr, /LIVE_CONFIRM/);
  assert.match(r.stderr, /LIVE_KEYPAIR_FILE/);
  assert.match(r.stderr, /rejeu/);
});
