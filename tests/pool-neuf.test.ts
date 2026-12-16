import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Swap } from '../src/2-parser/pumpswap';
import type { Pos } from '../src/bot-e/trader';
import { PN, PNA, PoolNeufWatch, pnaSize, poolNeuf30, poolNeuf30A } from '../src/v4/pool-neuf';

const H = Date.UTC(2026, 11, 10, 12, 0, 0);
/** Achat de 0,1 SOL dans un pool de `q` SOL (réserve AVANT le swap). */
const sw = (pool: string, t: number, isBuy = true, solAmt = 0.1, q = 68): Swap => ({ isBuy, pool, user: 'u', base: 1, quote: solAmt * 1e9, poolBase: 1e15, poolQuote: q * 1e9, feeBps: 125, chainTs: t, slot: 0, receivedAt: t });
const orient = (p: string) => (p.startsWith('B') ? 'base-sol' : 'quote-sol');
function watch(o: ConstructorParameters<typeof PoolNeufWatch>[0] = { orientation: orient }) {
  const w = new PoolNeufWatch(o);
  w.observe(sw('autre', H));
  return w;
}
const T0 = H + 10 * 60_000; // 12:10:00, échauffement passé

test('PN-30 : 20 achats dans la 1re minute, réserve et ventes dans les limites → entrée au 1er swap après la clôture, une seule fois', () => {
  const w = watch();
  for (let i = 0; i < 20; i++) w.observe(sw('P', T0 + i * 1000));
  w.observe(sw('P', T0 + 30_000, false, 0.5)); // ventes 0,5 / achats 2 = 25 %
  assert.equal(w.counts.signals, 1);
  assert.equal(w.due('P'), false, 'minute pas encore close');
  w.observe(sw('P', T0 + 61_000));
  assert.equal(w.due('P'), true);
  w.observe(sw('P', T0 + 62_000));
  assert.equal(w.due('P'), false, 'une seule entrée par pool');
  assert.equal(w.counts.entries, 1);
});

test('PN-30 : trop de ventes (> 52,74 % des achats) ou réserve hors 20-80 SOL → refus', () => {
  const w = watch();
  for (let i = 0; i < 20; i++) w.observe(sw('V', T0 + i * 1000));
  w.observe(sw('V', T0 + 30_000, false, 1.2)); // 1,2 / 2 = 60 %
  w.observe(sw('V', T0 + 61_000));
  assert.equal(w.due('V'), false);
  assert.equal(w.counts.refusedSells, 1);
  for (let i = 0; i < 20; i++) w.observe(sw('Q', T0 + i * 1000, true, 0.1, 90));
  w.observe(sw('Q', T0 + 61_000, true, 0.1, 90));
  assert.equal(w.due('Q'), false);
  assert.equal(w.counts.refusedQuote, 1);
});

test('PN-30 : la clôture fige l\'état de fin de minute (les ventes de la minute suivante ne comptent pas)', () => {
  const w = watch();
  for (let i = 0; i < 20; i++) w.observe(sw('P', T0 + i * 1000));
  w.observe(sw('P', T0 + 61_000, false, 5)); // grosse vente APRÈS la clôture : pas dans la décision
  assert.equal(w.due('P'), true);
});

test('PN-30 : 19 achats ne suffisent pas ; signal en 3e minute refusé ; entrée en retard abandonnée', () => {
  const w = watch();
  for (let i = 0; i < 19; i++) w.observe(sw('P', T0 + i * 1000));
  w.observe(sw('P', T0 + 61_000));
  assert.equal(w.counts.signals, 0);
  const w2 = watch();
  w2.observe(sw('Q', T0, false, 0.01));
  for (let i = 0; i < 25; i++) w2.observe(sw('Q', T0 + 120_000 + i * 500));
  assert.equal(w2.counts.signals, 0);
  const w3 = watch();
  for (let i = 0; i < 20; i++) w3.observe(sw('R', T0 + i * 1000));
  w3.observe(sw('R', T0 + 3 * 60_000));
  assert.equal(w3.due('R'), false);
  assert.equal(w3.counts.late, 1);
});

test('PN-30 : échauffement de 3 min et pools des séances précédentes ignorés', () => {
  const w = new PoolNeufWatch({ orientation: orient, knownBefore: (p) => p === 'K' });
  for (let i = 0; i < 20; i++) w.observe(sw('W', H + i * 1000)); // vu pendant l'échauffement
  w.observe(sw('W', H + 61_000));
  assert.equal(w.due('W'), false);
  for (let i = 0; i < 20; i++) w.observe(sw('K', T0 + i * 1000));
  w.observe(sw('K', T0 + 61_000));
  assert.equal(w.due('K'), false);
  assert.equal(w.counts.ignoredWarmup, 1);
  assert.equal(w.counts.ignoredKnown, 1);
});

test('PN-30 : sortie +30 % net, −50 % net ou 30 min réelles ; compte et contrôles', () => {
  const w = watch();
  const def = poolNeuf30(w);
  assert.equal(def.id, 'PN-30');
  assert.equal(def.size, PN.size);
  const pol = def.policy!(undefined as never);
  const pos = { entryPx: 1 } as Pos;
  w.realNow = T0;
  assert.equal(pol(pos, 0, 1.2), null);
  assert.match(pol(pos, 0, 1.34)!.reason, /TP/);
  const pos2 = { entryPx: 1 } as Pos;
  assert.equal(pol(pos2, 0, 0.6), null);
  assert.match(pol(pos2, 0, 0.5)!.reason, /stop/);
  const pos3 = { entryPx: 1 } as Pos;
  pol(pos3, 0, 1);
  w.realNow = T0 + 30 * 60_000;
  assert.match(pol(pos3, 0, 1)!.reason, /durée/);
  const [nameQ, chkQ] = def.checks![0]!;
  assert.match(nameQ, /migré/);
  assert.equal(chkQ(undefined as never, 'Bxx', undefined as never, undefined as never), 'x');
  assert.equal(chkQ(undefined as never, 'Pxx', undefined as never, undefined as never), null);
});

test('PN-30-A : mise 0,05 si un acheteur pèse > 35 % ou si peu de petits achats, sinon 0,1', () => {
  assert.equal(pnaSize({ quoteSol: 70, sellRatio: 0.2, topShare: 0.4, smallShare: 0.5, sellsInMinute: 0, sigma: 0 }), PNA.smallSize);
  assert.equal(pnaSize({ quoteSol: 70, sellRatio: 0.2, topShare: 0.2, smallShare: 0.05, sellsInMinute: 0, sigma: 0 }), PNA.smallSize);
  assert.equal(pnaSize({ quoteSol: 70, sellRatio: 0.2, topShare: 0.2, smallShare: 0.5, sellsInMinute: 0, sigma: 0 }), PN.size);
  // un seul acheteur (« u ») de 0,1 SOL : part 100 %, aucun petit achat → mise réduite
  const w = watch();
  for (let i = 0; i < 20; i++) w.observe(sw('P', T0 + i * 1000));
  w.observe(sw('P', T0 + 61_000));
  assert.equal(w.due('P'), true);
  assert.equal(poolNeuf30A(w).sizeFor!(undefined as never, 'P'), PNA.smallSize);
});

test('PN-30-A : après +20 % net, le stop remonte au point mort ; sans ça, sortie PN-30 inchangée', () => {
  const w = watch();
  const pol = poolNeuf30A(w).policy!(undefined as never);
  // le compte tient peakPx (plus haut vu) avant chaque appel, comme SessionAccount.onSwap
  const p = { entryPx: 1, peakPx: 1 } as Pos;
  const at = (x: Pos, px: number) => ((x.peakPx = Math.max(x.peakPx, px)), pol(x, 0, px));
  assert.equal(at(p, 1.1), null);
  assert.equal(at(p, 1.2 * PN.costPad), null, 'armé, pas de vente');
  assert.equal(at(p, 1.0)?.reason, 'point mort après +20 %');
  const q = { entryPx: 1, peakPx: 1 } as Pos;
  assert.equal(pol(q, 0, 1.0), null, 'jamais armé : on garde');
  assert.equal(pol(q, 0, 1.3 * PN.costPad)?.reason, 'TP +30 % net');
});


test('PN-30 : un signal de la dernière minute ne donne pas d\'achat après l\'heure pleine (séance finie)', () => {
  const w = watch(); // première vue à 12:00:00
  const def = poolNeuf30(w);
  const sessionOver = def.checks.find(([name]) => name.startsWith('séance terminée'))![1];
  const m = {} as never;
  w.observe(sw('autre', H + 59 * 60_000 + 59_000));
  assert.equal(sessionOver(m, 'P', 0, 0.1), null, '12:59:59 : encore dans la séance');
  w.observe(sw('autre', H + 60 * 60_000));
  assert.equal(sessionOver(m, 'P', 0, 0.1), 'x', '13:00:00 : séance terminée');
  const w2 = new PoolNeufWatch({ orientation: orient });
  w2.observe(sw('autre', H - 2_000)); // premier swap daté de 11:59:58
  w2.observe(sw('autre', H + 30 * 60_000));
  assert.equal(poolNeuf30(w2).checks.find(([n]) => n.startsWith('séance terminée'))![1](m, 'P', 0, 0.1), null, 'séance de 12h malgré un 1er swap de 11:59:58');
});

test('PN : heure d\'entrée et plus haut écrits dans la position, repris tels quels à la séance suivante', () => {
  const w = watch();
  w.realNow = T0;
  const p = { entryPx: 1, peakPx: 1.25 } as Pos;
  assert.equal(poolNeuf30A(w).policy!(undefined as never)(p, 0, 1.1), null);
  assert.equal(p.entryReal, T0);
  // séance suivante : nouvelle surveillance, nouvelle politique, même position (copie JSON)
  const q = JSON.parse(JSON.stringify(p)) as Pos;
  const w2 = watch();
  w2.realNow = T0 + 10 * 60_000;
  const pol2 = poolNeuf30A(w2).policy!(undefined as never);
  assert.equal(pol2(q, 0, 1.0)?.reason, 'point mort après +20 %', 'le +20 % déjà atteint compte encore');
  const r = JSON.parse(JSON.stringify({ ...p, peakPx: 1 })) as Pos;
  w2.realNow = T0 + 30 * 60_000;
  assert.match(pol2(r, 0, 1.05)!.reason, /durée/, '30 min comptées depuis l\'achat, pas depuis la reprise');
  assert.equal(poolNeuf30(w2).carry, true);
});
