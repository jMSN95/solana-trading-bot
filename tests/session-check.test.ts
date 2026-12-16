import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkPreviousSession, previousWithoutBilan, sessionLabel } from '../src/6-monitoring/session-check';

test('séance précédente sans bilan : la dernière (en cours) est ignorée', () => {
  const logs: Record<string, string> = {
    'pumpswap-session-20261206-1700.txt': '… sortie du processus (code 0)',
    'pumpswap-session-20261206-1800.txt': 'version du code … arrêt demandé',
    'pumpswap-session-20261206-1900.txt': 'version du code',
    'session-20261206-1800.txt': 'pump.fun',
  };
  assert.equal(previousWithoutBilan(Object.keys(logs), (n) => logs[n]!), 'pumpswap-session-20261206-1800.txt');
  logs['pumpswap-session-20261206-1800.txt'] += ' sortie du processus (code 0)';
  assert.equal(previousWithoutBilan(Object.keys(logs), (n) => logs[n]!), undefined);
  assert.equal(previousWithoutBilan(['pumpswap-session-20261206-1900.txt'], () => ''), undefined);
  assert.equal(sessionLabel('pumpswap-session-20261206-1800.txt'), '06/12 18h00');
});

test('alerte une seule fois par séance, jamais pour un journal ancien', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bilan-'));
  writeFileSync(join(dir, 'pumpswap-session-20261206-1800.txt'), 'tué');
  writeFileSync(join(dir, 'pumpswap-session-20261206-1900.txt'), 'en cours');
  const memo = join(dir, 'memo.json');
  assert.equal(checkPreviousSession(dir, memo), '06/12 18h00');
  assert.equal(checkPreviousSession(dir, memo), undefined); // déjà signalée
  const dir2 = mkdtempSync(join(tmpdir(), 'bilan-'));
  writeFileSync(join(dir2, 'pumpswap-session-20261206-1800.txt'), 'tué');
  writeFileSync(join(dir2, 'pumpswap-session-20261206-1900.txt'), 'en cours');
  assert.equal(checkPreviousSession(dir2, join(dir2, 'm.json'), Date.now() + 4 * 3600_000), undefined); // > 3 h
});
