import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@solana/web3.js';
import { loadSigner, signerWorks } from '../src/5-execution/live/signer';

test('clé du wallet : signer après chargement donne une signature valide (bug du 08/12)', () => {
  const kp = Keypair.generate();
  const s = loadSigner(JSON.stringify([...kp.secretKey]));
  assert.equal(s.publicKey.toBase58(), kp.publicKey.toBase58());
  assert.ok(signerWorks(s));
});

test('clé du wallet : effacer le tableau passé à fromSecretKey casse la signature (ce que faisait l’ancien code)', () => {
  const bytes = Uint8Array.from(Keypair.generate().secretKey);
  const broken = Keypair.fromSecretKey(bytes);
  bytes.fill(0);
  assert.equal(signerWorks(broken), false);
});

test('10/12 : la clé privée n\'est gardée en mémoire qu\'en mode réel (ombre : aucune signature possible)', async () => {
  const { signerAllowed } = await import('../src/5-execution/live/live-trader');
  assert.equal(signerAllowed('reel'), true);
  assert.equal(signerAllowed('ombre'), false);
  assert.equal(signerAllowed('off'), false);
});
