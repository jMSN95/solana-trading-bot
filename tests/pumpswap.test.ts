import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { after, ammBuy, ammSell, decodeSwap, encodeSwapForTest, type Swap, withOurBase } from '../src/2-parser/pumpswap';
import { ECO_EXEC, type GapFill, gapPolicy, PumpSwapEngine, RULE_A } from '../src/3-strategy/pumpswap-momentum';

test('décodage BuyEvent PumpSwap : montants, réserves, frais cumulés', () => {
  const b64 = encodeSwapForTest({ isBuy: true, chainTs: 1_764_000_000_000, base: 1e9, quote: 2e9, poolBase: 1e12, poolQuote: 100e9, feeBps: 20, protoBps: 5, creatorBps: 5 });
  const s = decodeSwap(b64, 1, 123, 'sig');
  assert.ok(s);
  assert.equal(s.isBuy, true);
  assert.equal(s.feeBps, 30);
  assert.equal(s.poolQuote, 100e9);
  assert.equal(s.slot, 123);
  assert.deepEqual(after(s), { base: 1e12 - 1e9, quote: 102e9 });
  assert.equal(decodeSwap(Buffer.alloc(400).toString('base64'), 1, 1), null);
});

test('AMM : aller-retour immédiat = perte des frais (et un peu d’impact)', () => {
  const [B, Q] = [1e12, 100e9];
  const t = ammBuy(B, Q, 0.25e9, 30);
  const p = withOurBase(B, Q, t);
  const back = ammSell(p.base, p.quote, t, 30);
  const loss = 1 - back / 0.25e9;
  assert.ok(loss > 0.0059 && loss < 0.0062, `perte ${loss}`);
});

function feed(e: PumpSwapEngine, pool: string, slot: number, isBuy: boolean, sol: number, state: { base: number; quote: number }, feeBps = 30): void {
  const quote = sol * 1e9;
  const base = isBuy ? (state.base * quote) / (state.quote + quote) : (state.base * quote) / (state.quote - quote);
  const s: Swap = { isBuy, pool, user: 'u', base, quote, poolBase: state.base, poolQuote: state.quote, feeBps, chainTs: slot * 400, slot, receivedAt: slot * 400 };
  const a = after(s);
  state.base = a.base;
  state.quote = a.quote;
  e.handle(s);
}

test('règle A : signal après 5 SOL nets en 60 s, entrée après délai, TP sur pump', () => {
  const e = new PumpSwapEngine(RULE_A, { ...ECO_EXEC, failureRate: 0, jitterMs: 0 }, 1);
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 60; i++) feed(e, 'P', (slot += 50), i % 2 === 0, 0.05, st); // 60 swaps calmes
  assert.equal(e.signals, 0);
  for (let i = 0; i < 6; i++) feed(e, 'P', (slot += 5), true, 1, st); // 6 SOL d'achats en 12 s
  assert.equal(e.signals, 1);
  feed(e, 'P', (slot += 10), true, 0.1, st); // exécution au premier swap après le délai
  assert.equal(e.momentum.open.size, 1);
  for (let i = 0; i < 20 && e.momentum.trades.length === 0; i++) feed(e, 'P', (slot += 5), true, 4, st);
  const t = e.momentum.trades[0];
  assert.ok(t, 'trade clôturé');
  assert.match(t.reason, /TP/);
  assert.ok(t.pnlSol > 0);
});

test('règle A : jamais sur un pool à 1,25 % de frais', () => {
  const e = new PumpSwapEngine(RULE_A, { ...ECO_EXEC, failureRate: 0 }, 1);
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 60; i++) feed(e, 'Q', (slot += 50), i % 2 === 0, 0.05, st, 125);
  for (let i = 0; i < 10; i++) feed(e, 'Q', (slot += 5), true, 1, st, 125);
  assert.equal(e.signals, 0);
});

test('règle A : stop loss sur dump, perte bornée', () => {
  const e = new PumpSwapEngine(RULE_A, { ...ECO_EXEC, failureRate: 0, jitterMs: 0 }, 1);
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 60; i++) feed(e, 'P', (slot += 50), i % 2 === 0, 0.05, st);
  for (let i = 0; i < 6; i++) feed(e, 'P', (slot += 5), true, 1, st);
  feed(e, 'P', (slot += 10), true, 0.1, st);
  for (let i = 0; i < 30 && e.momentum.trades.length === 0; i++) feed(e, 'P', (slot += 5), false, 2, st);
  const t = e.momentum.trades[0];
  assert.ok(t);
  assert.match(t.reason, /SL/);
  assert.ok(t.pnlPct < 0 && t.pnlPct > -40, `pnl ${t.pnlPct}`);
});

function withGap<T>(mode: GapFill, f: () => T): T {
  const prev = gapPolicy.mode;
  gapPolicy.mode = mode;
  try {
    return f();
  } finally {
    gapPolicy.mode = prev;
  }
}

/** Signal A, puis coupure de 50 s pendant que l'ordre d'achat attend ; après le trou, 10 swaps de `sol` SOL. */
function gapScenario(isBuyAfter: boolean, sol: number) {
  const e = new PumpSwapEngine(RULE_A, { ...ECO_EXEC, failureRate: 0, jitterMs: 0 }, 1);
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 60; i++) feed(e, 'P', (slot += 5), i % 2 === 0, 0.05, st);
  for (let i = 0; i < 6; i++) feed(e, 'P', (slot += 5), true, 1, st);
  assert.equal(e.signals, 1);
  const pre = { ...e.book.get('P')! };
  const staleTokens = ammBuy(pre.base, pre.quote, ECO_EXEC.positionSol * 1e9, 30);
  const pxBefore = pre.quote / pre.base;
  slot += 125;
  for (let i = 0; i < 10; i++) feed(e, 'P', (slot += 1), isBuyAfter, sol, st);
  assert.equal(e.gaps, 1);
  return { e, st, slot, staleTokens, pxBefore };
}

test('trou dans le flux, ancien mode « stale » : exécution sur les réserves d’avant le trou, trade marqué', () => {
  withGap('stale', () => {
    const r = gapScenario(false, 12);
    const { e, st, staleTokens, pxBefore } = r;
    let slot = r.slot;
    const pos = [...e.momentum.open.values()][0];
    assert.ok(pos, 'position ouverte pendant le trou');
    assert.ok(Math.abs(pos.entryPx / pxBefore - 1) < 0.001, 'entrée au prix d’avant le trou');
    assert.ok(Math.abs(pos.tokens / staleTokens - 1) < 1e-9);
    for (let i = 0; i < 20 && e.momentum.trades.length === 0; i++) feed(e, 'P', (slot += 5), false, 1, st);
    assert.equal(e.momentum.trades[0]?.dataGap, true);
  });
});

test('trou dans le flux, mode « worst » : prix monté après le trou ⇒ achat au prix d’après (moins de tokens)', () => {
  withGap('worst', () => {
    // petite hausse après le trou : achat exécuté au premier swap d'après, au prix d'après (plus cher)
    const { e, staleTokens } = gapScenario(true, 1);
    const pos = [...e.momentum.open.values()][0];
    assert.ok(pos, 'position ouverte au premier swap du pool après le trou');
    assert.ok(pos.delayMs > 5000, `délai ${pos.delayMs} : l’ordre a attendu la fin du trou`);
    assert.ok(pos.tokens < staleTokens, `${pos.tokens} tokens contre ${staleTokens} avant le trou`);
    // forte hausse après le trou : l'achat dépasse le slippage max (5 %) et échoue, comme en vrai
    const big = gapScenario(true, 12);
    assert.equal(big.e.momentum.open.size, 0);
    assert.equal(big.e.momentum.failedTx, 1);
  });
});

test('trou dans le flux, mode « worst » : prix baissé après le trou ⇒ achat au prix d’avant (le pire des deux)', () => {
  withGap('worst', () => {
    const r = gapScenario(false, 12);
    const { e, st, staleTokens } = r;
    let slot = r.slot;
    const pos = [...e.momentum.open.values()][0];
    assert.ok(pos);
    assert.ok(Math.abs(pos.tokens / staleTokens - 1) < 1e-9, 'pas de cadeau : on ne profite pas de la baisse pendant le trou');
    for (let i = 0; i < 20 && e.momentum.trades.length === 0; i++) feed(e, 'P', (slot += 5), false, 1, st);
    assert.equal(e.momentum.trades[0]?.dataGap, true);
  });
});

test('trou dans le flux, mode « next » : exécution sur les réserves du premier swap après le trou', () => {
  withGap('next', () => {
    const { e, staleTokens } = gapScenario(false, 12);
    const pos = [...e.momentum.open.values()][0];
    assert.ok(pos);
    assert.ok(pos.tokens > staleTokens * 1.01, 'prix plus bas après le trou ⇒ plus de tokens');
  });
});

test('vrai krach > 50 % : accepté après 3 swaps qui le confirment, la position sort au vrai prix', () => {
  const e = new PumpSwapEngine(RULE_A, { ...ECO_EXEC, failureRate: 0, jitterMs: 0 }, 1);
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 60; i++) feed(e, 'P', (slot += 5), i % 2 === 0, 0.05, st);
  for (let i = 0; i < 6; i++) feed(e, 'P', (slot += 5), true, 1, st);
  feed(e, 'P', (slot += 5), true, 0.1, st);
  assert.equal(e.momentum.open.size, 1);
  for (let i = 0; i < 40 && e.momentum.trades.length === 0; i++) feed(e, 'P', (slot += 3), false, i < 3 ? 60 : 0.5, st);
  const t = e.momentum.trades[0];
  assert.ok(t, 'la position est bien vendue');
  assert.ok(e.book.regimeShifts >= 1);
  assert.ok(t.pnlPct < -40, `vendue au vrai prix d’après krach, pas avant (${t.pnlPct.toFixed(1)} %)`);
});

test('liquidityRemoved : un swap (même énorme) ne fait jamais baisser k ; un retrait de plus de 50 % oui', async () => {
  const { liquidityRemoved } = await import('../src/3-strategy/pumpswap-momentum');
  const s = { isBuy: false, base: 0, quote: 150e9, poolBase: 1e15, poolQuote: 200e9 } as Swap;
  s.base = (s.poolBase * s.quote) / (s.poolQuote - s.quote); // vente qui retire 75 % du SOL du pool
  const a = after(s);
  assert.equal(liquidityRemoved(1e15, 200e9, a.base, a.quote), false, 'krach par les ventes : pas un retrait');
  assert.equal(liquidityRemoved(1e15, 200e9, 1e15 * 0.24, 200e9 * 0.24), true, 'retrait de 76 %');
  assert.equal(liquidityRemoved(1e15, 200e9, 2, 28_441_931), true, 'pool vidé (BHp2GD, 08/12)');
  assert.equal(liquidityRemoved(200e9, 1e15, 1e15 * 0.6, 200e9 * 0.6), false, "indépendant du sens ; retrait de 40 % non compté");
});

test('rug (retrait total) : le fictif voit le pool vidé tout de suite et sort au vrai prix (bug BHp2GD du 08/12)', () => {
  const e = new PumpSwapEngine(RULE_A, { ...ECO_EXEC, failureRate: 0, jitterMs: 0 }, 1);
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 60; i++) feed(e, 'P', (slot += 5), i % 2 === 0, 0.05, st);
  for (let i = 0; i < 6; i++) feed(e, 'P', (slot += 5), true, 1, st);
  feed(e, 'P', (slot += 5), true, 0.1, st);
  assert.equal(e.momentum.open.size, 1);
  // retrait de toute la liquidité : il reste des poussières, et chaque swap suivant donne un prix très différent
  const dust = [
    { base: 28_441_931, quote: 2 },
    { base: 28_434_148, quote: 30_002 },
    { base: 77_854_954_751, quote: 1 },
    { base: 246_337_491, quote: 20_001 },
    { base: 127_598_682, quote: 50_001 },
  ];
  for (let i = 0; i < 40 && e.momentum.trades.length === 0; i++) {
    const d = dust[i % dust.length]!;
    e.handle({ isBuy: i % 2 === 0, pool: 'P', user: 'u', base: 1, quote: 1, poolBase: d.base, poolQuote: d.quote, feeBps: 30, chainTs: (slot += 3) * 400, slot, receivedAt: slot * 400 });
  }
  const t = e.momentum.trades[0];
  assert.ok(t, 'la position est bien sortie');
  assert.ok(e.book.withdrawals >= 1, "retrait vu"); // les poussières suivantes peuvent en compter d’autres (réserves incohérentes)
  assert.ok(t.pnlPct < -90, `vendue au prix d’après le rug (${t.pnlPct.toFixed(1)} %)`);
});

test('sens des pools : WSOL en base ⇒ swap remis à l’endroit (achat de SOL = vente du token)', async () => {
  const { orient, orientationFromMints, PoolMints, WSOL } = await import('../src/1-data/pool-mints');
  assert.equal(orientationFromMints('TokenMint', WSOL), 'quote-sol');
  assert.equal(orientationFromMints(WSOL, 'TokenMint'), 'base-sol');
  assert.equal(orientationFromMints('A', 'B'), 'other');
  const s: Swap = { isBuy: true, pool: 'P', user: 'u', base: 2e9, quote: 5e12, poolBase: 100e9, poolQuote: 1e15, feeBps: 30, chainTs: 0, slot: 1, receivedAt: 0 };
  const o = orient(s, 'base-sol');
  assert.ok(o);
  assert.equal(o.isBuy, false);
  assert.equal(o.quote, 2e9);
  assert.equal(o.poolQuote, 100e9);
  assert.equal(orient(s, 'other'), null);
  // résolution par lot (RPC simulé) : base = WSOL
  const data = Buffer.concat([Buffer.alloc(32, 0), Buffer.alloc(32, 0)]);
  const fake = (async () => ({ json: async () => ({ result: { value: [null, { data: [data.toString('base64'), 'base64'] }] } }) })) as unknown as typeof fetch;
  const m = new PoolMints('http://x', undefined, fake);
  assert.equal(m.get('A'), undefined);
  assert.equal(m.get('B'), undefined);
  await m.flush();
  assert.equal(m.get('A'), 'other');
  assert.equal(m.get('B'), 'other');
});

test('moteur avec sens des pools : un pool non coté en SOL ne trade jamais, sens inconnu = ignoré', () => {
  const look = { get: (p: string) => (p === 'X' ? ('other' as const) : p === 'U' ? undefined : ('quote-sol' as const)) };
  const e = new PumpSwapEngine(RULE_A, { ...ECO_EXEC, failureRate: 0, jitterMs: 0 }, 1, () => {}, look);
  const st = { base: 1e15, quote: 200e9 };
  let slot = 1000;
  for (let i = 0; i < 60; i++) feed(e, 'X', (slot += 5), i % 2 === 0, 0.05, st);
  for (let i = 0; i < 10; i++) feed(e, 'X', (slot += 5), true, 1, st);
  feed(e, 'U', (slot += 5), true, 1, { base: 1e15, quote: 200e9 });
  assert.equal(e.signals, 0);
  assert.equal(e.notSol, 70);
  assert.equal(e.unresolved, 1);
});

test('sens des pools : une requête RPC bloquée est abandonnée après le délai et ne bloque pas les suivantes', async () => {
  const { PoolMints } = await import('../src/1-data/pool-mints');
  let calls = 0;
  const hang = ((_u: string, init?: { signal?: AbortSignal }) =>
    new Promise((_res, rej) => {
      calls++;
      init?.signal?.addEventListener('abort', () => rej(new Error('abort')));
    })) as unknown as typeof fetch;
  const m = new PoolMints('http://x', undefined, hang, 50, 1);
  m.get('A');
  await m.flush();
  assert.equal(m.timeouts, 1);
  await m.flush(); // la file n'est pas bloquée : nouvel essai
  assert.equal(calls, 2);
  assert.equal(m.backlog, 1);
});

test('règle C (anti-rug) : refuse un pool trop jeune ou un acheteur dominant, accepte sinon ; 10 témoins par règle', async () => {
  const { ShadowTraders, RULE_C_FILTER } = await import('../src/3-strategy/pumpswap-shadow');
  const run = (ageSlots: number, users: number) => {
    const e = new PumpSwapEngine(RULE_A, { ...ECO_EXEC, failureRate: 0, jitterMs: 0 }, 1);
    e.shadow = new ShadowTraders(e.book, RULE_A, { ...ECO_EXEC, failureRate: 0, jitterMs: 0 }, 1, () => {});
    const st = { base: 1e15, quote: 200e9 };
    let slot = 473_772_185;
    const swap = (isBuy: boolean, sol: number, user: string) => {
      const quote = sol * 1e9;
      const base = isBuy ? (st.base * quote) / (st.quote + quote) : (st.base * quote) / (st.quote - quote);
      // valeurs réalistes : slot ≈ 4,7e8 et heure du bloc en ms unix ≈ 1,79e12 (deux horloges différentes, comme en vrai)
      const s: Swap = { isBuy, pool: 'P', user, base, quote, poolBase: st.base, poolQuote: st.quote, feeBps: 30, chainTs: 1_795_615_251_000 + (slot - 473_772_185) * 400, slot, receivedAt: 1_795_615_251_000 };
      const a = after(s);
      st.base = a.base;
      st.quote = a.quote;
      e.handle(s);
    };
    // 60 petits swaps équilibrés étalés sur `ageSlots` slots (âge du pool), puis une vague d'achats
    for (let i = 0; i < 60; i++) {
      slot += Math.max(1, Math.floor(ageSlots / 60));
      swap(i % 2 === 0, 0.05, `n${i}`);
    }
    for (let i = 0; i < 8; i++) {
      slot += 5;
      swap(true, 1, `b${i % users}`);
    }
    return e;
  };
  const old = run((RULE_C_FILTER.minPoolAgeMs / 400) * 1.2, 8);
  assert.ok(old.signals > 0, 'A signale');
  assert.equal(old.shadow?.signalsC, 1, 'C accepte un pool ancien avec 8 acheteurs');
  assert.equal(old.shadow?.randomA.length, 10);
  assert.equal(run(600, 8).shadow?.signalsC, 0, 'pool de 4 min : refusé');
  assert.equal(run((RULE_C_FILTER.minPoolAgeMs / 400) * 1.2, 1).shadow?.signalsC, 0, 'un seul acheteur : refusé');
});

test('sens des pools : lots en parallèle et pools actifs d\'abord (vague de 210 000 pools du 09/12)', async () => {
  const { PoolMints } = await import('../src/1-data/pool-mints');
  const asked: string[][] = [];
  let open = 0;
  let maxOpen = 0;
  const fake = (async (_u: string, init?: { body?: string }) => {
    const batch = (JSON.parse(String(init?.body)) as { params: [string[]] }).params[0];
    asked.push(batch);
    open++;
    maxOpen = Math.max(maxOpen, open);
    await new Promise((r) => setTimeout(r, 5));
    open--;
    return { json: async () => ({ result: { value: batch.map(() => null) } }) };
  }) as unknown as typeof fetch;
  const m = new PoolMints('http://x', undefined, fake, 1000, 3);
  for (let i = 0; i < 250; i++) m.get(`dust${i}`); // un seul swap chacun
  m.get('ACTIF');
  m.get('ACTIF'); // deux swaps : prioritaire
  await m.flush();
  assert.equal(asked.length, 3); // 3 lots partis en même temps
  assert.equal(maxOpen, 3);
  assert.equal(asked[0]?.[0], 'ACTIF');
  assert.equal(m.backlog, 0);
  assert.equal(m.get('ACTIF'), 'other');
});
