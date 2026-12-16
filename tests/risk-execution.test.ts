import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRiskConfig, type RiskConfig } from '../config/risk';
import { buy, freshCurve, price, sell } from '../src/2-parser/curve';
import { type EntryRequest, RiskManager } from '../src/4-decision/risk-manager';
import { loadPaperConfig, PaperExecutor } from '../src/5-execution/paper-executor';
import type { SimulatedPosition, TokenView } from '../src/types';

const RISK: RiskConfig = {
  ...loadRiskConfig(),
  positionSol: 0.25, maxOpenPositions: 2, minReserveSol: 1, maxSessionLossPct: 20, maxEntriesPerMinute: 3,
  stopLossPct: 25, takeProfitPct: 80, trailingArmPct: 30, trailingStopPct: 20, maxHoldSec: 300,
  exitOnCreatorSell: true, entrySlippagePct: 15, exitSlippagePct: 60, creatorBlacklist: ['BANNI'], allowMayhem: false, maxFeedLagMs: 3000,
  lossBudget: true, worstLossPct: 70,
};

const token = (o: Partial<TokenView> = {}): TokenView => {
  const curve = freshCurve();
  return {
    mint: 'M', symbol: 'T', creator: 'C', seenCreation: true, ageSec: 20, price: price(curve), multiple: 1, progressPct: 0,
    curve, buys: 10, sells: 2, uniqueBuyers: 10, solPerBuyer: 0.5, netSol: 5, volumeSol: 6, creatorSold: false, migrated: false, solQuoted: true, mayhemMode: false, ...o,
  };
};
const req = (o: Partial<EntryRequest> = {}): EntryRequest => ({
  token: token(), balanceSol: 10, openPositions: 0, alreadyTraded: false, inFlight: false, now: 0, ...o,
});
const position: SimulatedPosition = {
  mint: 'M', symbol: 'T', creator: 'C', openedAt: 0, entryPrice: 1, tokens: 1, costSol: 1, peakPrice: 1, lastPrice: 1, reason: '',
};

test('RiskManager : chaque veto d’entrée', () => {
  const r = new RiskManager(RISK);
  assert.equal(r.approve(req({ token: token({ creator: 'BANNI' }) })).ok, false);
  assert.equal(r.approve(req({ token: token({ creatorSold: true }) })).ok, false);
  assert.equal(r.approve(req({ token: token({ migrated: true }) })).ok, false);
  assert.equal(r.approve(req({ token: token({ progressPct: 90 }) })).ok, false); // trop près de la migration
  assert.equal(r.approve(req({ token: token({ solQuoted: false, quoteMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }) })).ok, false);
  assert.equal(r.approve(req({ token: token({ mayhemMode: true }) })).ok, false);
  assert.equal(new RiskManager({ ...RISK, allowMayhem: true }).approve(req({ token: token({ mayhemMode: true }) })).ok, true);
  assert.equal(r.approve(req({ openPositions: 2 })).ok, false);
  assert.equal(r.approve(req({ balanceSol: 1.1 })).ok, false);
  assert.equal(r.approve(req({ inFlight: true })).ok, false);
  assert.equal(r.approve(req({ alreadyTraded: true })).ok, false);
  assert.deepEqual(r.approve(req()), { ok: true, sizeSol: 0.25, maxSlippagePct: 15 });
});

test('RiskManager : rafale d’événements bornée par minute', () => {
  const r = new RiskManager(RISK);
  const oks = Array.from({ length: 6 }, (_, i) => r.approve(req({ now: i * 100 })).ok);
  assert.deepEqual(oks, [true, true, true, false, false, false]);
  assert.equal(r.approve(req({ now: 61_000 })).ok, true);
});

test('RiskManager : coupe-circuit puis veto total', () => {
  const r = new RiskManager(RISK);
  assert.equal(r.checkSession(9, 10), false);
  assert.equal(r.checkSession(7.9, 10), true);
  assert.ok(r.halted);
  assert.equal(r.approve(req()).ok, false);
});

test('RiskManager : liste noire alimentée à chaud', () => {
  const r = new RiskManager(RISK);
  r.ban('C');
  assert.equal(r.approve(req()).ok, false);
});

test('RiskManager : sorties', () => {
  const r = new RiskManager(RISK);
  assert.equal(r.exitReason(position, token({ price: 0.7 }), 1000), 'stop-loss');
  assert.equal(r.exitReason(position, token({ price: 1.9 }), 1000), 'take-profit');
  assert.equal(r.exitReason({ ...position, peakPrice: 1.5 }, token({ price: 1.15 }), 1000), 'trailing-stop');
  assert.equal(r.exitReason(position, token({ price: 1.05 }), 301_000), 'durée max');
  assert.equal(r.exitReason(position, token({ price: 1.05, creatorSold: true }), 1000), 'le créateur vend');
  assert.equal(r.exitReason(position, token({ price: 1.05, migrated: true }), 1000), 'migration');
  assert.equal(r.exitReason(position, token({ price: 1.05 }), 1000), null);
});

const order = (curve: ReturnType<typeof freshCurve>, amount: number, refPrice = price(freshCurve()), maxSlippagePct = 99) =>
  ({ mint: 'M', amount, curve, refPrice, ts: 0, maxSlippagePct, delayMs: 1500 });

test('PaperExecutor : aller-retour immédiat = perte, solde exact', async () => {
  const ex = new PaperExecutor({ ...loadPaperConfig(), failureRate: 0, seed: 1 });
  const curve = freshCurve();
  const b = await ex.buy(order(curve, 0.5));
  assert.ok(b.ok);
  const s = await ex.sell(order(curve, b.fill.tokens)); // courbe observée (sans nous) : l'exécuteur y remet nos tokens
  assert.ok(s.ok);
  const pnl = s.fill.sol - b.fill.sol;
  assert.ok(pnl < 0, `PnL ${pnl}`);
  assert.ok(Math.abs(ex.balanceSol() - (10 + pnl)) < 1e-12);
});

test('PaperExecutor : le slippage vient du VRAI mouvement du marché pendant le délai', async () => {
  const ex = new PaperExecutor({ ...loadPaperConfig(), failureRate: 0 });
  const seen = freshCurve(); // prix vu à la décision
  const later = buy(seen, 8).curve; // d'autres ont acheté 8 SOL pendant le délai
  const r = await ex.buy(order(later, 0.25, price(seen)));
  assert.ok(r.ok);
  assert.ok(r.fill.slippagePct > 50, `slippage ${r.fill.slippagePct}`); // (38/30)² ≈ +60 %
});

test('PaperExecutor : slippage réel au-delà du max ⇒ échec facturé de la priority fee', async () => {
  const cfg = { ...loadPaperConfig(), failureRate: 0 };
  const ex = new PaperExecutor(cfg);
  const seen = freshCurve();
  const r = await ex.buy(order(buy(seen, 8).curve, 0.25, price(seen), 15));
  assert.ok(!r.ok);
  assert.equal(r.costSol, cfg.priorityFeeSol);
  assert.ok(Math.abs(ex.balanceSol() - (10 - cfg.priorityFeeSol)) < 1e-12);
});

test('PaperExecutor : vente pendant un rug = prix bien plus bas que prévu', async () => {
  const ex = new PaperExecutor({ ...loadPaperConfig(), failureRate: 0 });
  const pumped = buy(freshCurve(), 20).curve;
  const mine = buy(pumped, 0.25);
  const rugged = sell(mine.curve, 300_000_000).curve; // le créateur vide pendant le délai
  const r = await ex.sell(order(rugged, mine.tokens, price(mine.curve), 99));
  assert.ok(r.ok);
  assert.ok(r.fill.slippagePct > 40, `slippage ${r.fill.slippagePct}`);
});

test('PaperExecutor : délai décision → exécution ≈ retard du flux + tx', () => {
  const ex = new PaperExecutor({ ...loadPaperConfig(), latencyJitterMs: 0 });
  assert.equal(ex.nextDelayMs(), 1450);
});

test('PaperExecutor : refuse de dépasser le solde', async () => {
  const ex = new PaperExecutor({ ...loadPaperConfig(), startBalanceSol: 0.1, failureRate: 0 });
  const r = await ex.buy(order(freshCurve(), 0.5));
  assert.ok(!r.ok);
  assert.equal(ex.balanceSol(), 0.1);
});

test('stratégie early : entre au début de l’intérêt, pas après la foule', async () => {
  const { EarlyStrategy } = await import('../src/3-strategy/strategies');
  const s = new EarlyStrategy({ minAgeSec: 8, maxAgeSec: 120, minNetSol: 1.2, maxNetSol: 6, maxUniqueBuyers: 15 });
  assert.ok(s.evaluate(token({ netSol: 3, uniqueBuyers: 8 })));
  assert.equal(s.evaluate(token({ netSol: 20, uniqueBuyers: 8 })), null); // déjà trop monté
  assert.equal(s.evaluate(token({ netSol: 3, uniqueBuyers: 40 })), null); // la foule est déjà là
  assert.equal(s.evaluate(token({ netSol: 3, uniqueBuyers: 8, creatorSold: true })), null);
});

test('PaperExecutor : nos tokens fictifs restent vendables quand tous les autres sortent', async () => {
  const ex = new PaperExecutor({ ...loadPaperConfig(), failureRate: 0 });
  const seen = buy(freshCurve(), 5).curve; // la courbe au moment de notre achat
  const b = await ex.buy(order(seen, 0.25, price(seen)));
  assert.ok(b.ok);
  const empty = freshCurve(); // tous les autres ont revendu : plus de SOL réel observé
  const s = await ex.sell(order(empty, b.fill.tokens, price(empty), 100));
  assert.ok(s.ok);
  // on récupère à peu près la valeur au prix de lancement (≈ −30 %), pas zéro
  assert.ok(s.fill.sol > 0.1, `récupéré ${s.fill.sol} SOL`);
});

test('stratégie early3 : écarte les « gros wallets »', async () => {
  const { EarlyStrategy } = await import('../src/3-strategy/strategies');
  const s = new EarlyStrategy({ minAgeSec: 8, maxAgeSec: 120, minNetSol: 1.2, maxNetSol: 6, maxUniqueBuyers: 15, maxSolPerBuyer: 1 }, 'early3');
  assert.ok(s.evaluate(token({ netSol: 3, uniqueBuyers: 8, solPerBuyer: 0.4 })));
  assert.equal(s.evaluate(token({ netSol: 3, uniqueBuyers: 2, solPerBuyer: 1.5 })), null);
});

test('PaperExecutor : frais réels du token utilisés (créateur à 0 bps ⇒ moins cher)', async () => {
  const cfg = { ...loadPaperConfig(), failureRate: 0 };
  const a = await new PaperExecutor(cfg).buy({ ...order(freshCurve(), 0.5), feeBps: 125 });
  const b = await new PaperExecutor(cfg).buy({ ...order(freshCurve(), 0.5), feeBps: 95 });
  assert.ok(a.ok && b.ok && b.fill.tokens > a.fill.tokens);
});

test('profil eco : pas de tip Jito, transaction plus lente', async () => {
  process.env.PAPER_PROFILE = 'eco';
  try {
    const c = loadPaperConfig();
    assert.equal(c.jitoTipSol, 0);
    assert.ok(c.priorityFeeSol < 0.0002 && c.txLatencyMs > 450);
  } finally {
    delete process.env.PAPER_PROFILE;
  }
});

test('RiskManager : budget de perte vérifié avant l’achat', () => {
  const r = new RiskManager(RISK); // budget 20 % de 10 SOL = 2 SOL ; pire cas 70 % de la mise
  // rien perdu, rien d'engagé : 0,175 SOL en jeu
  assert.equal(r.approve(req({ startSol: 10, balanceSol: 10, committedSol: 0 })).ok, true);
  // 1,5 SOL perdus + 0,5 SOL engagés (0,35 en jeu) + nouvelle (0,175) = 2,025 > 2 → refus
  const v = r.approve(req({ startSol: 10, balanceSol: 8, committedSol: 0.5 }));
  assert.equal(v.ok, false);
  assert.match(!v.ok ? v.reason : '', /budget de perte/);
  // même situation sans engagement : 1,5 + 0,175 ≤ 2 → accepté
  assert.equal(r.approve(req({ startSol: 10, balanceSol: 8.5, committedSol: 0, now: 1 })).ok, true);
  // les gains réalisés élargissent le budget
  assert.equal(r.approve(req({ startSol: 10, balanceSol: 11, committedSol: 1, now: 2 })).ok, true);
  // désactivable
  assert.equal(new RiskManager({ ...RISK, lossBudget: false }).approve(req({ startSol: 10, balanceSol: 8, committedSol: 0.5 })).ok, true);
  // sans capital de départ (anciens appels) : pas de contrôle
  assert.equal(new RiskManager(RISK).approve(req({ balanceSol: 8 })).ok, true);
});

test('Pire cas par défaut : stop raté + slippage de sortie', async () => {
  const { defaultWorstLossPct } = await import('../config/risk');
  assert.ok(Math.abs(defaultWorstLossPct(25, 60) - 70) < 1e-9);
  assert.equal(defaultWorstLossPct(25, 100), 100);
});
