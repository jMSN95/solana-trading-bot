import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { positionSol } from '../src/bot-e/params';
import { PoolAge } from '../src/v4/pool-age';
import { catalogue, cVendeursAge, cVendeursMises } from '../src/v4/strategies';

const dir = () => mkdtempSync(join(tmpdir(), 'pool-age-'));

test('âge des pools : garde la première apparition, survit à une nouvelle séance', () => {
  const f = join(dir(), 'v4', 'pool-age.jsonl');
  const a = new PoolAge(f);
  a.observe('P', 1_000);
  a.observe('P', 5_000); // déjà vu : inchangé
  assert.equal(a.ageMs('P', 61_000), 60_000);
  assert.equal(a.ageMs('jamais-vu', 61_000), 0);
  a.flush();
  const b = new PoolAge(f); // séance suivante
  assert.equal(b.ageMs('P', 3_601_000), 3_600_000);
});

test('âge des pools : amorçage au premier démarrage seulement, puis compactage des pools trop vieux', () => {
  const d = dir();
  const seed = join(d, 'seed.jsonl');
  writeFileSync(seed, '{"pool":"VIEUX","tc":0}\n{"pool":"S","tc":100}\n{"pool":"S","tc":50}\nligne-cassée\n');
  const f = join(d, 'pool-age.jsonl');
  const a = new PoolAge(f, [seed], 1_000);
  assert.equal(a.ageMs('S', 150), 100); // le plus ancien des deux
  a.observe('NEUF', 5_000);
  a.flush();
  const b = new PoolAge(f, [seed], 1_000); // le fichier existe : l'amorce n'est plus relue ; VIEUX et S (> 1 s avant NEUF) oubliés
  assert.equal(b.size, 1);
  assert.equal(b.ageMs('NEUF', 6_000), 1_000);
  assert.ok(!readFileSync(f, 'utf8').includes('VIEUX'));
});

test('compte test C+vendeurs-âge90×2 : C+vendeurs + âge ≤ 90 min, mise 0,5 SOL ; C+vendeurs inchangé', () => {
  const ages = new Map([['jeune', 30 * 60_000], ['vieux', 91 * 60_000]]);
  const def = cVendeursAge({ ageMs: (p) => ages.get(p) ?? 0 });
  const cv = catalogue().find((d) => d.id === 'C+vendeurs');
  assert.ok(cv);
  assert.equal(def.id, 'C+vendeurs-âge90×2');
  assert.equal(def.size, 0.5);
  assert.equal(positionSol(def.session, def.exit.stopLossPct), 0.5);
  assert.equal(positionSol(cv.session, cv.exit.stopLossPct), 0.25);
  assert.deepEqual(def.exit, cv.exit);
  // mêmes filtres que C+vendeurs, dans le même ordre, plus le filtre d'âge à la fin
  assert.deepEqual(def.checks.slice(0, -1).map(([n]) => n), cv.checks.map(([n]) => n));
  const [name, check] = def.checks[def.checks.length - 1] ?? ['', () => null];
  assert.match(name, /90 min/);
  const m = {} as Parameters<typeof check>[0];
  assert.equal(check(m, 'jeune', 0, 0.5), null);
  assert.equal(check(m, 'vieux', 0, 0.5), 'x');
  assert.equal(check(m, 'inconnu', 0, 0.5), null);
  assert.ok(!catalogue().some((d) => d.id === def.id)); // pas dans le catalogue : seulement avec V4_CV_AGE90=on
});

test('compte test C+vendeurs-0,5×8 : mêmes filtres et sorties que C+vendeurs, mise 0,5 SOL, 8 positions', () => {
  const def = cVendeursMises();
  const cv = catalogue().find((d) => d.id === 'C+vendeurs');
  assert.ok(cv);
  assert.equal(def.id, 'C+vendeurs-0,5×8');
  assert.equal(positionSol(def.session, def.exit.stopLossPct), 0.5);
  assert.equal(def.session.maxOpen, 8);
  assert.equal(cv.session.maxOpen, 4);
  assert.deepEqual(def.exit, cv.exit);
  assert.deepEqual(def.checks.map(([n]) => n), cv.checks.map(([n]) => n));
  assert.ok(def.ownWitnessRng);
  assert.ok(!catalogue().some((d) => d.id === def.id));
});
