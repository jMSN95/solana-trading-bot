import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BackupGovernor } from '../src/1-data/backup-governor';

const clock = () => {
  let t = Date.parse('2026-11-26T10:00:00+01:00');
  return { now: () => t, add: (ms: number) => (t += ms) };
};
const dir = () => mkdtempSync(join(tmpdir(), 'gov-'));

test('secours : branché quand le flux traîne (> 3 s pendant 5 s), pas au premier pic', () => {
  const c = clock();
  const g = new BackupGovernor({ label: 't', now: c.now, usageDir: dir() });
  for (let i = 0; i < 4; i++) {
    g.primary(8000);
    c.add(1000);
    assert.equal(g.tick(), null);
  }
  let on = false;
  for (let i = 0; i < 3 && !on; i++) {
    g.primary(8000);
    c.add(1000);
    on = g.tick() === 'on';
  }
  assert.ok(on);
  assert.match(g.lastReason, /retard/);
});

test('secours : branché sur silence de 5 s, débranché après 2 min de flux sain', () => {
  const c = clock();
  const g = new BackupGovernor({ label: 't', now: c.now, usageDir: dir() });
  c.add(5000);
  assert.equal(g.tick(), 'on');
  let off = false;
  for (let i = 0; i < 125 && !off; i++) {
    c.add(1000);
    g.primary(600);
    off = g.tick() === 'off';
  }
  assert.ok(off);
  assert.equal(g.activations, 1);
});

test('secours : un flux sain mais en retard garde le secours branché', () => {
  const c = clock();
  const g = new BackupGovernor({ label: 't', now: c.now, usageDir: dir() });
  c.add(5000);
  assert.equal(g.tick(), 'on');
  for (let i = 0; i < 200; i++) {
    c.add(1000);
    g.primary(9000);
    assert.notEqual(g.tick(), 'off');
  }
});

test('secours : plafond de crédits par jour partagé sur disque', () => {
  const c = clock();
  const d = dir();
  const g = new BackupGovernor({ label: 'a', now: c.now, usageDir: d, dailyCredits: 100 });
  c.add(5000);
  assert.equal(g.tick(), 'on');
  g.backupBytes(6e6); // 6 Mo = 120 crédits > 100
  c.add(1000);
  assert.equal(g.tick(), 'off');
  assert.ok(g.budgetBlocked);
  // un autre processus le même jour voit le plafond atteint
  const h = new BackupGovernor({ label: 'b', now: c.now, usageDir: d, dailyCredits: 100 });
  c.add(10_000);
  assert.equal(h.tick(), null);
  assert.ok(h.creditsToday() >= 100);
});

test('secours : requêtes RPC Helius (rattrapage) comptées dans le plafond du jour, partagé sur disque', () => {
  const c = clock();
  const d = dir();
  const g = new BackupGovernor({ label: 't', now: c.now, usageDir: d, dailyCredits: 1000 });
  g.rpcCredits(150);
  assert.equal(Math.round(g.creditsToday()), 150);
  assert.equal(g.wouldExceed(800), false);
  assert.equal(g.wouldExceed(900), true);
  g.rpcCredits(100); // ≥ 200 : enregistré
  const autre = new BackupGovernor({ label: 'autre', now: c.now, usageDir: d, dailyCredits: 1000 });
  assert.equal(Math.round(autre.creditsToday()), 250, 'un autre processus voit la consommation');
});

test('budget Helius : mois de facturation, alertes 70/80/90 % une seule fois, part par bot, relecture partagée', async () => {
  const { writeFileSync } = await import('node:fs');
  const c = clock(); // 26/11 10h
  const d = dir();
  // jours précédents du cycle (cycle au 20) et hors cycle
  writeFileSync(join(d, 'helius-usage-20261121.jsonl'), JSON.stringify({ label: 'x', credits: 600 }) + '\n');
  writeFileSync(join(d, 'helius-usage-20261119.jsonl'), JSON.stringify({ label: 'x', credits: 5000 }) + '\n');
  const g = new BackupGovernor({ label: 'PumpSwap', now: c.now, usageDir: d, dailyCredits: 1000, monthlyCredits: 1000, cycleDay: 20, monthlyStopPct: 95, labelDailyCredits: 200 });
  assert.equal(Math.round(g.creditsThisCycle()), 600, 'le 19/11 est hors du cycle commencé le 20');
  assert.deepEqual(g.alerts(), []);
  g.rpcCredits(150); // 750 / 1000 sur le mois
  assert.deepEqual(g.alerts().map((a) => a.match(/(\d+) % du budget du (\w+)/)?.slice(1).join(' ')), ['70 mois']);
  assert.deepEqual(g.alerts(), [], 'pas deux fois la même alerte');
  assert.match(g.limitHit(60) ?? '', /part du jour de PumpSwap/);
  assert.match(g.limitHit(30) ?? '', /^$|part/);
  g.rpcCredits(150); // 900 sur le mois ⇒ alerte 90 (80 sautée : déjà dépassée)
  assert.deepEqual(g.alerts().map((a) => a.match(/(\d+) %/)?.[1]), ['90']);
  assert.match(g.limitHit(60) ?? '', /plafond du mois|part du jour/);
  // un AUTRE processus consomme : vu en ≤ 15 s (avant : seulement le lendemain)
  const other = new BackupGovernor({ label: 'pump.fun', now: c.now, usageDir: d, dailyCredits: 1000 });
  const base = Math.round(other.creditsToday());
  writeFileSync(join(d, 'helius-usage-20261126.jsonl'), JSON.stringify({ label: 'z', credits: 100 }) + '\n', { flag: 'a' });
  assert.equal(Math.round(other.creditsToday()), base, 'relu toutes les 15 s, pas à chaque appel');
  c.add(15_000);
  assert.equal(Math.round(other.creditsToday()), base + 100);
});

test('secours : branché tout de suite si tous les flux principaux sont déconnectés, ou instables', () => {
  const c = clock();
  const g = new BackupGovernor({ label: 't', now: c.now, usageDir: dir() });
  g.primary(100);
  g.primariesConnected(0);
  c.add(600);
  assert.equal(g.tick(), 'on');
  assert.match(g.lastReason, /déconnectés/);
  const g2 = new BackupGovernor({ label: 't', now: c.now, usageDir: dir() });
  g2.primary(100);
  g2.primariesConnected(2);
  for (let i = 0; i < 3; i++) g2.primaryDropped();
  assert.equal(g2.tick(), 'on');
  assert.match(g2.lastReason, /instables/);
});

test('budget Helius : répartition adaptative pour que le stock dure 15 jours', async () => {
  const { writeFileSync } = await import('node:fs');
  const c = clock(); // 26/11
  const d = dir();
  // cycle commencé le 21/11 : 5 jours écoulés, 3 M déjà consommés
  writeFileSync(join(d, 'helius-usage-20261121.jsonl'), JSON.stringify({ label: 'x', credits: 3_000_000 }) + '\n');
  const g = new BackupGovernor({ label: 't', now: c.now, usageDir: d, monthlyCredits: 10_000_000, cycleDay: 21, monthlyStopPct: 95, minDays: 15 });
  // (9,5 M − 3 M) / (15 − 5) jours = 650 000 aujourd'hui
  assert.equal(Math.round(g.dailyAllowance() ?? 0), 650_000);
  assert.equal(g.limitHit(600_000), null);
  assert.match(g.limitHit(650_000) ?? '', /allocation du jour \(650000 crédits, pour que le stock dure 15 jours\)/);
  // au-delà de 15 jours : tout le reste est disponible
  c.add(20 * 86_400_000);
  assert.ok((g.dailyAllowance() ?? 0) > 6_000_000);
});

test('secours (04/12) : avec lagForMs 15 s, un pic de retard de 10 s ne branche pas Helius ; 16 s le branchent', () => {
  const c = clock();
  const g = new BackupGovernor({ label: 't', now: c.now, usageDir: dir(), lagForMs: 15_000 });
  for (let i = 0; i < 10; i++) {
    g.primary(5000);
    c.add(1000);
    assert.equal(g.tick(), null);
  }
  for (let i = 0; i < 15; i++) {
    g.primary(300);
    c.add(1000);
    assert.equal(g.tick(), null); // la médiane redescend : jamais branché
  }
  let on = false;
  for (let i = 0; i < 30 && !on; i++) {
    g.primary(5000);
    c.add(1000);
    on = g.tick() === 'on';
  }
  assert.ok(on);
});

test('secours (04/12) : la télémétrie dit pourquoi le secours reste branché', () => {
  const c = clock();
  const g = new BackupGovernor({ label: 't', now: c.now, usageDir: dir() });
  c.add(5000);
  assert.equal(g.tick(), 'on');
  for (let i = 0; i < 5; i++) {
    c.add(1000);
    g.primary(9000);
    g.tick();
  }
  c.add(3000);
  g.tick(); // 3 s sans message : silence
  assert.equal(g.heldBy.retard, 5);
  assert.equal(g.heldBy.silence, 1);
  assert.match(g.telemetry(), /retardPrincipal=9000ms maintien\(s\)=retard 5, silence 1/);
});
