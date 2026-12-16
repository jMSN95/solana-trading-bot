import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeMetaplexUri, holderStats, ipfsAlternates, safeHttpsUri, Selector, socialsOf } from '../src/tools/token-snapshots';

test('photos : un pool actif est photographié une fois, puis pas avant le délai', () => {
  const s = new Selector({ minReserveSol: 20, minSwaps60s: 3, resnapMs: 30 * 60_000 });
  assert.equal(s.feed('P', 0, 50), false);
  assert.equal(s.feed('P', 1000, 50), false);
  assert.equal(s.feed('P', 2000, 50), true); // 3 swaps en 60 s
  assert.equal(s.feed('P', 3000, 50), false); // déjà photographié
  assert.equal(s.feed('P', 31 * 60_000, 50), false); // 1 seul swap dans la minute
  assert.equal(s.feed('P', 31 * 60_000 + 1, 50), false);
  assert.equal(s.feed('P', 31 * 60_000 + 2, 50), true);
  const r = new Selector({ minReserveSol: 20, minSwaps60s: 1, resnapMs: 0 });
  assert.equal(r.feed('Q', 0, 10), false); // réserve trop petite
});

test('photos : détenteurs, coffre du pool à part, part du créateur', () => {
  const h = holderStats(
    [
      { owner: 'POOL', amount: 600 },
      { owner: 'DEV', amount: 100 },
      { owner: 'A', amount: 50 },
      { owner: 'B', amount: 30 },
    ],
    1000,
    'POOL',
    'DEV',
  );
  assert.equal(h.poolShare, 0.6);
  assert.equal(h.top1, 0.1);
  assert.equal(Math.round(h.top5 * 1000), 180);
  assert.equal(h.creatorShare, 0.1);
  assert.equal(h.nTop, 3);
  assert.equal(holderStats([], 0, 'P').top10, 0);
});

test('photos : URI de métadonnées Metaplex et réseaux sociaux', () => {
  const s = (x: string) => {
    const b = Buffer.alloc(4 + x.length);
    b.writeUInt32LE(x.length, 0);
    b.write(x, 4);
    return b;
  };
  const d = Buffer.concat([Buffer.alloc(65), s('Chien\0\0'), s('DOG'), s('https://ipfs.io/ipfs/abc\0\0\0')]);
  assert.deepEqual(decodeMetaplexUri(d), { name: 'Chien', symbol: 'DOG', uri: 'https://ipfs.io/ipfs/abc' });
  assert.equal(decodeMetaplexUri(Buffer.alloc(10)), null);
  assert.deepEqual(socialsOf({ twitter: 'https://x.com/dog', telegram: '', website: 'https://dog.xyz' }), { twitter: true, telegram: false, website: true });
  assert.deepEqual(socialsOf({ extensions: { telegram: 'https://t.me/dog' } }), { twitter: false, telegram: true, website: false });
  assert.deepEqual(socialsOf(null), { twitter: false, telegram: false, website: false });
});

test('photos : seules les URI https publiques sont lues', () => {
  assert.equal(safeHttpsUri('https://ipfs.io/ipfs/x')?.hostname, 'ipfs.io');
  assert.equal(safeHttpsUri('ipfs://bafy')?.hostname, 'ipfs.io');
  assert.equal(safeHttpsUri('http://ipfs.io/x'), null);
  assert.equal(safeHttpsUri('https://localhost/x'), null);
  assert.equal(safeHttpsUri('https://192.168.1.1/x'), null);
  assert.equal(safeHttpsUri('https://[::1]/x'), null);
  assert.equal(safeHttpsUri('pas une uri'), null);
});

test('photos : une URI IPFS est essayée sur 3 passerelles, les autres telles quelles', () => {
  const a = ipfsAlternates(new URL('https://ipfs.io/ipfs/bafy123')).map((u) => u.hostname);
  assert.equal(new Set(a).size, 3);
  assert.deepEqual(ipfsAlternates(new URL('https://ex.com/meta.json')).map(String), ['https://ex.com/meta.json']);
});
