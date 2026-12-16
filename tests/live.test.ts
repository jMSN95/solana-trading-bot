import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REAL_CONFIRM_PHRASE, validateLiveConfig, type LiveConfig } from '../src/5-execution/live/config';
import { accountsToClose, buyCostMaxSol, canBuy, coolDown, exitCostMaxSol, rollDay, sellQty, type GuardState, type RealPosition, type TokenAccountInfo } from '../src/5-execution/live/guard';
import { boundedTip } from '../src/5-execution/live/jito';

const base: LiveConfig = {
  mode: 'reel',
  account: 'PORTEFEUILLE',
  rpcUrl: 'https://rpc.exemple',
  keypairFile: '/Users/x/.config/solana/bot-dedie.json',
  solPerTrade: 0.5,
  maxOpen: 2,
  maxDailyLossSol: 1,
  dailyStopSol: 0,
  reserveSol: 0.05,
  buySlippagePct: 3,
  sellSlippagePct: 5,
  emergencySlippagePct: 30,
  computeUnitLimit: 250_000,
  priorityMicroLamports: 200_000,
  jito: true,
  jitoUrl: 'https://jito',
  jitoTipPercentile: 50,
  jitoTipMinLamports: 10_000,
  jitoTipMaxBuyLamports: 50_000,
  jitoTipMaxSellLamports: 300_000,
  maxConsecutiveErrors: 3,
  errorCooldownMs: 30 * 60_000,
  stopFile: 'logs/live/STOP',
  dir: 'logs/live',
};
const GRPC = { grpc: true, publicAllowed: false };
const PUBLIC = { grpc: false, publicAllowed: true };
const ok = { isReplay: false, confirm: REAL_CONFIRM_PHRASE, feed: GRPC };
const pos = (pool: string, solIn = 0.5, solOut = 0): RealPosition => ({ pool, baseMint: 'm', tokens: 1000n, solIn, solOut, openedAt: 0, sig: 's' });
const g = (o: Partial<GuardState> = {}): GuardState => ({ day: '2026-12-07', realizedSol: 0, consecutiveErrors: 0, ...o });
const ctx = (o: Partial<Parameters<typeof canBuy>[2]> = {}) => ({ pool: 'P', now: 0, walletSol: 2, open: new Map<string, RealPosition>(), pending: 0, stopFile: false, ...o });

test('config réelle : acceptée seulement complète, confirmée, hors rejeu', () => {
  assert.deepEqual(validateLiveConfig(base, ok), []);
  assert.deepEqual(validateLiveConfig({ ...base, mode: 'off', rpcUrl: '' }, { isReplay: true, confirm: '', feed: GRPC }), []);
  assert.ok(validateLiveConfig(base, { ...ok, confirm: 'oui' }).some((e) => e.includes('LIVE_CONFIRM')));
  assert.ok(validateLiveConfig(base, { ...ok, isReplay: true }).some((e) => e.includes('rejeu')));
  assert.ok(validateLiveConfig({ ...base, keypairFile: undefined }, ok).some((e) => e.includes('LIVE_KEYPAIR_FILE')));
  assert.ok(validateLiveConfig({ ...base, keypairFile: '/Users/x/Desktop/solana-memecoin-bot-v2/k.json' }, ok).some((e) => e.includes('dossier du projet')));
  assert.ok(validateLiveConfig({ ...base, rpcUrl: 'http://x' }, ok).some((e) => e.includes('LIVE_RPC_URL')));
  assert.ok(validateLiveConfig({ ...base, solPerTrade: 0 }, ok).length > 0);
  assert.ok(validateLiveConfig({ ...base, solPerTrade: 6 }, ok).length > 0);
  assert.ok(validateLiveConfig({ ...base, maxOpen: 0 }, ok).length > 0);
  assert.ok(validateLiveConfig({ ...base, maxDailyLossSol: 0 }, ok).length > 0);
  assert.ok(validateLiveConfig({ ...base, maxDailyLossSol: 5 }, ok).some((e) => e.includes('trop large')));
  assert.ok(validateLiveConfig({ ...base, buySlippagePct: 20 }, ok).length > 0);
  assert.ok(validateLiveConfig({ ...base, reserveSol: 0 }, ok).length > 0);
});

test('mode ombre : adresse publique suffit, pas de confirmation', () => {
  const c = { ...base, mode: 'ombre' as const, keypairFile: undefined, walletPubkey: '11111111111111111111111111111111' };
  assert.deepEqual(validateLiveConfig(c, { isReplay: false, confirm: '', feed: PUBLIC }), []);
  assert.ok(validateLiveConfig({ ...c, walletPubkey: undefined }, { isReplay: false, confirm: '', feed: PUBLIC }).length > 0);
});

test('garde : achat autorisé dans les limites', () => {
  assert.equal(canBuy(base, g(), ctx()), null);
});

test("garde : arrêt d'urgence, arrêt manuel, erreurs de suite", () => {
  assert.match(canBuy(base, g(), ctx({ stopFile: true })) ?? '', /urgence/);
  assert.match(canBuy(base, g({ halted: 'manuel' }), ctx()) ?? '', /arrêtés/);
  assert.match(canBuy(base, g({ consecutiveErrors: 3 }), ctx()) ?? '', /erreurs/);
  assert.equal(canBuy(base, g({ consecutiveErrors: 2 }), ctx()), null);
});

test('garde : un trade ne peut jamais faire dépasser la perte du jour, même en perdant toute la mise', () => {
  // perte déjà 0,6 + mise 0,5 = 1,1 > 1
  assert.match(canBuy(base, g({ realizedSol: -0.6 }), ctx()) ?? '', /perte possible/);
  assert.equal(canBuy(base, g({ realizedSol: -0.49 }), ctx()), null);
  // à la limite exacte, les frais et loyers de l'achat font dépasser : refusé (08/12)
  assert.match(canBuy(base, g({ realizedSol: -0.5 }), ctx()) ?? '', /perte possible/);
  // position ouverte (0,5 en jeu) + nouvelle mise 0,5 + perte 0,1 > 1
  assert.match(canBuy(base, g({ realizedSol: -0.1 }), ctx({ open: new Map([['Q', pos('Q')]]) })) ?? '', /perte possible/);
  assert.match(canBuy(base, g({ realizedSol: -1 }), ctx()) ?? '', /perte du jour/);
});

test('garde : achats en attente comptés dans la perte possible et le solde (08/12)', () => {
  // réglage de prod du 08/12 : 0,05 × 4, plafond 0,4, perte du jour 0,258
  const prod = { ...base, solPerTrade: 0.05, maxOpen: 4, maxDailyLossSol: 0.4, priorityMicroLamports: 1_000_000, jitoTipMaxBuyLamports: 100_000 };
  const day = g({ realizedSol: -0.258 });
  assert.ok(Math.abs(buyCostMaxSol(prod) - 0.0539) < 0.0005);
  assert.equal(canBuy(prod, day, ctx()), null);
  assert.equal(canBuy(prod, day, ctx({ pending: 1 })), null);
  // avant : le 3e achat simultané passait (les achats en attente ne comptaient pas) ; maintenant refusé
  assert.match(canBuy(prod, day, ctx({ pending: 2 })) ?? '', /perte possible/);
  assert.match(canBuy(prod, day, ctx({ open: new Map([['Q', pos('Q', 0.0525)], ['R', pos('R', 0.0525)]]) })) ?? '', /perte possible/);
  // nouveau jour : 4 positions possibles, pas 5
  assert.equal(canBuy(prod, g(), ctx({ pending: 3 })), null);
  // solde : les achats en attente ne sont pas encore débités du solde lu
  assert.match(canBuy({ ...base, maxDailyLossSol: 2 }, g(), ctx({ walletSol: 1.0, pending: 1 })) ?? '', /solde libre/);
  // frais de sortie réservés pour chaque position ouverte
  assert.ok(exitCostMaxSol(prod) > 0.003 && exitCostMaxSol(prod) < 0.004);
});

test('garde : positions max, pool déjà tenu, solde insuffisant', () => {
  const big = { ...base, maxDailyLossSol: 2 };
  assert.match(canBuy(big, g(), ctx({ open: new Map([['P', pos('P')]]) })) ?? '', /déjà/);
  assert.match(canBuy(big, g(), ctx({ open: new Map([['Q', pos('Q')]]), pending: 1 })) ?? '', /maximum/);
  assert.match(canBuy(base, g(), ctx({ walletSol: 0.54 })) ?? '', /solde/);
  // en ombre, le solde n'est pas exigé
  assert.equal(canBuy({ ...base, mode: 'ombre' }, g(), ctx({ walletSol: 0 })), null);
  assert.match(canBuy({ ...base, mode: 'off' }, g(), ctx()) ?? '', /désactivée/);
});

test('garde : nouveau jour = compteurs remis à zéro, arrêt manuel conservé', () => {
  assert.deepEqual(rollDay(g({ realizedSol: -1, consecutiveErrors: 3 }), '2026-12-08'), { day: '2026-12-08', realizedSol: 0, consecutiveErrors: 0 });
  assert.equal(rollDay(g({ halted: 'manuel : test' }), '2026-12-08').halted, 'manuel : test');
  const same = g({ realizedSol: -0.3 });
  assert.equal(rollDay(same, '2026-12-07'), same);
});

test('quantité vendue : fraction de la position réelle, jamais plus', () => {
  assert.equal(sellQty(pos('P'), 1), 1000n);
  assert.equal(sellQty(pos('P'), 0.5), 500n);
  assert.equal(sellQty(pos('P'), 0.3333), 333n);
  assert.equal(sellQty(pos('P'), 0), 0n);
});

test('pourboire Jito : centile du tip floor borné', () => {
  assert.equal(boundedTip(0.00005, 10_000, 1_000_000), 50_000);
  assert.equal(boundedTip(0.000001, 10_000, 1_000_000), 10_000);
  assert.equal(boundedTip(0.5, 10_000, 1_000_000), 1_000_000);
  assert.equal(boundedTip(undefined, 10_000, 1_000_000), 10_000);
  assert.equal(boundedTip(Number.NaN, 10_000, 1_000_000), 10_000);
});

test('poolSide : pool token/SOL, pool « base-sol » (SOL en base) et pool sans SOL', async () => {
  const { poolSide } = await import('../src/5-execution/live/guard');
  const W = 'So11111111111111111111111111111111111111112';
  assert.deepEqual(poolSide('TOKEN', W, W), { solSide: 'quote', tokenMint: 'TOKEN' });
  assert.deepEqual(poolSide(W, 'TOKEN', W), { solSide: 'base', tokenMint: 'TOKEN' });
  assert.equal(poolSide('A', 'B', W), null);
});

test('fermeture des comptes : seulement vides, jamais wSOL ni un token encore détenu', () => {
  const T = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const a = (mint: string, amount: bigint): TokenAccountInfo => ({ address: `ata-${mint}`, mint, amount, program: T, lamports: 2_039_280 });
  const accts = [a('vide', 0n), a('plein', 5n), a('wsol', 0n), a('tenu', 0n)];
  assert.deepEqual(accountsToClose(accts, new Set(['tenu']), 'wsol').map((x) => x.mint), ['vide']);
  assert.deepEqual(accountsToClose([], new Set(), 'wsol'), []);
});

test("réel refusé sans gRPC seul (règle du 02/12) ; l'ombre reste permise sur flux public", () => {
  assert.ok(validateLiveConfig(base, { ...ok, feed: PUBLIC }).some((e) => e.includes('gRPC')));
  assert.ok(validateLiveConfig(base, { ...ok, feed: { grpc: true, publicAllowed: true } }).some((e) => e.includes('PUBLIC_ENDPOINTS')));
  assert.ok(validateLiveConfig(base, { ...ok, feed: { grpc: false, publicAllowed: false } }).some((e) => e.includes('gRPC')));
  assert.deepEqual(validateLiveConfig(base, ok), []);
  const ombre: LiveConfig = { ...base, mode: 'ombre', keypairFile: undefined, walletPubkey: 'So11111111111111111111111111111111111111112' };
  assert.deepEqual(validateLiveConfig(ombre, { isReplay: false, confirm: '', feed: PUBLIC }), []);
});

test('pourboire Jito : plafonds achat et vente validés', () => {
  assert.ok(validateLiveConfig({ ...base, jitoTipMaxBuyLamports: 5_000 }, ok).some((e) => e.includes('Jito')));
  assert.ok(validateLiveConfig({ ...base, jitoTipMaxSellLamports: 20_000_000 }, ok).some((e) => e.includes('Jito')));
  assert.equal(boundedTip(0.00096, 10_000, 50_000), 50_000); // tip floor p95 du 02/12 : achat plafonné
  assert.equal(boundedTip(0.00096, 10_000, 300_000), 300_000); // vente plafonnée plus haut
  assert.equal(boundedTip(0.0000064, 10_000, 300_000), 10_000); // temps normal : le minimum
});

test('coolDown : achats coupés pour erreurs repris après 30 min sans erreur (08/12 : bloqués jusqu\'à minuit)', () => {
  const M = 30 * 60_000;
  const t = 1_000_000_000_000;
  const coupe = g({ consecutiveErrors: 3, lastErrorAt: t });
  assert.equal(coolDown(coupe, t + M - 1, 3, M).consecutiveErrors, 3); // pause pas finie
  assert.equal(coolDown(coupe, t + M, 3, M).consecutiveErrors, 0); // reprise
  assert.equal(coolDown(coupe, t + M, 3, M).realizedSol, coupe.realizedSol); // la perte du jour reste
  assert.equal(coolDown(g({ consecutiveErrors: 3 }), t, 3, M).consecutiveErrors, 0); // ancien etat.json sans heure
  const deux = g({ consecutiveErrors: 2, lastErrorAt: t });
  assert.equal(coolDown(deux, t + 10 * M, 3, M), deux); // pas coupés : rien ne change
  assert.equal(coolDown(g({ consecutiveErrors: 3, lastErrorAt: t, halted: 'manuel : x' }), t + M, 3, M).halted, 'manuel : x');
});

test('vente SOL en base : entrée exacte (tous les tokens, SOL minimum) au lieu de sortie exacte (08/12)', async () => {
  const { minOut, toExactQuoteIn } = await import('../src/5-execution/live/exact-in');
  const { PUMP_AMM_SDK } = await import('@pump-fun/pump-swap-sdk');
  const { TransactionInstruction, PublicKey: PK } = await import('@solana/web3.js');
  const BNm = (await import('bn.js')).default;
  assert.equal(minOut(new BNm(1_000_000), 5).toString(), '950000');
  assert.equal(minOut(new BNm(1_000_000), 99.9).toString(), '1000');
  assert.equal(minOut(new BNm(0), 5).toString(), '1'); // jamais un minimum nul
  const prog = (PUMP_AMM_SDK as unknown as { offlineProgram: { programId: InstanceType<typeof PK>; coder: { instruction: { encode(n: string, d: unknown): Buffer; decode(b: Buffer): { name: string; data: Record<string, unknown> } | null } } } }).offlineProgram;
  const keys = [{ pubkey: PK.default, isSigner: false, isWritable: true }];
  const buy = new TransactionInstruction({ programId: prog.programId, keys, data: prog.coder.instruction.encode('buy', { baseAmountOut: new BNm(2_000_000), maxQuoteAmountIn: new BNm(999), trackVolume: { 0: true } }) });
  const other = new TransactionInstruction({ programId: PK.default, keys: [], data: Buffer.from([1]) });
  const out = toExactQuoteIn([other, buy, other], prog.programId, prog.coder.instruction, new BNm(777), 5);
  assert.equal(out.length, 3);
  assert.equal(out[0], other);
  const dec = prog.coder.instruction.decode(Buffer.from(out[1]!.data))!;
  assert.equal(dec.name, 'buyExactQuoteIn');
  assert.equal(String(dec.data.spendableQuoteIn), '777'); // TOUS les tokens vendus
  assert.equal(String(dec.data.minBaseAmountOut), '1900000'); // SOL attendu × 0,95
  assert.deepEqual(out[1]!.keys, keys); // mêmes comptes
  assert.throws(() => toExactQuoteIn([other], prog.programId, prog.coder.instruction, new BNm(1), 5), /0 instruction/);
});

test('protection de prix (6004, 6040) : ne compte pas comme panne ; autres erreurs oui (08/12)', async () => {
  const { isPriceGuardError } = await import('../src/5-execution/live/live-trader');
  assert.equal(isPriceGuardError({ InstructionError: [2, { Custom: 6004 }] }), true);
  assert.equal(isPriceGuardError({ InstructionError: [3, { Custom: 6040 }] }), true);
  assert.equal(isPriceGuardError({ InstructionError: [2, { Custom: 6016 }] }), false);
  assert.equal(isPriceGuardError({ InstructionError: [0, 'InsufficientFunds'] }), false);
  assert.equal(isPriceGuardError(null), false);
  assert.equal(isPriceGuardError('BlockhashNotFound'), false);
});

test('loyers cachés : destinataires des frais choisis parmi ceux dont le compte existe (08/12)', async () => {
  const { keepExisting, missingAfterChoice, hiddenRentTooHigh, TOKEN_ACCOUNT_RENT_LAMPORTS } = await import('../src/5-execution/live/fee-accounts');
  const { PublicKey: PK, Keypair } = await import('@solana/web3.js');
  const [a, b, c] = [0, 1, 2].map(() => Keypair.generate().publicKey) as [InstanceType<typeof PK>, InstanceType<typeof PK>, InstanceType<typeof PK>];
  assert.deepEqual(keepExisting([a, b, c], [false, true, true]), [b, c]);
  assert.deepEqual(keepExisting([a, b, c], [false, false, false]), [a, b, c]); // aucun : liste entière (le programme exige un destinataire)
  assert.equal(missingAfterChoice([false, true], [true]), 0);
  assert.equal(missingAfterChoice([false, false], [true]), 1);
  assert.equal(missingAfterChoice([false], [false]), 2);
  assert.equal(missingAfterChoice([true], []), 0); // pas de liste de rachat
  assert.equal(hiddenRentTooHigh(0, 0.05), false);
  assert.equal(hiddenRentTooHigh(TOKEN_ACCOUNT_RENT_LAMPORTS, 0.05), true); // 0,002 SOL > 1 % de 0,05
  assert.equal(hiddenRentTooHigh(TOKEN_ACCOUNT_RENT_LAMPORTS, 0.25), false); // 0,002 SOL < 1 % de 0,25 (0,0025)
});

test('restes après un rug : brûlés puis compte fermé, seulement si le pool est vidé (08/12)', async () => {
  const { accountsToClose, worthlessLeftover } = await import('../src/5-execution/live/guard');
  assert.equal(worthlessLeftover(1_190_205_675_769n, 1n), true); // trade réel du 08/12 : pool vidé, 1 lamport de SOL
  assert.equal(worthlessLeftover(1_000n, 999_999n), true);
  assert.equal(worthlessLeftover(1_000n, 1_000_000n), false); // 0,001 SOL : on ne brûle pas
  assert.equal(worthlessLeftover(0n, 0n), false); // rien à brûler
  const acc = (mint: string, amount: bigint) => ({ address: 'A' + mint, mint, amount, program: 'P', lamports: 2_039_280 });
  const all = [acc('m1', 0n), acc('m2', 5n), acc('m3', 5n), acc('wsol', 0n)];
  assert.deepEqual(accountsToClose(all, new Set(), 'wsol').map((a) => a.mint), ['m1']); // comportement d'avant
  assert.deepEqual(accountsToClose(all, new Set(), 'wsol', new Set(['m2'])).map((a) => a.mint), ['m1', 'm2']);
  assert.deepEqual(accountsToClose(all, new Set(['m2']), 'wsol', new Set(['m2'])).map((a) => a.mint), ['m1']); // jamais un token encore détenu
});

test('arrêt du jour : réalisé en réel, résultat calculé en ombre ; désactivé à 0', () => {
  const g = { day: '2026-12-11', realizedSol: -0.16, consecutiveErrors: 0 };
  const x = { pool: 'P', now: 0, walletSol: 10, open: new Map(), pending: 0, stopFile: false };
  assert.match(canBuy({ ...base, dailyStopSol: 0.15 }, g, x) ?? '', /arrêt du jour/);
  assert.equal(canBuy({ ...base, dailyStopSol: 0 }, g, x), null);
  const o = { ...base, mode: 'ombre' as const, dailyStopSol: 0.15 };
  assert.equal(canBuy(o, g, { ...x, shadowDaySol: -0.1 }), null);
  assert.match(canBuy(o, { ...g, realizedSol: 0 }, { ...x, shadowDaySol: -0.15 }) ?? '', /arrêt du jour/);
});
