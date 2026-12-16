/** Lancement : `npm run sim` | `npm run live` | `npm run paper` | `npm run replay`. Argent fictif uniquement. */
import { loadRiskConfig } from '../config/risk';
import { EventRecorder, ReplaySource } from './1-data/replay';
import { makeChainClock } from './1-data/chain-clock';
import { MarketSimulator, REGIME_NAMES, REGIMES } from './1-data/simulator';
import type { MarketSource } from './1-data/source';
import { PUBLIC_WS_ENDPOINT, WebSocketSource } from './1-data/websocket';
import { YellowstoneSource } from './1-data/yellowstone';
import { price } from './2-parser/curve';
import { makeStrategy, STRATEGY_NAMES } from './3-strategy/registry';
import { RiskManager } from './4-decision/risk-manager';
import { loadPaperConfig, PaperExecutor } from './5-execution/paper-executor';
import { iso, JsonlFile, LEVELS, Logger } from './6-monitoring/logger';
import { printReport } from './6-monitoring/metrics';
import { Bot } from './bot';
import { feedWsEndpoints, recoveryRpc, wsBackupEndpoints } from './shared/endpoints';
import { env } from './shared/env';
import type { MarketEvent } from './types';

function printEvent(e: MarketEvent): void {
  const t = iso(e.ts);
  if (e.kind === 'create') console.log(`${t} 🆕 ${e.symbol}  mint=${e.mint}  créateur=${e.creator}`);
  if (e.kind === 'migrate') console.log(`${t} 🚀 MIGRATION ${e.mint}`);
  if (e.kind === 'trade') {
    console.log(
      `${t} ${e.isBuy ? '🟢 ACHAT' : '🔴 VENTE'} ${e.mint.slice(0, 8)}… ${e.sol.toFixed(4)} SOL  prix=${price(e.curve).toFixed(12)} SOL` +
        (e.signature ? `  sig=${e.signature}` : ''),
    );
  }
}

async function main(): Promise<void> {
  env.load();
  if (!env.bool('DRY_RUN', true)) {
    console.error('DRY_RUN=false refusé : ce projet ne contient aucune exécution réelle.');
    process.exitCode = 1;
    return;
  }

  const logDir = env.str('LOG_DIR', 'logs');
  const log = new Logger(env.oneOf('LOG_LEVEL', LEVELS, 'info'), '', new JsonlFile(logDir, 'bot'));
  const kind = env.oneOf('DATA_SOURCE', ['sim', 'ws', 'grpc', 'replay'] as const, 'sim');
  const paper = loadPaperConfig();

  let source: MarketSource;
  let recorder: EventRecorder | undefined;
  let wsSource: WebSocketSource | undefined;
  if (kind === 'ws') {
    // WS_ENDPOINTS=url1,url2 : course entre flux (le plus rapide gagne). WS_ENDPOINT accepté aussi.
    const endpoints = feedWsEndpoints(PUBLIC_WS_ENDPOINT);
    wsSource = new WebSocketSource(
      { endpoints, backupEndpoints: wsBackupEndpoints(), recovery: recoveryRpc() },
      log.child('ws'),
    );
    source = wsSource;
    if (env.bool('RECORD_EVENTS', true)) recorder = new EventRecorder(logDir);
  } else if (kind === 'grpc') {
    source = new YellowstoneSource({ endpoint: env.str('GRPC_ENDPOINT'), token: env.str('GRPC_TOKEN') || undefined }, log.child('grpc'));
    if (env.bool('RECORD_EVENTS', true)) recorder = new EventRecorder(logDir);
  } else if (kind === 'replay') {
    const file = env.str('REPLAY_FILE');
    if (!file) throw new Error('REPLAY_FILE vide');
    source = new ReplaySource(file);
  } else {
    const regime = env.oneOf('SIM_REGIME', REGIME_NAMES, 'hot');
    source = new MarketSimulator({ seed: env.num('SIM_SEED', 42), durationSec: env.num('SIM_DURATION_SEC', 1800), regime: REGIMES[regime] });
  }

  const journal = new JsonlFile(logDir, 'trades');
  const bot = new Bot({
    strategy: makeStrategy(env.oneOf('STRATEGY', STRATEGY_NAMES, 'early')),
    risk: new RiskManager(loadRiskConfig()),
    executor: new PaperExecutor(paper),
    log: log.child('bot'),
    journal,
    // FEED_GUARD=false : ancien comportement (achats même pendant une coupure ou un rattrapage)
    feedGuard: wsSource && env.bool('FEED_GUARD', true) ? () => wsSource?.health.blockReason(Date.now()) ?? null : undefined,
  });
  const showEvents = env.bool('PRINT_EVENTS', kind === 'grpc' || kind === 'ws');

  log.info(`DRY_RUN — source : ${source.name} — solde fictif ${paper.startBalanceSol} SOL`, { journal: journal.path, enregistrement: recorder?.file });

  let stopping = false;
  process.once('SIGINT', () => {
    log.warn('Ctrl+C — fermeture des positions fictives…');
    stopping = true;
    source.stop();
  });
  const heartbeat = setInterval(
    () => log.info('état', { equitySol: +bot.equity().toFixed(4), positions: bot.open.length, trades: bot.trades.length, tokens: bot.market.size, retardFluxMs: bot.feedLag.medianMs(), fluxSain: wsSource ? (wsSource.health.blockReason(Date.now()) ?? 'oui') : undefined, retardFlux10s: wsSource?.health.latency(Date.now()).recent, helius: wsSource?.governor.summary(), latence: bot.latency.summary() }),
    30_000,
  );
  heartbeat.unref();

  // FEED_CLOCK=chain : le bot vit sur l'horloge de la blockchain + un retard simulé (ex. Helius ~400 ms),
  // au lieu du retard réel du flux reçu. Les événements bruts restent enregistrés tels quels.
  const clock = kind !== 'sim' ? makeChainClock() : undefined;
  if (clock) log.info(`horloge simulée : flux à ${env.num('FEED_SIM_LAG_MS', 400)} ms de la blockchain (hypothèse, pas une mesure)`);

  for await (const raw of source.events()) {
    recorder?.record(raw);
    if (showEvents) printEvent(raw);
    for (const e of clock ? clock.process(raw) : [raw]) await bot.handle(e);
    if (stopping) break;
  }
  for (const e of clock?.flush() ?? []) await bot.handle(e);
  if (clock) console.log(`Horloge simulée : ${clock.late} événement(s) arrivé(s) trop en désordre pour être replacés`);
  clearInterval(heartbeat);

  const report = await bot.finish();
  console.log('\n' + printReport(report));
  console.log('Latences :', bot.latency.summary());
  console.log(`Journal : ${journal.path}`);
  if (recorder) console.log(`Événements rejouables : ${recorder.file}`);
  if (wsSource) console.log('Flux (reçus / arrivés premiers) :', wsSource.stats);
  if (wsSource && wsBackupEndpoints().length) console.log(`Secours Helius : ${wsSource.backup.summary}`);
  if (wsSource) console.log(`Santé du flux : ${wsSource.health.summary()}`);
  const lag = bot.feedLag.medianMs();
  if (lag !== null) console.log(`Retard médian du flux en fin de session : ${(lag / 1000).toFixed(2)} s`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
