import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { PoolBook } from '../src/3-strategy/pumpswap-momentum';
import type { Pos } from '../src/bot-e/trader';
import { Market } from '../src/v4/market';
import { Platform } from '../src/v4/platform';
import { catalogue, cVendeursG4, G4_EXIT, policyOf } from '../src/v4/strategies';

const pos = (entryPx: number, peakPx: number, entryTc = 0, tokens = 100): Pos => ({ pool: 'P', entryPx, peakPx, entryTc, tokens, initialTokens: 100 }) as unknown as Pos;
const g4 = () => policyOf(G4_EXIT)(new Market(new PoolBook()));

test('compte test C+vendeurs-G4 : mêmes filtres et mise que C+vendeurs, hors catalogue', () => {
  const def = cVendeursG4();
  const cv = catalogue().find((d) => d.id === 'C+vendeurs');
  assert.ok(cv && def.policy);
  assert.equal(def.id, 'C+vendeurs-G4');
  assert.equal(def.size, cv.size);
  assert.deepEqual(def.session, cv.session);
  assert.deepEqual(def.checks.map(([n]) => n), cv.checks.map(([n]) => n));
  assert.ok(def.ownWitnessRng);
  assert.ok(!catalogue().some((d) => d.id === def.id || d.policy));
});

test('sortie G4 : stop −5 %, pas de TP fixe, fenêtre 280 s, garde au-delà de +8 % avec trailing 2 %, 10 min', () => {
  const f = g4();
  assert.match(f(pos(1, 1), 10_000, 0.949)?.reason ?? '', /^SL/);
  assert.equal(f(pos(1, 1.3), 10_000, 1.3), null); // +30 % avant la fenêtre : on garde (pas de TP)
  assert.equal(f(pos(1, 1.03), 279_000, 1.02), null); // avant 280 s : rien
  assert.equal(f(pos(1, 1.05), 280_000, 1.04)?.reason, 'fenêtre de rug'); // < +8 % à 280 s : on sort
  assert.equal(f(pos(1, 1.1), 300_000, 1.09), null); // plus haut +10 %, recul < 2 % : on garde
  assert.equal(f(pos(1, 1.1), 300_000, 1.077)?.reason, 'trailing après fenêtre'); // recul > 2 %
  assert.equal(f(pos(1, 1.2), 600_000, 1.2)?.reason, 'durée max');
  assert.equal(f(pos(1, 1.2), 600_000, 1.2)?.fraction, 1);
});

test('plateforme : la politique de sortie est posée sur le compte, ses témoins et son jumeau ; les autres comptes gardent SL/TP', () => {
  const p = new Platform(new PoolBook(), { defs: [...catalogue().filter((d) => d.id === 'C+vendeurs'), cVendeursG4()], portfolio: false, days: { enabled: true } as never });
  const [cv, g] = p.groups;
  assert.ok(cv && g);
  assert.equal(cv.acct.exitPolicy, undefined);
  assert.ok(cv.witnesses.every((w) => w.exitPolicy === undefined));
  assert.ok(g.acct.exitPolicy && g.witnesses.every((w) => w.exitPolicy) && g.twin?.exitPolicy);
});

import { duel, type Row } from '../src/tools/duel-g4';
const r = (id: string, day: string, h: number, pnlSol: number, trades = 10, meanPct = 3): Row => ({ id, day, label: `${day} session ${h}h`, pnlSol, trades, meanPct, rugs: 0, rugLossSol: 0, witnessPct: [1, -1], witnessTrades: [10, 10] });

test('duel G4 : mêmes séances seulement, critères et verdict à partir de 30 séances', () => {
  const rows: Row[] = [r('C+vendeurs', '2026-12-03', 1, 0.3), r('C+vendeurs-G4', '2026-12-03', 1, 0.5, 10, 5), r('C+vendeurs', '2026-12-03', 2, 0.9), r('C', '2026-12-03', 1, 9)];
  const d = duel(rows);
  assert.equal(d.sessions, 1); // la séance de 2h n'a pas de G4 : écartée
  assert.equal(d.ref.pnl, 0.3);
  assert.equal(d.test.pnl, 0.5);
  assert.equal(d.verdict, 'en cours');
  assert.equal(d.test.witnessPctPerTrade, 0);
  const many: Row[] = [];
  for (let day = 1; day <= 2; day++) for (let h = 0; h < 20; h++) many.push(r('C+vendeurs', `2026-12-0${day}`, h, 0.3), r('C+vendeurs-G4', `2026-12-0${day}`, h, 0.4, 10, 4));
  const v = duel(many);
  assert.equal(v.sessions, 40);
  assert.equal(v.verdict, 'G4 RETENUE');
  many.push(r('C+vendeurs', '2026-12-03', 0, 0), r('C+vendeurs-G4', '2026-12-03', 0, -0.5)); // pire séance trop mauvaise
  assert.equal(duel(many).verdict, 'G4 NON RETENUE');
});

test('compte test C+vendeurs-G4-E6 : filtres de C+vendeurs + achats nets ≥ 2 % de la réserve, sortie G4, hors catalogue', async () => {
  const { cVendeursG4E6, E6_NET_PCT } = await import('../src/v4/strategies');
  const def = cVendeursG4E6();
  const g = cVendeursG4();
  assert.equal(def.id, 'C+vendeurs-G4-E6');
  assert.equal(E6_NET_PCT, 2);
  assert.equal(def.size, g.size);
  assert.deepEqual(def.session, g.session);
  assert.deepEqual(def.checks.slice(0, -1).map(([n]) => n), g.checks.map(([n]) => n));
  assert.match(def.checks.at(-1)![0], /2 % de la réserve/);
  assert.ok(def.policy && def.ownWitnessRng);
  assert.ok(!catalogue().some((d) => d.id === def.id));
});

test('comptes test LP brûlé (§31) : mêmes stratégies, pools quote-sol seulement (entrée et témoins), hors catalogue', async () => {
  const { lpBurnedAccounts, setOrientationLookup, cVendeursG4E6 } = await import('../src/v4/strategies');
  const [g, s] = lpBurnedAccounts();
  assert.deepEqual([g!.id, s!.id], ['LPB-G4-E6', 'LPB-C-STRICT']);
  const ref = cVendeursG4E6();
  assert.deepEqual(g!.checks.slice(1).map(([n]) => n), ref.checks.map(([n]) => n));
  assert.equal(g!.size, ref.size);
  assert.ok(g!.policy && g!.ownWitnessRng && s!.ownWitnessRng);
  const orient: Record<string, string> = { Q: 'quote-sol', B: 'base-sol' };
  setOrientationLookup((p) => orient[p]);
  const lp = g!.checks[0]![1];
  const m = {} as never;
  assert.equal(lp(m, 'Q', 0, 0.25), null);
  assert.equal(lp(m, 'B', 0, 0.25), 'x');
  assert.equal(lp(m, 'inconnu', 0, 0.25), 'x');
  assert.equal(g!.eligible(m, 'B'), false);
  setOrientationLookup(undefined);
  assert.equal(lp(m, 'Q', 0, 0.25), 'x');
  assert.ok(!catalogue().some((d) => d.id.startsWith('LPB-')));
});
