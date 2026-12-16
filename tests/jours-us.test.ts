import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { after, type Swap } from '../src/2-parser/pumpswap';
import { PoolBook } from '../src/3-strategy/pumpswap-momentum';
import { load, stats, writeBilan } from '../src/v4/bilan-jours';
import { ACTIVATION_DAY, dayInfoAt, DayPolicy, nyParts, nyToEpoch } from '../src/v4/jours-us';
import { Platform, RISK } from '../src/v4/platform';
import { HourGate, parisParts, parisToEpoch, SessionClock } from '../src/v4/schedule';
import { catalogue, OFFICIELLES } from '../src/v4/strategies';

// ─────────────── fuseau America/New_York ───────────────
test('jours US : heure de New York en hiver (UTC−5) et en été (UTC−4), changements d’heure américains compris', () => {
  assert.deepEqual(nyParts(Date.parse('2026-12-02T05:00:00Z')), { day: '2026-12-02', weekday: 3, hour: 0, minute: 0 }, 'hiver : 05h00 UTC = minuit NY');
  assert.deepEqual(nyParts(Date.parse('2026-07-04T04:00:00Z')), { day: '2026-07-04', weekday: 6, hour: 0, minute: 0 }, 'été : 04h00 UTC = minuit NY');
  // 08/03/2026 : 02h00 → 03h00 ; 01/11/2026 : 02h00 → 01h00
  assert.equal(nyParts(Date.parse('2026-03-08T06:59:00Z')).hour, 1);
  assert.equal(nyParts(Date.parse('2026-03-08T07:00:00Z')).hour, 3);
  assert.equal(nyParts(Date.parse('2026-11-01T05:30:00Z')).hour, 1);
  assert.equal(nyParts(Date.parse('2026-11-01T06:30:00Z')).hour, 1);
  for (const [day, h] of [['2026-12-05', 0], ['2026-07-04', 13], ['2027-03-14', 0], ['2027-03-14', 4], ['2027-11-07', 0], ['2027-11-07', 12]] as const)
    assert.deepEqual(nyParts(nyToEpoch(day, h, 7)), { ...nyParts(nyToEpoch(day, h, 7)), day, hour: h, minute: 7 }, `${day} ${h}h07`);
});

test('jours US : minuit NY = 06h00 Paris d’ordinaire, 05h00 quand les deux pays ne changent pas d’heure le même jour', () => {
  assert.deepEqual(parisParts(nyToEpoch('2026-12-05', 0)), { day: '2026-12-05', hour: 6, minute: 0 });
  assert.deepEqual(parisParts(nyToEpoch('2027-03-20', 0)), { day: '2027-03-20', hour: 5, minute: 0 }, 'NY déjà à l’heure d’été, Paris pas encore');
  assert.deepEqual(parisParts(nyToEpoch('2026-10-31', 0)), { day: '2026-10-31', hour: 5, minute: 0 }, 'Paris déjà à l’heure d’hiver, NY pas encore');
});

// ─────────────── planning et activation ───────────────
test('jours US : activation le mercredi 02/12/2026 à 00h00 NY, puis vendredi → samedi → dimanche → lundi à minuit NY', () => {
  const at = (day: string, h: number, m: number, s = 0) => dayInfoAt(nyToEpoch(day, h, m) + s * 1000);
  assert.equal(ACTIVATION_DAY, '2026-12-02');
  const before = at('2026-12-01', 23, 59, 59);
  assert.equal(before.active, false);
  assert.equal(before.mode, 'normal');
  assert.deepEqual(at('2026-11-29', 12, 0), { day: '2026-11-29', weekday: 0, active: false, mode: 'normal', scheduled: 'prudent' }, 'dimanche avant activation : rien ne change');
  assert.deepEqual(at('2026-12-02', 0, 0), { day: '2026-12-02', weekday: 3, active: true, mode: 'normal', scheduled: 'normal' });
  assert.equal(at('2026-12-04', 23, 59, 59).mode, 'normal', 'vendredi 23h59:59');
  assert.equal(at('2026-12-05', 0, 0).mode, 'surveillance', 'samedi 00h00');
  assert.equal(at('2026-12-05', 23, 59, 59).mode, 'surveillance');
  assert.equal(at('2026-12-06', 0, 0).mode, 'prudent', 'dimanche 00h00');
  assert.equal(at('2026-12-06', 23, 59, 59).mode, 'prudent');
  assert.equal(at('2026-12-07', 0, 0).mode, 'normal', 'lundi 00h00');
  // week-ends qui encadrent les changements d'heure américains de 2027 (14/03 et 07/11 sont des dimanches)
  assert.equal(at('2027-03-13', 23, 59, 59).mode, 'surveillance');
  assert.equal(at('2027-03-14', 0, 0).mode, 'prudent');
  assert.equal(at('2027-03-14', 3, 30).mode, 'prudent', 'après le passage 02h → 03h');
  assert.equal(at('2027-03-15', 0, 0).mode, 'normal');
  assert.equal(at('2027-11-07', 1, 30).mode, 'prudent', 'heure répétée 01h–02h');
  assert.equal(nyToEpoch('2027-11-08', 0) - nyToEpoch('2027-11-07', 0), 25 * 3600_000, 'dimanche de 25 h');
  assert.equal(nyToEpoch('2027-03-15', 0) - nyToEpoch('2027-03-14', 0), 23 * 3600_000, 'dimanche de 23 h');
  assert.equal(dayInfoAt(nyToEpoch('2026-12-06', 12, 0), false).mode, 'normal', 'V4_JOURS=off');
});

// ─────────────── plateforme ───────────────
interface St {
  base: number;
  quote: number;
}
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
/** 16 min de calme puis poussée d'achats ; `sellMid` = une vente de 1,5 SOL au milieu ; `lagMs` = retard du flux pendant la poussée. */
function pump(book: PoolBook, p: Platform, pool: string, slot0: number, o: { sellMid?: boolean; lagMs?: number } = {}): void {
  const st = { base: 1e15, quote: 200e9 };
  let slot = slot0;
  for (let i = 0; i < 61; i++) swap(book, p, pool, (slot += 40), i % 2 === 0, 0.05, st, `calme-${i % 3}`);
  for (let i = 0; i < 10; i++) {
    swap(book, p, pool, (slot += 3), true, 0.8, st, `acheteur-${pool}-${i}`, o.lagMs);
    if (o.sellMid && i === 4) swap(book, p, pool, (slot += 1), false, 1.5, st, 'vendeur', o.lagMs);
  }
}
const engaged = (a: { orders: unknown[]; open: Map<string, unknown> }) => a.orders.length + a.open.size;
const sizes = (a: { orders: unknown[]; open: Map<string, unknown> }) => [...(a.orders as Array<{ side?: string; size?: number }>).filter((o) => o.side === 'buy'), ...(a.open as Map<string, { size?: number }>).values()].map((o) => o.size);
const grp = (p: Platform, id: string) => {
  const g = p.groups.find((x) => x.def.id === id);
  assert.ok(g, id);
  return g;
};
const at = (day: string, h = 10) => new DayPolicy(true, new SessionClock(nyToEpoch(day, h, 0)));
const officielles = () => catalogue().filter((d) => OFFICIELLES.includes(d.id));

test('jours US : dimanche ⇒ mise × 0,5 pour le jumeau et le portefeuille, recherche et témoins inchangés, limites de perte inchangées', () => {
  const run = (day: string) => {
    const book = new PoolBook();
    const p = new Platform(book, { seed: 21, defs: officielles(), days: at(day) });
    pump(book, p, 'P1', 1000);
    return p;
  };
  const fri = run('2026-12-04');
  const sun = run('2026-12-06');
  assert.equal(sun.sessionDay?.mode, 'prudent');
  assert.equal(fri.sessionDay?.mode, 'normal');
  for (const id of ['C-STRICT']) {
    const f = grp(fri, id);
    const s = grp(sun, id);
    assert.equal(engaged(s.acct), engaged(f.acct), `${id} : recherche identique`);
    assert.deepEqual(sizes(s.acct), sizes(f.acct), 'mise de recherche inchangée');
    assert.deepEqual(s.witnesses.map(engaged), f.witnesses.map(engaged), 'témoins inchangés');
    assert.equal(engaged(s.twin!), 1);
    assert.deepEqual(sizes(s.twin!), [s.acct.size * 0.5], 'jumeau : mise divisée par deux');
    assert.deepEqual(sizes(f.twin!), [f.acct.size], 'vendredi : mise normale');
    assert.equal(s.twin!.s.maxOpen, f.twin!.s.maxOpen, 'pas plus de positions simultanées');
  }
  const pfS = sun.portfolio!;
  const tag = ((pfS.orders as Array<{ tag?: string }>)[0] ?? [...(pfS.open as Map<string, { tag?: string }>).values()][0])?.tag ?? '';
  assert.deepEqual(sizes(pfS), [Object.fromEntries(RISK.members)[tag]! * 0.5], `portefeuille : mise de ${tag} × 0,5`);
  assert.equal(pfS.stopSol, fri.portfolio!.stopSol, 'limite de perte du portefeuille inchangée (en SOL)');
  assert.equal(pfS.s.maxOpen, RISK.maxOpen);
});

test('jours US : samedi ⇒ même mise, mais une grosse vente récente (rug possible) bloque le jumeau ; vendredi il entre', () => {
  const run = (day: string) => {
    const book = new PoolBook();
    const p = new Platform(book, { seed: 22, defs: catalogue().filter((d) => d.id === 'C'), portfolio: false, days: at(day) });
    pump(book, p, 'S1', 1000, { sellMid: true });
    return grp(p, 'C');
  };
  const fri = run('2026-12-04');
  const sat = run('2026-12-05');
  assert.equal(engaged(fri.acct), 1, 'le signal passe C');
  assert.equal(engaged(sat.acct), 1, 'la recherche entre aussi le samedi');
  assert.equal(engaged(fri.twin!), 1);
  assert.equal(engaged(sat.twin!), 0);
  assert.equal(sat.twinVetos['samedi (NY) : filtres de sécurité du jour']?.size, 1);
  // samedi sans grosse vente : mise inchangée
  const book = new PoolBook();
  const p = new Platform(book, { seed: 22, defs: catalogue().filter((d) => d.id === 'C-STRICT'), portfolio: false, days: at('2026-12-05') });
  pump(book, p, 'S2', 1000);
  const g = grp(p, 'C-STRICT');
  assert.deepEqual(sizes(g.twin!), [g.acct.size], 'samedi : mise normale');
});

test('jours US : samedi et dimanche ⇒ aucune entrée si les données sont instables (retard 7 s) ; en semaine le garde habituel (10 s) laisse passer', () => {
  const run = (day: string) => {
    const book = new PoolBook();
    const p = new Platform(book, { seed: 23, defs: catalogue().filter((d) => d.id === 'C-STRICT'), days: at(day) });
    pump(book, p, 'Q1', 1000, { lagMs: 7000 });
    return p;
  };
  for (const [day, tag] of [['2026-12-05', 'samedi'], ['2026-12-06', 'dimanche']] as const) {
    const p = run(day);
    const g = grp(p, 'C-STRICT');
    assert.equal(engaged(g.acct), 1, 'la recherche mesure');
    assert.equal(engaged(g.twin!), 0);
    assert.equal(g.twinVetos[`${tag} (NY) : données instables, aucune entrée`]?.size, 1);
    assert.equal(engaged(p.portfolio!), 0, 'portefeuille : aucune entrée');
  }
  assert.equal(engaged(grp(run('2026-12-03'), 'C-STRICT').twin!), 1, 'jeudi : entrée');
});

test('jours US : désactivé (V4_JOURS=off) ou avant le 02/12 ⇒ comportement d’avant, à l’identique', () => {
  const runIt = (o: { days?: DayPolicy; gate?: HourGate }) => {
    const book = new PoolBook();
    const p = new Platform(book, { seed: 24, defs: officielles(), ...o });
    for (let k = 0; k < 3; k++) pump(book, p, `O${k}`, 1000 + k * 4000);
    return p;
  };
  const sig = (p: Platform) => JSON.stringify([...p.groups.map((g) => [g.acct, ...g.witnesses].map((x) => [x.orders, [...x.open.keys()]])), p.portfolio!.orders]);
  const base = runIt({});
  const off = runIt({ days: new DayPolicy(false, new SessionClock(nyToEpoch('2026-12-06', 10))) });
  assert.ok(off.groups.every((g) => !g.twin), 'aucun jumeau');
  assert.equal(sig(off), sig(base));
  const early = runIt({ days: at('2026-11-29') });
  assert.equal(early.sessionDay?.active, false);
  assert.equal(sig(early), sig(base), 'avant activation : portefeuille et recherche identiques');
  // un dimanche actif ne touche jamais la recherche ni les témoins
  const sun = runIt({ days: at('2026-12-06') });
  assert.equal(JSON.stringify(sun.groups.map((g) => [g.acct, ...g.witnesses].map((x) => [x.orders, [...x.open.keys()]]))), JSON.stringify(base.groups.map((g) => [g.acct, ...g.witnesses].map((x) => [x.orders, [...x.open.keys()]]))));
});

test('jours US : calendrier horaire et jour se cumulent — créneau N2 un dimanche : filtres renforcés ET mise × 0,5', () => {
  const book = new PoolBook();
  const clock = new HourGate('fixe', undefined, nyToEpoch('2026-12-06', 10, 0)); // 16h Paris = « tests contrôlés » (N2)
  const p = new Platform(book, { seed: 25, defs: catalogue().filter((d) => d.id === 'C-STRICT'), portfolio: false, gate: clock, days: new DayPolicy(true, clock) });
  pump(book, p, 'K1', 1000);
  const g = grp(p, 'C-STRICT');
  assert.equal(p.levelOf('C-STRICT', 0), 2);
  assert.equal(p.sessionDay?.mode, 'prudent');
  assert.deepEqual(sizes(g.twin!), [g.acct.size * 0.5], 'N2 (filtres renforcés passés) + dimanche : mise × 0,5');
});

// ─────────────── bilan par jour ───────────────
test('jours US : bilan — trades rangés par jour de New York de l’ACHAT, comparatif lun–ven / samedi / dimanche, positions évitées', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jus-'));
  const tr = (account: string, entryMs: number, pnlPct: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ account, entryTc: 0, exitTc: 60_000, solIn: 0.25, pnlSol: (0.25 * pnlPct) / 100, pnlPct, at: new Date(entryMs + 60_000).toISOString(), ...extra });
  const lines: string[] = [];
  // samedi 05/12 21h NY = dimanche 06/12 03h Paris : doit compter pour SAMEDI
  lines.push(tr('C', nyToEpoch('2026-12-05', 21, 0), 8), tr('C', nyToEpoch('2026-12-05', 21, 5), -60), tr('C@horaire', nyToEpoch('2026-12-05', 21, 0), 8));
  // dimanche 06/12 10h NY
  lines.push(tr('C', nyToEpoch('2026-12-06', 10, 0), -5), tr('C-hasard-1', nyToEpoch('2026-12-06', 10, 0), 2), tr('PORTEFEUILLE', nyToEpoch('2026-12-06', 10, 0), 4, { dataGap: true }));
  // vendredi 04/12
  lines.push(tr('C', nyToEpoch('2026-12-04', 9, 0), 10), tr('C', nyToEpoch('2026-12-04', 9, 30), 10));
  writeFileSync(join(dir, 'trades-2026-12-06.jsonl'), lines.join('\n') + '\n');
  writeFileSync(
    join(dir, 'horaire-sessions-2026-12-06.jsonl'),
    [
      JSON.stringify({ day: '2026-12-06', label: '2026-12-06 session 3h00', id: 'C@horaire', gaps: 2, vetos: { 'samedi (NY) : filtres de sécurité du jour': 3 } }),
      JSON.stringify({ day: '2026-12-06', label: '2026-12-06 session 16h00', id: 'C@horaire', gaps: 1, vetos: { 'dimanche (NY) : données instables, aucune entrée': 5 }, jourUS: dayInfoAt(nyToEpoch('2026-12-06', 10)) }),
    ].join('\n') + '\n',
  );
  const b = await load(dir);
  const sat = b.trades.filter((t) => t.day === '2026-12-05');
  assert.equal(sat.length, 3, 'achat à 03h Paris le dimanche = samedi à New York');
  assert.ok(b.trades.some((t) => t.account === 'C · témoins'), 'témoins agrégés');
  assert.equal(b.days.get('2026-12-05')?.avoided['C@horaire'], 3, 'séance de 03h Paris (libellé) rangée au samedi NY');
  assert.equal(b.days.get('2026-12-06')?.avoided['C@horaire'], 5);
  assert.equal(b.days.get('2026-12-05')?.mode, 'surveillance');
  assert.equal(b.days.get('2026-12-06')?.mode, 'prudent');
  const s = stats(b.trades.filter((t) => t.account === 'C' && t.day === '2026-12-05'));
  assert.equal(s.rugs, 1);
  assert.equal(s.wins, 1);
  assert.ok(Math.abs(s.pf - 0.02 / 0.15) < 1e-9, 'PF = gains / pertes');
  assert.ok(Math.abs(s.maxDdSol + 0.15) < 1e-9, 'drawdown = −0,15 SOL');
  const out = join(dir, 'bilan.md');
  writeBilan(b, out);
  const md = readFileSync(out, 'utf8');
  assert.match(md, /America\/New_York/);
  assert.match(md, /\| C \| samedi \| 1 \| 2 \(1 \/ 1\) \|/);
  assert.match(md, /insuffisant \(1 j < 4\)/, 'une seule journée : aucune conclusion');
  assert.match(md, /### samedi 2026-12-05 — normal \+ surveillance renforcée/);
  assert.match(md, /### dimanche 2026-12-06 — prudent/);
  assert.match(md, /Aucun passage en argent réel/);
});

test('jours US : le rejeu suit l’heure de la séance rejouée (pas l’horloge de la machine)', () => {
  const clock = new SessionClock(parisToEpoch('2026-12-06', 5, 30)); // dimanche 05h30 Paris = samedi 23h30 NY
  const pol = new DayPolicy(true, clock);
  clock.mark(1_000_000);
  assert.equal(pol.at(1_000_000).mode, 'surveillance');
  assert.equal(pol.at(1_000_000 + 31 * 60_000).mode, 'prudent', '31 min plus tard : minuit NY passé');
});
