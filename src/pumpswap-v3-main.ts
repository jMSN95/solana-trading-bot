/**
 * Trader PumpSwap V3 en ARGENT FICTIF : Règle B (A + ≥ 8 acheteurs uniques en 60 s) + témoin aléatoire, sur le flux réel.
 * Copie de pumpswap-main.ts (V2), seul le moteur change. Fichiers : <LOG_DIR>/pumpswap-v3-*.jsonl.
 *   PUMPSWAP_SOURCE=ws     (défaut) flux WebSocket (WS_ENDPOINTS, sinon point d'accès public)
 *   PUMPSWAP_SOURCE=replay REPLAY_FILES=logs/pumpswap-a.jsonl,logs/pumpswap-b.jsonl
 *   SESSION_SEC=3600       durée de la session live
 * Les swaps bruts sont enregistrés (logs/pumpswap-*.jsonl, même format que research/record-pumpswap.mts)
 * pour la validation hors échantillon avec research/pumpswap_study.py.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { logStream } from './shared/log-files';
import { createInterface } from 'node:readline';
import { decodeSwap, PUMPSWAP_PROGRAM, type Swap } from './2-parser/pumpswap';
import { ECO_EXEC, type PumpSwapTrade } from './3-strategy/pumpswap-momentum';
import { PumpSwapV3Engine } from './3-strategy/pumpswap-v3';
import { FeedLag } from './6-monitoring/feed-lag';
import { wsBackupEndpoints, wsEndpoints } from './shared/endpoints';
import { env } from './shared/env';

env.load();
if (!env.bool('DRY_RUN', true)) {
  console.error('DRY_RUN=false refusé : ce projet ne contient aucune exécution réelle.');
  process.exit(1);
}
const logDir = env.str('LOG_DIR', 'logs');
mkdirSync(logDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const tradesFile = `${logDir}/pumpswap-v3-trades-${stamp}.jsonl`;
const exec = { ...ECO_EXEC, feedLagMs: env.num('FEED_SIM_LAG_MS', 400) };
const realClock = env.str('FEED_CLOCK', 'chain') === 'real';
const engine = new PumpSwapV3Engine(undefined, exec, env.num('PAPER_SEED', 7), (t: PumpSwapTrade) => {
  appendFileSync(tradesFile, JSON.stringify({ ...t, at: new Date().toISOString() }) + '\n');
});
const lag = new FeedLag();

function report(extra: Record<string, unknown> = {}): void {
  const m = engine.momentum.summary();
  const r = engine.random.summary();
  console.log(`\n=== PumpSwap V3 (Règle B) — argent fictif ===`);
  console.log(`pools suivis : ${engine.book.pools.size}, swaps écartés comme aberrants : ${engine.book.rejected}, signaux : ${engine.signals}`);
  console.log(`règle B   : ${JSON.stringify(m)}`);
  console.log(`hasard    : ${JSON.stringify(r)}`);
  for (const [k, v] of Object.entries(extra)) console.log(`${k} : ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  console.log(`journal des trades : ${tradesFile}`);
}

async function replay(files: string[]): Promise<void> {
  const rows: Swap[] = [];
  for (const f of files) {
    const rl = createInterface({ input: logStream(f) });
    for await (const line of rl) {
      try {
        const e = JSON.parse(line) as Swap & { ts: number };
        rows.push({ ...e, receivedAt: e.ts });
      } catch {
        /* ligne tronquée */
      }
    }
  }
  rows.sort((a, b) => a.slot - b.slot || a.receivedAt - b.receivedAt);
  for (const s of rows) engine.handle(s);
  engine.finish();
  report({ fichiers: files.join(', '), swaps: rows.length });
}

function live(): void {
  const endpoints = wsEndpoints();
  if (endpoints.length === 0) endpoints.push('wss://api.mainnet-beta.solana.com');
  const rawFile = `${logDir}/pumpswap-v3-${stamp}.jsonl`;
  const seen = new Set<string>();
  const seenOrder: string[] = [];
  let swaps = 0;
  let reconnects = 0;
  let done = false;
  const sockets: WebSocket[] = [];
  const end = Date.now() + env.num('SESSION_SEC', 3600) * 1000;

  // secours (Helius, facturé au volume) : branché seulement si tous les flux principaux se taisent ≥ 5 s
  const backups = wsBackupEndpoints();
  const backupSockets = new Set<WebSocket>();
  const backup = { active: false, activations: 0, activeMs: 0, since: 0, healthySince: 0 };
  let lastPrimary = Date.now();
  const connect = (url: string, isBackup = false): void => {
    if (isBackup && !backup.active) return;
    const ws = new WebSocket(url);
    sockets.push(ws);
    if (isBackup) backupSockets.add(ws);
    let alive = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - alive > 60_000) ws.close();
    }, 10_000);
    ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'logsSubscribe', params: [{ mentions: [PUMPSWAP_PROGRAM] }, { commitment: 'processed' }] }));
    ws.onmessage = (m) => {
      alive = Date.now();
      if (!isBackup) lastPrimary = alive;
      let r: { context?: { slot?: number }; value?: { err?: unknown; logs?: string[]; signature?: string } } | undefined;
      try {
        r = JSON.parse(String(m.data))?.params?.result;
      } catch {
        return;
      }
      const v = r?.value;
      if (!v || v.err || !v.logs || !v.signature) return;
      if (seen.has(v.signature)) return;
      seen.add(v.signature);
      seenOrder.push(v.signature);
      if (seenOrder.length > 50_000) seen.delete(seenOrder.shift() ?? '');
      const now = Date.now();
      for (const l of v.logs) {
        if (!l.startsWith('Program data: ')) continue;
        const s = decodeSwap(l.slice(14), now, r?.context?.slot ?? 0, v.signature);
        if (!s || s.slot === 0) continue;
        if (Math.abs(s.chainTs - now) > 86_400_000) continue;
        swaps++;
        lag.add(now, s.chainTs);
        if (realClock) exec.feedLagMs = lag.medianMs() ?? exec.feedLagMs;
        appendFileSync(rawFile, JSON.stringify({ ts: now, chainTs: s.chainTs, slot: s.slot, sig: s.sig, isBuy: s.isBuy, base: s.base, quote: s.quote, poolBase: s.poolBase, poolQuote: s.poolQuote, feeBps: s.feeBps, pool: s.pool, user: s.user }) + '\n');
        engine.handle(s);
      }
    };
    ws.onclose = () => {
      clearInterval(watchdog);
      backupSockets.delete(ws);
      if (!done && (!isBackup || backup.active)) {
        reconnects++;
        setTimeout(() => connect(url, isBackup), 2000);
      }
    };
    ws.onerror = () => ws.close();
  };
  for (const u of endpoints) connect(u);
  const supervisor = setInterval(() => {
    if (!backups.length) return;
    const now = Date.now();
    const silence = now - lastPrimary;
    if (!backup.active && silence >= 5000) {
      Object.assign(backup, { active: true, since: now, healthySince: 0 });
      backup.activations++;
      console.log(`${new Date().toISOString()} flux principaux muets depuis ${(silence / 1000).toFixed(0)} s : secours branché`);
      for (const u of backups) connect(u, true);
    } else if (backup.active) {
      if (silence > 2000) backup.healthySince = 0;
      else if (backup.healthySince === 0) backup.healthySince = now;
      else if (now - backup.healthySince >= 120_000) {
        backup.active = false;
        backup.activeMs += now - backup.since;
        console.log(`${new Date().toISOString()} flux principaux rétablis : secours débranché`);
        for (const ws of backupSockets) ws.close();
      }
    }
  }, 1000);
  console.log(`PumpSwap V3 fictif : ${endpoints.length} flux, horloge ${realClock ? 'réelle (retard mesuré)' : `simulée (${exec.feedLagMs} ms)`} — swaps bruts : ${rawFile}`);

  const hb = setInterval(() => {
    console.log(`${new Date().toISOString()} swaps=${swaps} pools=${engine.book.pools.size} signaux=${engine.signals} B=${JSON.stringify(engine.momentum.summary())} hasard=${engine.random.summary().pnlSol} retardFlux=${lag.medianMs()}ms`);
  }, 300_000);
  const stop = (): void => {
    if (done) return;
    done = true;
    clearInterval(hb);
    clearInterval(supervisor);
    if (backup.active) backup.activeMs += Date.now() - backup.since;
    for (const ws of sockets) ws.close();
    engine.finish();
    report({ swaps, reconnexions: reconnects, retardMedianFluxMs: lag.medianMs() ?? 'n/a', ...(backups.length ? { secoursHelius: `${backup.activations} activation(s), ${(backup.activeMs / 1000).toFixed(0)} s branché` } : {}), swapsBruts: rawFile });
    process.exit(0);
  };
  setTimeout(stop, Math.max(0, end - Date.now()));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (env.str('PUMPSWAP_SOURCE', 'ws') === 'replay') await replay(env.list('REPLAY_FILES'));
else live();
