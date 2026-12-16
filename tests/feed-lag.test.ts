import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeedLag } from '../src/6-monitoring/feed-lag';

test('retard du flux : médiane glissante, corrigée de l’arrondi à la seconde', () => {
  const f = new FeedLag(100, 5);
  assert.equal(f.medianMs(), null); // pas assez de mesures
  for (const lag of [1500, 1600, 1400, 9000, 1500]) f.add(10_000 + lag, 10_000);
  assert.equal(f.medianMs(), 1000); // médiane 1500 − 500 ; la valeur aberrante (9 s) ne pèse pas
});

test('retard du flux : sans heure de bloc (simulation), aucune mesure', () => {
  const f = new FeedLag(100, 1);
  f.add(5000, undefined);
  assert.equal(f.medianMs(), null);
});
