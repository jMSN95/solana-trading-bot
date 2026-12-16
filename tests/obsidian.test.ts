import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeName, splitH2 } from '../src/tools/obsidian-sync';

test('obsidian : découpe par sections ## et noms de fichiers sûrs', () => {
  const s = splitH2('# Titre\nintro\n## 1. Sécurité\na\n## 2. Données / horloge\nb\nc\n');
  assert.deepEqual(s, [
    { title: '1. Sécurité', body: 'a' },
    { title: '2. Données / horloge', body: 'b\nc' },
  ]);
  assert.equal(safeName('2. Données / horloge : `x` [a] #b'), '2. Données - horloge - x -a- -b');
  assert.ok(safeName('x'.repeat(200)).length <= 90);
});

test('obsidian : écriture incrémentale, nettoyage des notes disparues, montants signés, bilan de séance', async () => {
  const { mkdtempSync, writeFileSync, existsSync, mkdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { writeIfChanged, prune, signed, sessionFacts } = await import('../src/tools/obsidian-sync');
  const d = mkdtempSync(join(tmpdir(), 'obs-'));
  const f = join(d, 'a.md');
  assert.equal(writeIfChanged(f, 'x'), true);
  assert.equal(writeIfChanged(f, 'x'), false, 'contenu identique : pas de réécriture');
  assert.equal(writeIfChanged(f, 'y'), true);
  mkdirSync(join(d, 'sous'));
  writeFileSync(join(d, 'sous', 'vieille.md'), 'z');
  writeFileSync(join(d, 'garde.txt'), 'pas une note');
  assert.equal(prune(d, new Set([f])), 1);
  assert.ok(!existsSync(join(d, 'sous')), 'dossier vide supprimé');
  assert.ok(existsSync(join(d, 'garde.txt')), 'seules les notes .md sont touchées');
  assert.match(signed(1.234), /bs-pos">\+1\.23 SOL/);
  assert.match(signed(-0.5, 1), /bs-neg">−0\.5 SOL/);
  const facts = sessionFacts('2026-12-03T16:05:07Z swaps=1 x : y\nreconnexions : 0\nretardMedianFluxMs : 401\nexécution réelle : {"mode":"ombre"}\n');
  assert.equal(facts['reconnexions'], '0');
  assert.equal(facts['retardMedianFluxMs'], '401');
  assert.equal(facts['exécution réelle'], '{"mode":"ombre"}');
  assert.equal(Object.keys(facts).length, 3, 'lignes horodatées ignorées');
});
