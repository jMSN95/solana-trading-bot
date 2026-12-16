import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BufferedAppender } from '../src/shared/log-writer';

const lines = Array.from({ length: 5000 }, (_, i) => JSON.stringify({ i, pool: `p${i % 7}`, txt: 'é→√k' }));

test('journal tamponné : mêmes octets, même ordre qu\'un appendFileSync par ligne', () => {
  const d = mkdtempSync(join(tmpdir(), 'lw-'));
  const ref = join(d, 'ref.jsonl');
  for (const l of lines) appendFileSync(ref, l + '\n');
  const w = new BufferedAppender(join(d, 'tamp.jsonl'), { flushMs: 60_000, maxBytes: 10_000 });
  for (const l of lines) w.write(l);
  w.close();
  assert.equal(readFileSync(join(d, 'tamp.jsonl'), 'utf8'), readFileSync(ref, 'utf8'));
  assert.equal(w.lines, lines.length);
  assert.ok(w.writes < lines.length / 10, `${w.writes} écritures`);
});

test('journal tamponné : rien n\'est écrit avant le vidage, tout l\'est au vidage ; écriture directe après fermeture', () => {
  const d = mkdtempSync(join(tmpdir(), 'lw-'));
  const f = join(d, 'a.jsonl');
  const w = new BufferedAppender(f, { flushMs: 60_000, maxBytes: 1 << 20 });
  w.write('{"a":1}');
  assert.equal(existsSync(f), false);
  w.flush();
  assert.equal(readFileSync(f, 'utf8'), '{"a":1}\n');
  w.close();
  w.write('{"b":2}');
  assert.equal(readFileSync(f, 'utf8'), '{"a":1}\n{"b":2}\n');
});

test('journal tamponné : un échec d\'écriture garde les lignes pour le prochain essai', () => {
  const d = mkdtempSync(join(tmpdir(), 'lw-'));
  const w = new BufferedAppender(join(d, 'absent', 'x.jsonl'), { flushMs: 60_000, maxBytes: 1 << 20 });
  w.write('{"a":1}');
  w.flush();
  assert.equal(w.failures, 1);
  w.close();
  assert.equal(w.failures, 2);
});

test('journaux : lecture identique d\'un fichier et de sa version .gz, même par l\'ancien nom', async () => {
  const { writeFileSync, unlinkSync } = await import('node:fs');
  const { gzipSync } = await import('node:zlib');
  const { createInterface } = await import('node:readline');
  const { logStream, resolveLog } = await import('../src/shared/log-files');
  const d = mkdtempSync(join(tmpdir(), 'lf-'));
  const f = join(d, 'pumpswap-x.jsonl');
  const text = lines.join('\n') + '\n';
  writeFileSync(f, text);
  const read = async (p: string) => {
    const out: string[] = [];
    for await (const l of createInterface({ input: logStream(p) })) out.push(l);
    return out;
  };
  const plain = await read(f);
  writeFileSync(`${f}.gz`, gzipSync(text));
  unlinkSync(f);
  assert.equal(resolveLog(f), `${f}.gz`);
  assert.deepEqual(await read(f), plain);
  assert.deepEqual(await read(`${f}.gz`), plain);
  assert.equal(plain.length, lines.length);
});
