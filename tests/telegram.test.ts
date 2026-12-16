import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ETrade, OpenInfo } from '../src/bot-e/trader';
import { buttons, entryMessage, exitMessage, exitReason, readTelegramEnv, TelegramNotifier } from '../src/6-monitoring/telegram';

const EXIT = { name: 'C', stopLossPct: 5, partialPct: 0, partialFraction: 0, takeProfitPct: 10, trailArmPct: 0, trailPct: 0, maxHoldMs: 600_000 };
const open: OpenInfo = { account: 'C+vendeurs', pool: 'POOL1111111111111111111111111111111111111111', entryTc: 1000, solIn: 0.252, size: 0.25, entryReserveSol: 312.4, entrySlippagePct: 0.2, entryDelayMs: 3200, dataGap: false };
const trade = (pnlPct: number, reason: string): ETrade =>
  ({ account: 'C+vendeurs', pool: open.pool, entryTc: 1000, exitTc: 193_000, solIn: 0.252, solOut: 0.252 * (1 + pnlPct / 100), pnlSol: 0.252 * (pnlPct / 100), pnlPct, reasons: [reason], feesSol: 0.0016, forcedExit: false }) as unknown as ETrade;

test('message d\'achat : emoji, mise, objectif, stop, raison, échappement HTML', () => {
  const m = entryMessage('C+vendeurs', open, EXIT, { netBuy60: 6.4, buyers60: 12, buyShare60: 0.71, poolAgeMin: 42, openPositions: 2, maxOpen: 4, hourPnl: 0.1 }, 'MINT<x>');
  assert.match(m, /^🟢 <b>ACHAT<\/b>/);
  assert.match(m, /0,25 SOL/);
  assert.match(m, /\+10 %/);
  assert.match(m, /−5 %/);
  assert.match(m, /12 acheteurs/);
  assert.match(m, /MINT&lt;x&gt;/);
  assert.match(m, /argent fictif/);
});

test('message de vente : gain, perte, rug et raison lisible', () => {
  const ctx = { openPositions: 1, hourPnl: 0.2, hourTrades: 5, hourWins: 4 };
  assert.match(exitMessage('C+vendeurs', trade(9.2, 'TP +10.3 %'), ctx, 1.5), /^✅ <b>VENTE · GAIN \+9,2 %/);
  assert.match(exitMessage('C+vendeurs', trade(-6.1, 'SL −5.0 %'), ctx, 1.5), /^🔻 <b>VENTE · PERTE −6,1 %/);
  assert.match(exitMessage('C+vendeurs', trade(-99.3, 'SL −5.0 %'), ctx, 1.5), /^💀/);
  assert.match(exitReason(trade(9, 'TP +10 %')), /Objectif atteint/);
  assert.match(exitReason(trade(1, 'durée max')), /Durée max/);
  assert.match(exitMessage('C+vendeurs', trade(9.2, 'TP'), ctx, 1.5), /3 min 12 s/);
});

test('boutons : Axiom sur le pool, DexScreener et RugCheck sur le token', () => {
  const b = buttons('P', 'M').flat().map((x) => x.url);
  assert.deepEqual(b, ['https://axiom.trade/meme/P', 'https://dexscreener.com/solana/M', 'https://rugcheck.xyz/tokens/M']);
  assert.equal(buttons('P').flat().length, 2); // sans token : pas de RugCheck
});

test('lecture du fichier .env : seulement le jeton et la conversation', () => {
  const d = mkdtempSync(join(tmpdir(), 'tg-'));
  const f = join(d, '.env');
  writeFileSync(f, 'ANTHROPIC_API_KEY=secret\nTELEGRAM_BOT_TOKEN="123:abc"\nTELEGRAM_CHAT_ID=42\n');
  assert.deepEqual(readTelegramEnv(f), { token: '123:abc', chatId: '42' });
});

test('jamais d\'alerte pendant un rejeu, ni sans stratégie choisie', () => {
  const e = (o: Record<string, string>) => ({ str: (k: string, d = '') => o[k] ?? d });
  assert.equal(TelegramNotifier.fromEnv(e({ TELEGRAM_NOTIFY: 'C+vendeurs', PUMPSWAP_SOURCE: 'replay', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' }), '/tmp/x'), null);
  assert.equal(TelegramNotifier.fromEnv(e({ TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' }), '/tmp/x'), null);
  assert.ok(TelegramNotifier.fromEnv(e({ TELEGRAM_NOTIFY: 'C+vendeurs', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' }), '/tmp/x'));
});

test('envoi : achat avant vente, token lu une seule fois, PnL du jour cumulé', async () => {
  const sent: string[] = [];
  let rpc = 0;
  const fake = (async (url: string, init: { body: string }) => {
    if (!String(url).includes('telegram')) {
      rpc++;
      await new Promise((r) => setTimeout(r, 30));
      const data = Buffer.concat([Buffer.alloc(32, 1), Buffer.alloc(32, 2)]).toString('base64');
      return new Response(JSON.stringify({ result: { value: { data: [data, 'base64'] } } }));
    }
    sent.push((JSON.parse(init.body) as { text: string }).text);
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  const day = join(mkdtempSync(join(tmpdir(), 'tg-')), 'jour.json');
  const n = new TelegramNotifier('t', '1', 'C+vendeurs', day, 'http://rpc', fake, 0);
  n.push(open.pool, () => 'achat');
  n.push(open.pool, () => 'vente');
  await n.flush(5000);
  assert.deepEqual(sent, ['achat', 'vente']);
  assert.equal(rpc, 1);
  assert.equal(n.addDay(0.5), 0.5);
  assert.equal(n.addDay(-0.2), 0.3);
});
