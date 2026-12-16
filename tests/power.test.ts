import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePmset, powerLevel, powerText } from '../src/6-monitoring/power';

const AC = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=7471203)\t1%; charging; 2:22 remaining present: true\n";
const BATT = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=7471203)\t57%; discharging; 3:10 remaining present: true\n";
const LOW = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=7471203)\t18%; discharging; 0:40 remaining present: true\n";

test('alimentation : lecture de pmset (secteur, batterie, critique)', () => {
  assert.deepEqual(parsePmset(AC), { onBattery: false, pct: 1 });
  assert.deepEqual(parsePmset(BATT), { onBattery: true, pct: 57 });
  assert.equal(parsePmset('rien'), null);
  assert.equal(powerLevel(parsePmset(AC)!, 20), 'secteur', 'sur secteur même à 1 % : rien à faire');
  assert.equal(powerLevel(parsePmset(BATT)!, 20), 'batterie');
  assert.equal(powerLevel(parsePmset(LOW)!, 20), 'critique');
  assert.match(powerText('batterie', parsePmset(BATT)!, 20), /SUR BATTERIE \(57 %\).*achats réels refusés/);
  assert.match(powerText('critique', parsePmset(LOW)!, 20), /CRITIQUE \(18 %\).*vendues/);
});
