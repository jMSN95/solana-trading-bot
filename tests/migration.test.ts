import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Swap } from '../src/2-parser/pumpswap';
import type { Pos } from '../src/bot-e/trader';
import { MIG, MigrationWatch, migrationX5 } from '../src/v4/migration';
import { catalogue } from '../src/v4/strategies';

// heure des blocs : 10/12/2026 12:00:00 UTC (minute 0 de l'heure)
const H = Date.UTC(2026, 11, 10, 12, 0, 0);
const sw = (pool: string, t: number, isBuy = true): Swap => ({ isBuy, pool, user: 'u', base: 1, quote: 1e8, poolBase: 1e9, poolQuote: 7e10, feeBps: 30, chainTs: t, slot: 0, receivedAt: t });
const orient = (p: string) => (p.startsWith('B') ? 'base-sol' : 'quote-sol');

/** Échauffement passé : un swap d'un autre pool à 12:00:00, puis le pool testé à partir de `t0`. */
function watch(o: ConstructorParameters<typeof MigrationWatch>[0] = { orientation: orient }) {
  const w = new MigrationWatch(o);
  w.observe(sw('autre', H));
  return w;
}
const buys = (w: MigrationWatch, pool: string, t0: number, n: number, stepMs = 1000) => {
  for (let i = 0; i < n; i++) w.observe(sw(pool, t0 + i * stepMs));
};

test('MIG-X5 : 20 achats dans la 1re minute → entrée au 1er swap après la clôture de la minute suivante, une seule fois', () => {
  const w = watch();
  const t0 = H + 10 * 60_000; // 12:10:00
  buys(w, 'P', t0, 20);
  assert.equal(w.counts.signals, 1);
  w.observe(sw('P', t0 + 90_000));
  assert.equal(w.due('P'), false, '12:11:30 : minute suivante pas encore close');
  w.observe(sw('P', t0 + 120_000));
  assert.equal(w.due('P'), true, '12:12:00 : clôture de la minute suivante');
  w.observe(sw('P', t0 + 121_000));
  assert.equal(w.due('P'), false, 'une seule entrée par pool');
});

test('MIG-X5 : 19 achats ne suffisent pas ; les ventes ne comptent pas ; signal en 3e minute refusé', () => {
  const w = watch();
  const t0 = H + 10 * 60_000;
  buys(w, 'P', t0, 19);
  w.observe(sw('P', t0 + 30_000, false));
  assert.equal(w.counts.signals, 0);
  // 2e minute : 20 achats → signal accepté (1re ou 2e minute)
  buys(w, 'P', t0 + 60_000, 20, 500);
  assert.equal(w.counts.signals, 1);
  const w2 = watch();
  w2.observe(sw('Q', t0, false));
  buys(w2, 'Q', t0 + 120_000, 25, 500); // 3e minute
  assert.equal(w2.counts.signals, 0);
});

test('MIG-X5 : entrée abandonnée si le pool ne bouge plus pendant la minute prévue (jamais d\'entrée en retard)', () => {
  const w = watch();
  const t0 = H + 10 * 60_000;
  buys(w, 'P', t0, 20);
  w.observe(sw('P', t0 + 3 * 60_000 + 5_000)); // premier swap après 12:13:00 : trop tard
  assert.equal(w.due('P'), false);
  assert.equal(w.counts.late, 1);
});

test('MIG-X5 : échauffement de 3 min en début de séance et pools des séances précédentes ignorés', () => {
  const w = new MigrationWatch({ orientation: orient, knownBefore: (p) => p === 'VIEUX' });
  buys(w, 'TOT', H, 25); // vu dans les 3 premières minutes de la séance
  w.observe(sw('TOT', H + 120_000));
  assert.equal(w.due('TOT'), false);
  const t0 = H + 10 * 60_000;
  buys(w, 'VIEUX', t0, 25);
  w.observe(sw('VIEUX', t0 + 120_000));
  assert.equal(w.due('VIEUX'), false);
  assert.deepEqual([w.counts.ignoredWarmup, w.counts.ignoredKnown], [1, 1]);
});

test('MIG-X5 : refus base-sol / sens inconnu et fin d\'heure ; témoins limités aux jeunes pools quote-sol', () => {
  const w = watch({ orientation: (p) => (p === 'X' ? undefined : orient(p)) });
  const def = migrationX5(w);
  const [lp, late] = def.checks.map(([, c]) => c);
  const m = {} as never;
  assert.equal(lp!(m, 'Q', 0, 0.5), null);
  assert.equal(lp!(m, 'B', 0, 0.5), 'x');
  assert.equal(lp!(m, 'X', 0, 0.5), 'x');
  w.observe(sw('Q', H + 54 * 60_000 + 59_000));
  assert.equal(late!(m, 'Q', 0, 0.5), null, 'hh:54:59 : permis');
  w.observe(sw('Q', H + 55 * 60_000));
  assert.equal(late!(m, 'Q', 0, 0.5), 'x', 'hh:55 : refusé');
  assert.equal(def.eligible(m, 'Q'), true);
  w.observe(sw('autre', H + 59 * 60_000));
  assert.equal(def.eligible(m, 'Q'), false, 'plus de 3 min : plus un jeune pool');
  assert.equal(def.eligible(m, 'B'), false);
});

test('MIG-X5 : sortie à ×5 (marge de frais) ou 15 min RÉELLES (heure des blocs, pas le temps chaîne du code)', () => {
  const w = watch();
  const exit = migrationX5(w).policy!({} as never);
  const p = { pool: 'P', entryPx: 1, peakPx: 1, entryTc: 0, tokens: 1 } as unknown as Pos;
  w.observe(sw('autre', H + 600_000));
  assert.equal(exit(p, 0, 4.9), null); // 1re vue : instant d'entrée relevé
  assert.equal(exit(p, 0, 5.0), null, '×5 brut ne couvre pas les frais');
  assert.equal(exit(p, 0, 5.06)?.reason, 'TP ×5');
  // temps chaîne du code très avancé, temps réel 14 min 59 s : on garde
  w.observe(sw('autre', H + 600_000 + 14 * 60_000 + 59_000));
  assert.equal(exit(p, 10 ** 9, 1.2), null);
  w.observe(sw('autre', H + 600_000 + 15 * 60_000));
  assert.equal(exit(p, 0, 0.3)?.reason, 'durée max (15 min réelles)');
  assert.equal(exit(p, 0, 0.3)?.fraction, 1);
});

test('MIG-X5 : compte hors catalogue, mise et positions de l\'étude, témoins à part', () => {
  const def = migrationX5(new MigrationWatch());
  assert.equal(def.id, 'MIG-X5');
  assert.equal(def.size, MIG.size);
  assert.equal(def.session.maxOpen, MIG.maxOpen);
  assert.ok(def.ownWitnessRng && def.policy && def.observe);
  assert.ok(!catalogue().some((d) => d.id === def.id));
});

test('MIG-X5 : mémoire bornée pendant une vague de pools (pools terminés gardés comme simples noms)', () => {
  const w = watch();
  for (let i = 0; i < 6000; i++) w.observe(sw(`p${i}`, H + 10 * 60_000 + i * 100)); // 10 min de pools à un seul swap
  assert.ok(w.tracked < 4000, `${w.tracked} pools encore suivis`);
  w.observe(sw('p1', H + 21 * 60_000)); // revu plus tard : jamais « nouveau »
  buys(w, 'p1', H + 21 * 60_000, 25);
  assert.equal(w.counts.signals, 0);
});
