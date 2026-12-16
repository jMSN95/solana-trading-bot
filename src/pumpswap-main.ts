/**
 * Trader PumpSwap en ARGENT FICTIF : règle A figée + témoin aléatoire, sur le flux réel.
 *   PUMPSWAP_SOURCE=ws     (défaut) flux WebSocket (WS_ENDPOINTS, sinon point d'accès public)
 *   PUMPSWAP_SOURCE=replay REPLAY_FILES=logs/pumpswap-a.jsonl,logs/pumpswap-b.jsonl
 *   SESSION_SEC=3600       durée de la session live
 * Les swaps bruts sont enregistrés (logs/pumpswap-*.jsonl, même format que research/record-pumpswap.mts)
 * pour la validation hors échantillon avec research/pumpswap_study.py.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { logStream } from './shared/log-files';
import { createInterface } from 'node:readline';
import { PoolMints } from './1-data/pool-mints';
import { decodeSwap, PUMPSWAP_PROGRAM, type Swap } from './2-parser/pumpswap';
import { ECO_EXEC, PumpSwapEngine, type PumpSwapTrade } from './3-strategy/pumpswap-momentum';
import { FeedLag } from './6-monitoring/feed-lag';
import { LogsFeed } from './1-data/logs-feed';
import { Logger, LEVELS } from './6-monitoring/logger';
import { entryGuard } from './shared/entry-guard';
import { ShadowTraders } from './3-strategy/pumpswap-shadow';
import { feedWsEndpoints, httpRpcUrl, recoveryRpc, wsBackupEndpoints } from './shared/endpoints';
import { rpcFetch } from './shared/rpc-failover';
import { env } from './shared/env';
import { entryMessage, exitMessage, TelegramNotifier, telegramCredentials } from './6-monitoring/telegram';
import { liveAlertText, refusalAlert, systemAlertText, type SystemAlert } from './5-execution/live/alerts';
import { checkPreviousSession } from './6-monitoring/session-check';
import { Platform } from './v4/platform';
import { DayPolicy, MODE_NAME, WEEKDAY_FR } from './v4/jours-us';
import { HourGate, type Mode, parisToEpoch } from './v4/schedule';
import { writeReport } from './v4/report';
import { catalogue, cVendeursAge, cVendeursG4, cVendeursG4E6, cVendeursMises, durees, lpBurnedAccounts, mises, NOUVELLES, OFFICIELLES, setOrientationLookup, sweep } from './v4/strategies';
import { PoolAge } from './v4/pool-age';
import { MigrationWatch, migrationX5 } from './v4/migration';
import { PoolNeufWatch, poolNeuf30, poolNeuf30A, withHoursFilter } from './v4/pool-neuf';
import { ZArms, ZBrain, poolNeuf30Z } from './v4/pn30z';
import { spot } from './2-parser/pumpswap';
import { effQuote } from './3-strategy/pumpswap-momentum';
import { NewPoolBuffer } from './v4/new-pool-buffer';
import { LiquidityWatch, liqRow, makeRpc, type ProbeRow, RugProbe } from './v4/rug-probe';
import type { ETrade, Pos } from './bot-e/trader';
import { BufferedAppender } from './shared/log-writer';
import { variantsFromEnv } from './v4/garde/config';
import { loadLiveConfig } from './5-execution/live/config';
import { LiveTrader } from './5-execution/live/live-trader';
import { type PowerLevel, powerLevel, powerText, readPower } from './6-monitoring/power';

env.load();
if (!env.bool('DRY_RUN', true)) {
  console.error('DRY_RUN=false refusé : ce projet ne contient aucune exécution réelle.');
  process.exit(1);
}
// Garde-fou de mode (étape 0 bis, après l'incident du 30/11 midi : un « rejeu » parti en direct parce qu'une variable
// zsh contenant plusieurs réglages n'avait pas été découpée → PUMPSWAP_SOURCE valait « replay REPLAY_FILES=… »).
// On ne démarre JAMAIS en direct sur un réglage ambigu : source inconnue, ou fichiers de rejeu fournis sans le mode rejeu.
{
  const src = env.str('PUMPSWAP_SOURCE', 'ws');
  const files = env.list('REPLAY_FILES');
  const why =
    src !== 'ws' && src !== 'replay'
      ? `PUMPSWAP_SOURCE=« ${src} » inconnu (ws ou replay)`
      : src === 'ws' && files.length
        ? 'REPLAY_FILES fourni sans PUMPSWAP_SOURCE=replay'
        : src === 'replay' && !files.length
          ? 'PUMPSWAP_SOURCE=replay sans REPLAY_FILES'
          : null;
  if (why) {
    console.error(`${why} : refus de démarrer (garde-fou contre un faux rejeu en direct). Rien n'a été lancé.`);
    process.exit(1);
  }
}
const logDir = env.str('LOG_DIR', 'logs');
mkdirSync(logDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const tradesFile = `${logDir}/pumpswap-trades-${stamp}.jsonl`;
const exec = { ...ECO_EXEC, feedLagMs: env.num('FEED_SIM_LAG_MS', 400) };
const realClock = env.str('FEED_CLOCK', 'chain') === 'real';
// sens des pools (WSOL en base ou en cotation), lu on-chain une fois par pool, cache partagé entre sessions
const mints = new PoolMints(httpRpcUrl(), `${logDir}/pool-mints.jsonl`, rpcFetch());
const engine = new PumpSwapEngine(
  undefined,
  exec,
  env.num('PAPER_SEED', 7),
  (t: PumpSwapTrade) => {
    appendFileSync(tradesFile, JSON.stringify({ ...t, at: new Date().toISOString() }) + '\n');
  },
  env.bool('PUMPSWAP_ORIENT', true) ? mints : undefined,
);
// PUMPSWAP_RULE_A=false : la règle A historique (et son témoin) ne trade plus ; le carnet et l'enregistrement des swaps continuent
engine.legacyA = env.bool('PUMPSWAP_RULE_A', true);
const lag = new FeedLag();
// Règle C (anti-rug) + 10 témoins du hasard pour A et pour C, en direct (PUMPSWAP_SHADOW=false pour couper)
if (env.bool('PUMPSWAP_SHADOW', true)) {
  engine.shadow = new ShadowTraders(engine.book, engine.rule, exec, env.num('PAPER_SEED', 7), (t: PumpSwapTrade) => appendFileSync(tradesFile, JSON.stringify({ ...t, at: new Date().toISOString() }) + '\n'), `${logDir}/pool-first-seen.jsonl`);
}

// Plateforme v4 (plan du 27/11) : C, E-réf, variantes de C, C-STRICT, MOMENTUM, D en observation, portefeuille commun.
// Même flux et même carnet que les bots historiques, aucune connexion de plus. V4=false pour la couper.
const sessionStart = new Date();
const parisParts = (d: Date) => Object.fromEntries(new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
const pp = parisParts(sessionStart);
const v4Day = env.str('V4_DAY', `${pp.year}-${pp.month}-${pp.day}`);
const v4Label = env.str('V4_LABEL', `${v4Day} session ${pp.hour}h${pp.minute}`);
const v4Dir = env.str('V4_DIR', `${logDir}/v4`);
// Horaires adaptatifs (30/11) : V4_HORAIRE=adaptatif (défaut) | fixe | off ; calendrier lu dans V4_HORAIRE_ETAT.
// En direct, l'heure est celle de l'horloge (Paris) ; en rejeu, celle de la séance rejouée (V4_DAY + heure de V4_LABEL).
const hMode = env.str('V4_HORAIRE', 'adaptatif') as Mode;
if (!['adaptatif', 'fixe', 'off'].includes(hMode)) {
  console.error(`V4_HORAIRE=${hMode} inconnu (adaptatif, fixe ou off)`);
  process.exit(1);
}
const isReplay = env.str('PUMPSWAP_SOURCE', 'ws') === 'replay';
const lm = /(\d{1,2})h(\d{2})/.exec(v4Label);
const replayStart = lm ? parisToEpoch(v4Day, Number(lm[1]), Number(lm[2])) : sessionStart.getTime();
const gate = HourGate.load(hMode, env.str('V4_HORAIRE_ETAT', `${env.str('V4_HORAIRE_DIR', 'logs/v4')}/horaire-etat.json`), isReplay ? replayStart : undefined);
// Mode selon le jour de New York (America/New_York), actif à partir du 02/12/2026 00h00 NY : V4_JOURS=on (défaut) | off.
// Même horloge que le calendrier horaire (rejeu compris). Lun–ven normal, samedi surveillance, dimanche prudent.
const jMode = env.str('V4_JOURS', 'on');
if (!['on', 'off'].includes(jMode)) {
  console.error(`V4_JOURS=${jMode} inconnu (on ou off)`);
  process.exit(1);
}
const days = new DayPolicy(jMode === 'on', gate);
{
  const d = days.at(0);
  console.log(`Jour de New York : ${WEEKDAY_FR[d.weekday]} ${d.day} — mode ${d.active ? MODE_NAME[d.mode] : `normal (règles par jour ${days.enabled ? 'actives à partir du 2026-12-02 00h00 NY' : 'désactivées : V4_JOURS=off'})`} — ARGENT FICTIF`);
}
// GARDE : comptes à créer (lève une erreur au démarrage si V4_GARDE ou GARDE_MODULES est invalide)
const gardeVariants = env.bool('V4', true) ? variantsFromEnv() : [];
// GARDE_SONDE=on (défaut off) : état on-chain (créateur, autorités, jetons LP) des pools candidats, EN DIRECT seulement,
// RPC public en lecture seule, une requête à la fois. Sans sonde, le score de rug compte « on-chain inconnu ».
let gardeOnProbe: ((pool: string, r: ProbeRow) => void) | undefined;
let gardeOnError: (() => void) | undefined;
const gardeProbe =
  gardeVariants.length && env.str('GARDE_SONDE', 'off') === 'on' && !isReplay
    ? new RugProbe(makeRpc(httpRpcUrl(), 10_000, rpcFetch()), (r) => {
        appendFileSync(`${v4Dir}/garde-sonde-${v4Day}.jsonl`, JSON.stringify({ ...r, session: v4Label }) + '\n');
        if (r.ok) gardeOnProbe?.(r.pool, r);
        else gardeOnError?.();
      })
    : undefined;
if (gardeVariants.length) console.log(`GARDE : ${gardeVariants.map((v) => v.name).join(', ')}${gardeProbe ? ' — sonde on-chain des candidats' : ''} — ARGENT FICTIF`);
// Compte TEST C+vendeurs-âge90×2 (01/12 au soir) : V4_CV_AGE90=on (défaut off), avec V4_STRATEGIES=officiel seulement.
// = C+vendeurs + pool vu depuis ≤ 90 min toutes séances confondues (V4_DIR/pool-age.jsonl) + mise 0,5 SOL. Ajouté en dernier :
// C+vendeurs et les autres comptes sont inchangés. Retour arrière : enlever la variable.
const cvAge90On = env.bool('V4', true) && env.str('V4_STRATEGIES', '') === 'officiel' && env.str('V4_CV_AGE90', 'off') === 'on';
const poolAge = cvAge90On ? new PoolAge(`${v4Dir}/pool-age.jsonl`, [`${logDir}/pool-first-seen.jsonl`]) : undefined;
// Compte TEST C+vendeurs-0,5×8 (01/12 au soir) : V4_CV_MISES=on (défaut off), avec V4_STRATEGIES=officiel seulement. Ajouté
// après tous les autres : comptes existants inchangés. Retour arrière : enlever la variable.
const cvMisesOn = env.bool('V4', true) && env.str('V4_STRATEGIES', '') === 'officiel' && env.str('V4_CV_MISES', 'off') === 'on';
// Compte TEST C+vendeurs-G4 (03/12) : V4_CV_G4=on (défaut off), avec V4_STRATEGIES=officiel seulement. Sortie G4 de l'étude
// Gemini du 02/12. Ajouté après tous les autres : comptes existants inchangés. Retour arrière : enlever la variable.
const cvG4On = env.bool('V4', true) && env.str('V4_STRATEGIES', '') === 'officiel' && env.str('V4_CV_G4', 'off') === 'on';
if (cvG4On) console.log('compte test C+vendeurs-G4 : sortie fenêtre 280 s / garde ≥ +8 % / trailing 2 % — ARGENT FICTIF');
// Compte TEST C+vendeurs-G4-E6 (03/12 au soir) : V4_CV_G4E6=on (défaut off), avec V4_STRATEGIES=officiel seulement. Entrée
// C+vendeurs + achats nets 60 s ≥ 2 % de la réserve, sortie G4. Ajouté en dernier : comptes existants inchangés.
const cvG4E6On = env.bool('V4', true) && env.str('V4_STRATEGIES', '') === 'officiel' && env.str('V4_CV_G4E6', 'off') === 'on';
if (cvG4E6On) console.log('compte test C+vendeurs-G4-E6 : entrée achats nets ≥ 2 % de la réserve, sortie G4 — ARGENT FICTIF');
// Comptes TEST LP brûlé (09/12 au soir, PARAMETRES section 31) : V4_LPB=on (défaut off), avec V4_STRATEGIES=officiel seulement.
// G4-E6 et C-STRICT limités aux pools pump.fun migrés (« quote-sol », LP brûlé). Ajoutés en dernier, témoins à part :
// comptes existants inchangés. Retour arrière : enlever la variable.
const lpbOn = env.bool('V4', true) && env.str('V4_STRATEGIES', '') === 'officiel' && env.str('V4_LPB', 'off') === 'on';
if (lpbOn) {
  setOrientationLookup((pool) => mints.map.get(pool));
  console.log('comptes test LPB-G4-E6 et LPB-C-STRICT : pools pump.fun migrés seulement (LP brûlé) — ARGENT FICTIF');
}
// Compte TEST MIG-X5 (10/12, PARAMETRES section 34) : V4_MIG=on (défaut off), avec V4_STRATEGIES=officiel seulement. Pools
// pump.fun migrés de < 2 min avec ≥ 20 achats dans une minute, sortie ×5 ou 15 min réelles. Ajouté en dernier, témoins à
// part : comptes existants inchangés. Recopiable par le réel (LIVE_ACCOUNT=MIG-X5). Retour arrière : enlever la variable.
const migOn = env.bool('V4', true) && env.str('V4_STRATEGIES', '') === 'officiel' && env.str('V4_MIG', 'off') === 'on';
// 10/12 : « pool d'une séance précédente » = connu AU DÉMARRAGE. Avant : poolAge.has(), mais poolAge note le pool dès son
// 1er swap, alors que le moteur ne le voit qu'une fois son sens résolu (quelques secondes plus tard) : chaque pool neuf
// passait pour ancien → 0 signal PN-30 / MIG-X5 en prod (14h-16h du 10/12 : 1 436 « connus » sur 2 259).
// Rejeu (10/12) : V4_KNOWN_POOLS = fichier d'adresses (une par ligne) déjà vues avant l'heure rejouée, pour exclure les
// pools « anciens » comme le fait la prod ; sans lui, le rejeu prend ces pools pour neufs et fausse PN-30 / MIG-X5.
const knownFile = isReplay ? env.str('V4_KNOWN_POOLS', '') : '';
// 10/12 23h : réserve virtuelle des pools pour rejouer les journaux qui ne la portent pas (fichier « pool vq » par ligne)
const vqFile = isReplay ? env.str('V4_POOL_VQ', '') : '';
if (vqFile) {
  const vqMap = new Map<string, number>();
  for (const l of readFileSync(vqFile, 'utf8').split('\n')) {
    const [k, v] = l.trim().split(/\s+/);
    if (k && v !== undefined && Number.isFinite(Number(v))) vqMap.set(k, Number(v));
  }
  engine.book.vqLookup = (pool) => vqMap.get(pool);
  console.log(`rejeu : réserve virtuelle de ${vqMap.size} pools (${vqFile})`);
}
const knownAtStart = knownFile
  ? new Set(readFileSync(knownFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean))
  : poolAge && !isReplay
    ? poolAge.snapshot()
    : undefined;
const migWatch = migOn
  ? new MigrationWatch({ orientation: (pool) => mints.map.get(pool), ...(knownAtStart ? { knownBefore: (pool: string) => knownAtStart.has(pool) } : {}) })
  : undefined;
// Compte TEST PN-30 (10/12, PARAMETRES section 35) : V4_PN=on (défaut off), avec V4_STRATEGIES=officiel seulement. Pools
// pump.fun migrés, ≥ 20 achats dans leur 1re ou 2e minute, réserve 20-80 SOL, ventes ≤ 52,74 % des achats ; sortie +30 % /
// −50 % net ou 30 min réelles. Ajouté en dernier : comptes existants inchangés. Retour arrière : enlever la variable.
const pnOn = env.bool('V4', true) && env.str('V4_STRATEGIES', '') === 'officiel' && env.str('V4_PN', 'off') === 'on';
// 11/12 (§40, demande de l'utilisateur) : les positions PN passent à la séance suivante au lieu d'être vendues à l'heure
// pleine (V4_CARRY=off pour revenir en arrière). Jamais en rejeu (chaque heure y est un processus à part).
const carryOn = env.str('V4_CARRY', 'on') === 'force' || (!isReplay && env.str('V4_CARRY', 'on') !== 'off');
const pnLate = carryOn ? { noEntryFromMinute: 58 } : {};
// 15/12 (ménage, demande de l'utilisateur) : PN-30 de base retiré, remplacé par PN-30-A (même entrée, meilleure sortie).
// Retour arrière : V4_PN30_BASE=on.
const pn30BaseOn = env.str('V4_PN30_BASE', 'on') !== 'off';
const pnWatch = pnOn && pn30BaseOn
  ? new PoolNeufWatch({ ...pnLate, orientation: (pool) => mints.map.get(pool), ...(knownAtStart ? { knownBefore: (pool: string) => knownAtStart.has(pool) } : {}) })
  : undefined;
// 10/12 (§36) : PN-30-A, même entrée, sa propre surveillance (une entrée par pool et par compte)
const pnaWatch = pnOn
  ? new PoolNeufWatch({ ...pnLate, orientation: (pool) => mints.map.get(pool), ...(knownAtStart ? { knownBefore: (pool: string) => knownAtStart.has(pool) } : {}) })
  : undefined;
// 10/12 soir (§38) : PN30z, entrée PN-30, objectif et stop par token selon sa volatilité, cerveau qui choisit son réglage
// à chaque séance parmi 10 suivis en parallèle. ARGENT FICTIF SEULEMENT (V4_PN30Z=off pour le retirer).
const pnzOn = pnOn && env.str('V4_PN30Z', 'on') !== 'off';
const pnzWatch = pnzOn
  ? new PoolNeufWatch({ ...pnLate, orientation: (pool) => mints.map.get(pool), vq: (pool) => engine.book.get(pool)?.vq, ...(knownAtStart ? { knownBefore: (pool: string) => knownAtStart.has(pool) } : {}) })
  : undefined;
const pnzBrain = pnzOn ? new ZBrain(env.str('PN30Z_DIR', v4Dir)) : undefined;
const pnzArms = pnzBrain
  ? new ZArms(
      (pool) => {
        const st = engine.book.get(pool);
        return st && st.base > 0 ? spot(st.base, effQuote(st)) : undefined;
      },
      (r) => pnzBrain.record(r),
      env.str('PN30Z_PATHS', 'off') === 'on',
      !carryOn,
    )
  : undefined;
// 12/12 (§41) : PN-30-A-H et PN30z-H = mêmes stratégies sans entrée 8h-12h / 20h-24h (Paris) et glissement d'entrée ≤ 3 %.
// ARGENT FICTIF SEULEMENT ; chaque compte a sa propre surveillance. PN30z-H suit le réglage du cerveau de PN30z sans
// rien lui apprendre (ses bras ne sont pas enregistrés). Retrait : V4_PNH=off.
const pnhOn = pnOn && env.str('V4_PNH', 'on') !== 'off';
const pnaHWatch = pnhOn
  ? new PoolNeufWatch({ ...pnLate, orientation: (pool) => mints.map.get(pool), ...(knownAtStart ? { knownBefore: (pool: string) => knownAtStart.has(pool) } : {}) })
  : undefined;
const pnzHWatch = pnhOn && pnzBrain
  ? new PoolNeufWatch({ ...pnLate, orientation: (pool) => mints.map.get(pool), vq: (pool) => engine.book.get(pool)?.vq, ...(knownAtStart ? { knownBefore: (pool: string) => knownAtStart.has(pool) } : {}) })
  : undefined;
const pnzHArms = pnzHWatch
  ? new ZArms(
      (pool) => {
        const st = engine.book.get(pool);
        return st && st.base > 0 ? spot(st.base, effQuote(st)) : undefined;
      },
      () => {},
      false,
      !carryOn,
    )
  : undefined;
if (pnaHWatch) console.log('compte test PN-30-A-H : PN-30-A sans entrée 8h-12h / 20h-24h (Paris), glissement d\'entrée ≤ 3 % (§41) — ARGENT FICTIF');
if (pnzHWatch) console.log('compte test PN30z-H : PN30z sans entrée 8h-12h / 20h-24h (Paris), glissement d\'entrée ≤ 3 % (§41) — ARGENT FICTIF');
if (pnzBrain) console.log(`compte test PN30z : entrée PN-30, objectif et stop selon la volatilité de chaque token ; cerveau : réglage ${pnzBrain.state.arm} (${pnzBrain.state.last?.reason ?? ''}) — ARGENT FICTIF`);
if (pnaWatch) console.log('compte test PN-30-A : entrée PN-30, stop au point mort après +20 %, mise 0,05 si gros acheteur — ARGENT FICTIF');
if (pnWatch) console.log(`compte test PN-30 : pools pump.fun migrés, 1re minute active, +30 % / −50 % net ou 30 min réelles${poolAge && !isReplay ? ' (pools des séances précédentes exclus)' : ''} — ARGENT FICTIF`);
if (migWatch) console.log(`compte test MIG-X5 : pools pump.fun migrés de < 2 min, ×5 ou 15 min réelles${poolAge && !isReplay ? ' (pools des séances précédentes exclus)' : ''} — ARGENT FICTIF`);
if (cvMisesOn) console.log('compte test C+vendeurs-0,5×8 : mise 0,5 SOL, 8 positions — ARGENT FICTIF');
if (poolAge) console.log(`compte test C+vendeurs-âge90×2 : âge des pools toutes séances (${poolAge.size} pools connus) — ARGENT FICTIF`);
if (env.bool('V4', true)) {
  mkdirSync(v4Dir, { recursive: true });
  engine.platform = new Platform(engine.book, {
    firstSeenFile: `${logDir}/pool-first-seen.jsonl`,
    onTrade: (t) => appendFileSync(`${v4Dir}/trades-${v4Day}.jsonl`, JSON.stringify({ ...t, session: v4Label, at: new Date().toISOString() }) + '\n'),
    dailyFile: `${v4Dir}/portefeuille-${v4Day}.json`,
    gate,
    days,
    // Modules GARDE (30/11 au soir) : V4_GARDE=off (défaut) | on | variantes ; comptes séparés, journaux séparés
    ...(gardeVariants.length
      ? {
          garde: {
            variants: gardeVariants,
            label: v4Label,
            day: v4Day,
            stateFile: `${v4Dir}/garde-etat-${v4Day}.json`,
            memoryFile: `${v4Dir}/garde-memoire.json`,
            sessionsFile: `${v4Dir}/garde-sessions-${v4Day}.jsonl`,
            onTrade: (t: ETrade) => appendFileSync(`${v4Dir}/garde-trades-${v4Day}.jsonl`, JSON.stringify({ ...t, session: v4Label, at: new Date().toISOString() }) + '\n'),
            journal: (r: Record<string, unknown>) => appendFileSync(`${v4Dir}/garde-${v4Day}.jsonl`, JSON.stringify({ ...r, session: v4Label, at: new Date().toISOString() }) + '\n'),
            ...(gardeProbe ? { onProbeRequest: (pool: string) => gardeProbe.request(pool, 'GARDE', engine.book.now, (engine.book.get(pool)?.quote ?? 0) / 1e9, engine.book.now) } : {}),
          },
        }
      : {}),
    // V4_STRATEGIES=sweep : tests hors ligne des grilles (C, C-STRICT, MOMENTUM + une variable à la fois), sans portefeuille
    ...(env.str('V4_STRATEGIES', '') === 'sweep' ? { defs: [...catalogue().filter((d) => ['C', 'C-STRICT', 'MOMENTUM'].includes(d.id)), ...sweep()], portfolio: false } : {}),
    // V4_STRATEGIES=mises (01/12) : étude hors ligne mise / positions de C+vendeurs, sans portefeuille
    ...(env.str('V4_STRATEGIES', '') === 'mises' ? { defs: mises(), portfolio: false } : {}),
    // V4_STRATEGIES=durees (02/12) : étude hors ligne de la durée de détention max de C+vendeurs, sans portefeuille
    ...(env.str('V4_STRATEGIES', '') === 'durees' ? { defs: durees(), portfolio: false } : {}),
    // V4_STRATEGIES=officiel (décision du 29/11) : seulement C, C+vendeurs et C-STRICT ; les autres restent dans le code (archives)
    // + S1, S2, S3 (pré-enregistrées le 30/11 au soir) : comptes de recherche et témoins seulement, hors portefeuille.
    // V4_NOUVELLES=off pour les couper.
    ...(env.str('V4_STRATEGIES', '') === 'officiel'
      ? { defs: [...catalogue().filter((d) => OFFICIELLES.includes(d.id)), ...(env.str('V4_NOUVELLES', 'on') === 'off' ? [] : NOUVELLES), ...(poolAge ? [cVendeursAge(poolAge)] : []), ...(cvMisesOn ? [cVendeursMises()] : []), ...(cvG4On ? [cVendeursG4()] : []), ...(cvG4E6On ? [cVendeursG4E6()] : []), ...(lpbOn ? lpBurnedAccounts() : []), ...(migWatch ? [migrationX5(migWatch)] : []), ...(pnWatch ? [poolNeuf30(pnWatch)] : []), ...(pnaWatch ? [poolNeuf30A(pnaWatch)] : []), ...(pnzWatch && pnzBrain && pnzArms ? [poolNeuf30Z(pnzWatch, pnzBrain.state.arm, pnzArms)] : []), ...(pnaHWatch ? [withHoursFilter(poolNeuf30A(pnaHWatch, 'PN-30-A-H'), pnaHWatch)] : []), ...(pnzHWatch && pnzBrain && pnzHArms ? [withHoursFilter(poolNeuf30Z(pnzHWatch, pnzBrain.state.arm, pnzHArms, 'PN30z-H'), pnzHWatch)] : [])] }
      : {}),
  });
}

if (engine.platform?.garde) {
  const g = engine.platform.garde;
  gardeOnProbe = (pool, r) => g.ingestProbe(pool, r);
  gardeOnError = () => g.reportError(engine.book.now);
}

// 11/12 (§40) : reprise des positions PN gardées par la séance précédente (fichier écrit à sa fin, lu une seule fois)
const carryFile = `${v4Dir}/positions-reportees.json`;
type CarryFile = { at: string; accounts: Record<string, Pos[]>; pools: Record<string, NonNullable<ReturnType<typeof engine.book.snapshot>>>; pn30z?: unknown[] };
let carriedIn = 0;
if (carryOn && engine.platform && existsSync(carryFile)) {
  try {
    const c = JSON.parse(readFileSync(carryFile, 'utf8')) as CarryFile;
    renameSync(carryFile, `${v4Dir}/positions-reportees.lu.json`);
    const ageMin = (Date.now() - Date.parse(c.at)) / 60_000;
    if (ageMin > 10) console.log(`⚠️ positions de la séance précédente NON reprises : fichier vieux de ${Math.round(ageMin)} min (bot arrêté entre-temps)`);
    else {
      for (const [pool, st] of Object.entries(c.pools)) engine.book.seed(pool, st);
      for (const a of engine.platform.carryAccounts()) {
        const list = c.accounts[a.name] ?? [];
        a.carryIn(list);
        carriedIn += list.length;
      }
      if (c.pn30z && pnzArms) pnzArms.importTracks(c.pn30z);
      console.log(`positions reprises de la séance précédente : ${carriedIn} (${Object.keys(c.pools).length} pools)`);
    }
  } catch (e) {
    console.log(`⚠️ positions de la séance précédente illisibles : ${String(e).slice(0, 200)}`);
  }
}

/** 11/12 (§40) : fin de séance, positions PN gardées écrites pour la séance suivante (appelé après engine.finish(true)). */
function writeCarry(): number {
  if (!carryOn || !engine.platform) return 0;
  const accounts: Record<string, Pos[]> = {};
  const pools: CarryFile['pools'] = {};
  let n = 0;
  for (const a of engine.platform.carryAccounts()) {
    const list = a.carryOut();
    if (!list.length) continue;
    accounts[a.name] = list;
    n += list.length;
    for (const p of list) {
      const st = engine.book.snapshot(p.pool);
      if (st) pools[p.pool] = st;
    }
  }
  const out: CarryFile = { at: new Date().toISOString(), accounts, pools, ...(pnzArms ? { pn30z: pnzArms.exportTracks() } : {}) };
  writeFileSync(carryFile, JSON.stringify(out));
  return n;
}

// Alertes Telegram sortantes (TELEGRAM_NOTIFY=C+vendeurs) : un message à l'achat et à la vente de cette stratégie seule
// (pas ses témoins, pas le portefeuille). Jamais en rejeu. Le bot n'écoute pas Telegram.
const tg = engine.platform ? TelegramNotifier.fromEnv(env, `${v4Dir}/telegram-${v4Day}.json`) : null;
// TELEGRAM_NOTIFY=C+vendeurs@horaire : alertes du jumeau qui suit le calendrier horaire
const tgGroup = tg ? engine.platform?.groups.find((g) => g.def.id === tg.strategy.replace(/@horaire$/, '')) : undefined;
const tgAcct = tg?.strategy.endsWith('@horaire') ? tgGroup?.twin : tgGroup?.acct;
if (tg && !tgAcct) console.log(`Telegram : stratégie « ${tg.strategy} » absente de cette séance, aucune alerte`);
if (tg && tgGroup && tgAcct && engine.platform) {
  const acct = tgAcct;
  const market = engine.platform.market;
  const hour = () => ({ pnl: acct.realizedPnl(), n: acct.trades.length, wins: acct.trades.filter((t) => t.pnlSol > 0).length });
  // TELEGRAM_NOTIFY_ACHATS=off (07/12, choix de l'utilisateur) : un message par position fermée seulement, avec son résultat
  const tgBuys = env.bool('TELEGRAM_NOTIFY_ACHATS', true);
  if (tgBuys) acct.onOpen = (p) => {
    const now = engine.book.now;
    const f = market.stats(p.pool, now, 60_000);
    const ctx = {
      netBuy60: f.net,
      buyers60: f.buyers,
      buyShare60: f.buySol + f.sellSol > 0 ? f.buySol / (f.buySol + f.sellSol) : undefined,
      poolAgeMin: market.ageMs(p.pool, now) / 60_000,
      openPositions: acct.open.size,
      maxOpen: tgGroup.def.session.maxOpen,
      hourPnl: hour().pnl,
    };
    tg.push(p.pool, (mint) => entryMessage(tg.strategy, p, tgGroup.def.exit, ctx, mint));
  };
  acct.onClose = (t) => {
    const h = hour();
    const day = tg.addDay(t.pnlSol);
    tg.push(t.pool, (mint) => exitMessage(tg.strategy, t, { openPositions: acct.open.size, hourPnl: h.pnl, hourTrades: h.n, hourWins: h.wins }, day, mint));
  };
  console.log(`Telegram : alertes ${tgBuys ? "d'achat et de vente" : 'de vente (une par position fermée)'} pour ${tg.strategy}`);
}

// Sonde anti-rug (audit du 30/11, étape 1) : JOURNAL SEULEMENT, aucune décision ne la lit (V4_RUGPROBE=on, défaut off).
//  - retraits / dépôts de liquidité déduits du flux (√k), en direct comme en rejeu → V4_DIR/liquidite-JOUR.jsonl ;
//  - à chaque entrée d'un compte non-témoin : créateur, jetons LP, token (RPC public, lecture seule, jamais en rejeu)
//    → V4_DIR/rug-probe-JOUR.jsonl.
const rugProbeOn = env.str('V4_RUGPROBE', 'off') === 'on' && !!engine.platform;
const liq = rugProbeOn
  ? new LiquidityWatch(env.num('V4_RUGPROBE_SEUIL', 0.03), (e) => {
      const o = mints.map.get(e.pool);
      appendFileSync(`${v4Dir}/liquidite-${v4Day}.jsonl`, JSON.stringify({ ...liqRow(e, o === 'quote-sol' ? 'quote' : o === 'base-sol' ? 'base' : undefined), at: new Date().toISOString() }) + '\n');
    })
  : undefined;
const probe =
  rugProbeOn && !isReplay
    ? new RugProbe(makeRpc(httpRpcUrl(), 10_000, rpcFetch()), (r) => appendFileSync(`${v4Dir}/rug-probe-${v4Day}.jsonl`, JSON.stringify({ ...r, session: v4Label }) + '\n'), liq)
    : undefined;
if (probe && engine.platform) {
  const pf = engine.platform.portfolio;
  for (const acct of [...engine.platform.groups.flatMap((g) => [g.acct, ...(g.twin ? [g.twin] : [])]), ...(pf ? [pf] : [])]) {
    const prev = acct.onOpen; // alertes Telegram éventuelles : gardées, appelées d'abord
    acct.onOpen = (p) => {
      prev?.(p);
      try {
        probe.request(p.pool, p.account, p.entryTc, p.entryReserveSol, engine.book.now);
      } catch {
        /* journal seulement */
      }
    };
  }
}
if (rugProbeOn) console.log(`Sonde anti-rug : retraits de liquidité${probe ? ' + état on-chain à chaque entrée' : ' (rejeu : sans RPC)'} — journal seulement`);
// Exécution réelle (refonte du 01/12) : LIVE_MODE=off (défaut, rien ne change) | ombre (transactions simulées) | reel.
// Recopie les décisions du compte LIVE_ACCOUNT (PORTEFEUILLE par défaut) avec ses propres plafonds : cf. 5-execution/live.
const liveCfg = loadLiveConfig({ isReplay, logDir });
let liveTrader: LiveTrader | undefined;
/** Alertes du réel envoyées une à une, dans l'ordre ; attendues en fin de séance (au plus 10 s). */
let liveAlertChain: Promise<unknown> = Promise.resolve();
/** Envoi d'une alerte du réel (préfixe RÉEL/OMBRE ajouté), si Telegram est branché pour l'exécution. */
let liveAlert: ((a: SystemAlert) => void) | undefined;
/** Canal Telegram de l'exécution : compteurs envoyés/échecs écrits au bilan de séance (07/12, jamais comptés avant). */
let liveTgRef: TelegramNotifier | undefined;
/** Résumé fictif de l'heure du compte suivi, pour le bilan Telegram de fin de séance (07/12). */
let liveResume: (() => Record<string, unknown>) | undefined;
/** 11/12 (§40) : positions ombre/réel gardées en fin de séance = celles que le compte suivi garde. */
let liveKeep: ((pool: string) => boolean) | undefined;
if (liveCfg.mode !== 'off') {
  const plat = engine.platform;
  const acct = !plat ? undefined : liveCfg.account === 'PORTEFEUILLE' ? plat.portfolio : plat.groups.find((g) => g.def.id === liveCfg.account)?.acct;
  if (!acct) throw new Error(`LIVE_ACCOUNT=${liveCfg.account} : compte absent de cette séance (V4=on et V4_STRATEGIES=officiel requis)`);
  liveResume = () => ({ compte: liveCfg.account.replace(/^C\+vendeurs-/, ''), trades: acct.trades.length, gagnes: acct.trades.filter((t) => t.pnlSol > 0).length, pnlSol: acct.realizedPnl() });
  const lt = new LiveTrader(liveCfg);
  liveTrader = lt;
  // Alertes Telegram du réel (03/12) : en réel toujours (si jeton et conversation connus), en ombre avec LIVE_TELEGRAM=on
  if (liveCfg.mode === 'reel' || env.bool('LIVE_TELEGRAM', false)) {
    const { token, chatId } = telegramCredentials(env);
    if (token && chatId) {
      const liveTg = new TelegramNotifier(token, chatId, 'RÉEL', `${logDir}/live/telegram-${v4Day}.json`, httpRpcUrl(), rpcFetch());
      liveTgRef = liveTg;
      const sendAlert = (text: string): void => {
        liveAlertChain = liveAlertChain.then(() => liveTg.send(text)).catch(() => undefined);
      };
      liveAlert = (a) => sendAlert(systemAlertText(a, liveCfg.mode));
      const seen = new Set<string>();
      // LIVE_TELEGRAM_ACHATS=off (06/12, avis Gemini) : plus d'alerte à chaque achat réussi ; ventes, échecs et arrêts restent
      const buyAlerts = env.bool('LIVE_TELEGRAM_ACHATS', true);
      lt.onEvent = (row) => {
        if (row.event === 'achat' && !buyAlerts) return;
        // refus d'achat : seulement ceux qui arrêtent le réel (perte du jour, erreurs, STOP, solde), une fois chacun
        // (08/12 : un message clair par TYPE de refus et par heure — avant, chaque montant de « perte possible » différent
        // repartait en message)
        if (row.event === 'achat-refuse') {
          const a = refusalAlert(row);
          if (!a || seen.has(a.key)) return;
          seen.add(a.key);
          sendAlert(a.text);
          return;
        }
        const text = liveAlertText(row);
        if (text) sendAlert(text);
      };
      console.log(`Telegram : alertes de l'exécution ${liveCfg.mode === 'reel' ? 'réelle' : 'ombre (LIVE_TELEGRAM=on)'}`);
    } else console.log(`Telegram : ${liveCfg.mode === 'reel' ? '⚠️ RÉEL SANS ALERTE' : 'ombre sans alerte'} (jeton ou conversation introuvable)`);
  }
  // init APRÈS le branchement de Telegram (06/12) : avant, l'événement « demarrage » (et une reprise rapide) était
  // journalisé avant lt.onEvent, donc jamais envoyé — le message horaire « ❤️ en marche » ne partait pas.
  liveKeep = (pool) => acct.holds(pool);
  await lt.init({ holds: (pool) => acct.holds(pool) });
  acct.onDecision = (d) => lt.onDecision(d);
  console.log(lt.banner());
}
// Séance précédente terminée sans bilan (processus tué) : signalée au démarrage de la suivante, une seule fois (06/12)
if (!isReplay) {
  mkdirSync(`${logDir}/live`, { recursive: true });
  // 10/12 soir (audit, avis ChatGPT) : ~4 Go de journaux par jour ; alerte au démarrage de chaque séance sous 20 Go libres
  try {
    const fsInfo = statfsSync(logDir);
    const freeGb = Math.round((fsInfo.bavail * fsInfo.bsize) / 1e9);
    if (freeGb < 20) {
      console.log(`⚠️ disque : ${freeGb} Go libres seulement`);
      // 14/12 : une alerte Telegram par jour (le 13/12 : une par heure de 15h à 23h), sauf sous 8 Go (rouge, à chaque séance)
      const mark = `${logDir}/live/alerte-disque-${v4Day}`;
      if (freeGb < 8 || !existsSync(mark)) {
        writeFileSync(mark, `${freeGb}\n`);
        liveAlert?.({ kind: 'disque', libreGo: freeGb });
      }
    }
  } catch {
    /* statfs indisponible : rien */
  }
  const missed = checkPreviousSession(logDir, `${logDir}/live/seances-sans-bilan.json`);
  if (missed) {
    console.log(`⚠️ séance du ${missed} terminée sans bilan (processus arrêté de force) : positions et journal à vérifier`);
    liveAlert?.({ kind: 'seance-sans-bilan', seance: String(missed) });
  }
}
// 10/12 : swaps des pools neufs dont le sens n'est pas encore résolu, rendus à PN-30 / PN-30-A / MIG-X5 (voir new-pool-buffer.ts)
const newPoolWatchers = [pnWatch, pnaWatch, pnzWatch, migWatch].filter((w): w is NonNullable<typeof w> => !!w);
const newPools = !isReplay && newPoolWatchers.length ? new NewPoolBuffer() : undefined;
const handleSwap = (s: Swap): void => {
  if (newPools && !knownAtStart?.has(s.pool)) {
    const o = mints.map.get(s.pool);
    if (o === undefined) newPools.hold(s);
    else if (newPools.has(s.pool)) for (const b of newPools.release(s.pool, o, s.chainTs)) for (const w of newPoolWatchers) w.observe(b);
  }
  engine.handle(s);
  liveTrader?.noteUser(s.pool, s.user); // ombre : détenteurs récents, pour simuler la vente
  poolAge?.observe(s.pool, engine.book.now);
  liq?.add(s);
};

function report(extra: Record<string, unknown> = {}): void {
  if (engine.platform) {
    writeReport(engine.platform, { label: v4Label, day: v4Day, out: `${v4Dir}/plateforme-${v4Day}.md`, sessionsFile: `${v4Dir}/sessions-${v4Day}.jsonl`, horaireFile: `${v4Dir}/horaire-sessions-${v4Day}.jsonl` });
    console.log(`plateforme v4 : ${v4Dir}/plateforme-${v4Day}.md`);
  }
  const m = engine.momentum.summary();
  const r = engine.random.summary();
  console.log(`\n=== PumpSwap — argent fictif ===`);
  console.log(`pools suivis : ${engine.book.pools.size}, swaps écartés comme aberrants : ${engine.book.rejected}, signaux : ${engine.signals}, trous du flux (> 5 s) : ${engine.gaps}`);
  console.log(`sens des pools : ${mints.map.size} connus, swaps remis dans le bon sens ${engine.flipped}, ignorés (sens inconnu) ${engine.unresolved}, ignorés (pas en SOL) ${engine.notSol}, erreurs RPC ${mints.errors}, délais dépassés ${mints.timeouts}, en attente ${mints.backlog}`);
  console.log(`règle A   : ${JSON.stringify(m)}`);
  console.log(`hasard    : ${JSON.stringify(r)}`);
  if (engine.shadow) {
    const sh = engine.shadow.summary();
    const f = (xs: number[]) => xs.filter(Number.isFinite).map((x) => x.toFixed(2)).join(' / ') || 'aucun trade';
    console.log(`règle C   : ${JSON.stringify(sh.C)} (signaux C : ${engine.shadow.signalsC})`);
    console.log(`10 témoins A (%/trade) : ${f(sh.randomA)}`);
    console.log(`10 témoins C (%/trade) : ${f(sh.randomC)}`);
    console.log(`règle D   : ${JSON.stringify(sh.D)} (signaux D : ${engine.shadow.signalsD})`);
    console.log(`10 témoins D (%/trade) : ${f(sh.randomD)}`);
  }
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
  if (env.bool('PUMPSWAP_ORIENT', true)) {
    // seuls les pools assez actifs pour devenir éligibles (≥ minSwaps) sont résolus : les autres (spam, des
    // centaines de milliers par heure) ne peuvent jamais trader, inutile d'interroger le RPC public pour eux
    const n = new Map<string, number>();
    for (const r of rows) n.set(r.pool, (n.get(r.pool) ?? 0) + 1);
    await mints.resolveAll([...n].filter(([p, c]) => c >= engine.rule.minSwaps && !mints.map.has(p)).map(([p]) => p));
  }
  for (const s of rows) handleSwap(s);
  engine.finish(carryOn);
  if (carryOn) console.log(`positions gardées pour la séance suivante : ${writeCarry()}`);
  report({ fichiers: files.join(', '), swaps: rows.length });
}

/**
 * Live : flux fiable commun (cf. 1-data/logs-feed) — course entre flux, reconnexion rapide, secours Helius sous
 * plafonds jour / mois, coupures détectées, rattrapage complet du trou, garde centrale des achats (entry-guard).
 *
 * Swaps rattrapés après une coupure : écrits dans le fichier brut (marqués `recovered`), pour que les rejeux et les
 * verdicts aient des données complètes. Ils ne sont PAS rejoués dans le moteur live : il vit sur l'heure des blocs et
 * le flux a déjà repris avec des swaps plus récents ; chaque swap porte les réserves APRÈS lui, donc l'état de chaque
 * pool est à jour dès son premier swap live, et les achats restent suspendus pendant le rattrapage et 60 s après.
 */
function live(): void {
  const endpoints = feedWsEndpoints(); // vide si gRPC seul ; public seulement si PUBLIC_ENDPOINTS ≠ off
  const rawFile = `${logDir}/pumpswap-${stamp}.jsonl`;
  // swaps bruts : écriture tamponnée (1 écriture par seconde au lieu d'une par swap), mêmes octets (étape 0 bis)
  const raw = new BufferedAppender(rawFile);
  let swaps = 0;
  let recoveredSwaps = 0;
  let done = false;
  /** Cause du premier arrêt demandé (11/12 : positions gardées seulement en fin normale de séance). */
  let stopReason = '';
  const end = Date.now() + env.num('SESSION_SEC', 3600) * 1000;

  const record = (s: Swap, ts: number, recovered: boolean) =>
    raw.write(
      JSON.stringify({ ts, chainTs: s.chainTs, slot: s.slot, sig: s.sig, isBuy: s.isBuy, base: s.base, quote: s.quote, poolBase: s.poolBase, poolQuote: s.poolQuote, feeBps: s.feeBps, pool: s.pool, user: s.user, ...(s.vq !== undefined ? { vq: s.vq } : {}), ...(recovered ? { recovered: true } : {}) }),
    );

  type Item = { key: string; slot: number; chainTs: number; s: Swap };
  const log = new Logger(env.oneOf('LOG_LEVEL', LEVELS, 'info'), 'pumpswap');
  const backups = wsBackupEndpoints();
  const feed = new LogsFeed<Item>(
    {
      label: 'PumpSwap',
      program: PUMPSWAP_PROGRAM,
      endpoints,
      backupEndpoints: backups,
      // flux public PumpSwap : 11 à 17 s de retard habituel (25/11) ; même seuil que la garde de qualité v4 (QUALITY.maxLagMs)
      maxLagMs: env.num('PUMPSWAP_MAX_LAG_MS', 10_000),
      recovery: recoveryRpc(),
      decode: (logs, sig, slot, t) => {
        const items: Item[] = [];
        let rejected = 0;
        for (const l of logs) {
          if (!l.startsWith('Program data: ')) continue;
          const s = decodeSwap(l.slice(14), t, slot ?? 0, sig);
          if (!s || s.slot === 0) continue;
          if (Math.abs(s.chainTs - t) > 86_400_000) {
            rejected++;
            continue;
          }
          items.push({ key: s.pool, slot: s.slot, chainTs: s.chainTs, s });
        }
        return { items, rejected };
      },
      onLive: (items, t) => {
        for (const { s } of items) {
          swaps++;
          lag.add(t, s.chainTs);
          if (realClock) exec.feedLagMs = lag.medianMs() ?? exec.feedLagMs;
          record(s, t, false);
          handleSwap(s);
        }
      },
      onRecovered: (items, _stale, t) => {
        for (const { s } of items) {
          recoveredSwaps++;
          record(s, t, true);
        }
      },
    },
    log,
  );
  // garde centrale : aucune entrée (A, hasard, C, D, v4, témoins, portefeuille) sur un flux coupé / incomplet / en retard
  if (env.bool('FEED_GUARD', true)) entryGuard.set(() => feed.health.blockReason(Date.now()));
  feed.start();
  mints.start(250); // 09/12 : 1 lot/s ne suivait pas une vague de 210 000 pools (file de 130 000, ~30 min)
  console.log(`PumpSwap fictif : ${endpoints.length} flux${backups.length ? ' + secours Helius' : ''}, horloge ${realClock ? 'réelle (retard mesuré)' : `simulée (${exec.feedLagMs} ms)`} — swaps bruts : ${rawFile}`);

  // 04/12 : alerte si le flux reste coupé plus de FEED_ALERT_GAP_MS (60 s) — coupure réseau du 04/12 03h31 — et garde
  // d'alimentation du Mac (sur batterie : achats réels refusés ; critique : tout vendu ; alertes à chaque changement).
  const gapAlertMs = env.num('FEED_ALERT_GAP_MS', 60_000);
  let gapAlerted = 0;
  const criticalPct = env.num('POWER_CRITICAL_PCT', 20);
  let powerLvl: PowerLevel = 'secteur';
  const checkPower = (): void => {
    void readPower().then((ps) => {
      if (!ps || done) return;
      const lvl = powerLevel(ps, criticalPct);
      if (lvl === powerLvl) return;
      powerLvl = lvl;
      if (liveTrader) liveTrader.power = lvl;
      const text = powerText(lvl, ps, criticalPct);
      console.log(`${new Date().toISOString()} alimentation : ${text}`);
      liveAlert?.({ kind: 'alimentation', level: lvl, pct: ps.pct, criticalPct });
    });
  };
  checkPower();
  let watchTicks = 0;
  // 05/12 : alerte quand le flux gRPC est reconnecté pour retard (incident du 04/12, 20h40-21h42).
  // 14/12 : seulement si les achats restent suspendus pour retard (pas coupure, suivie ci-dessous) au moins
  // FEED_ALERT_GAP_MS ; les décrochages Chainstack de 5-30 s réparés seuls (14 les 12-13/12) n'envoient plus rien.
  let blockedSince = 0;
  let lagAlerted = false;
  const watch = setInterval(() => {
    const t = Date.now();
    const h = feed.health;
    // retard seulement : la stabilisation de 60 s après une coupure courte ne doit pas déclencher d'alerte
    const lagBlocked = !h.inGap && (feed.health.blockReason(t)?.startsWith('retard anormal') ?? false);
    if (!lagBlocked) {
      if (lagAlerted) liveAlert?.({ kind: 'flux-retabli', secondes: Math.round((t - blockedSince) / 1000) });
      blockedSince = 0;
      lagAlerted = false;
    } else if (!blockedSince) blockedSince = t;
    else if (!lagAlerted && t - blockedSince >= gapAlertMs) {
      lagAlerted = true;
      liveAlert?.({ kind: 'flux-retard', n: feed.lagWatch.reconnects });
    }
    if (h.inGap && !gapAlerted && t - h.gapSince >= gapAlertMs) {
      gapAlerted = h.gapSince;
      liveAlert?.({ kind: 'flux-coupe', secondes: Math.round((t - h.gapSince) / 1000) });
    } else if (!h.inGap && gapAlerted) {
      liveAlert?.({ kind: 'flux-retabli', secondes: Math.round((t - gapAlerted) / 1000) });
      gapAlerted = 0;
    }
    if (++watchTicks % 3 === 0) checkPower(); // toutes les 15 s
  }, 5000);
  const hb = setInterval(() => {
    const l = feed.health.latency(Date.now());
    console.log(
      `${new Date().toISOString()} swaps=${swaps} rattrapés=${recoveredSwaps} pools=${engine.book.pools.size} signaux=${engine.signals} A=${JSON.stringify(engine.momentum.summary())} hasard=${engine.random.summary().pnlSol} retardFlux=${lag.medianMs()}ms (p90 10 s ${l.recent.p90 ?? '?'} ms) achats=${feed.health.blockReason(Date.now()) ?? 'autorisés'} sensInconnu=${engine.unresolved} attente=${mints.backlog} helius=${feed.governor.summary()} ${feed.governor.telemetry()}`,
    );
  }, 300_000);
  const stop = (): void => {
    if (done) return;
    done = true;
    clearInterval(hb);
    clearInterval(watch);
    mints.stop();
    feed.stop();
    raw.close();
    entryGuard.set(undefined);
    // 11/12 (§40) : positions gardées seulement à la fin NORMALE de l'heure ; un arrêt à la main (SIGINT, SIGTERM) vend tout
    const carryNow = carryOn && stopReason === 'fin de la durée de séance';
    engine.finish(carryNow);
    if (carryNow) console.log(`positions gardées pour la séance suivante : ${writeCarry()}`);
    const reconnexions = Object.values(feed.stats).reduce((a, x) => a + x.reconnects, 0);
    report({
      swaps,
      swapsRattrapes: recoveredSwaps,
      reconnexions,
      retardMedianFluxMs: lag.medianMs() ?? 'n/a',
      santeDuFlux: feed.health.summary(),
      entreesRefuseesParLaGarde: entryGuard.refused,
      ...(migWatch ? { migX5: { ...migWatch.counts, poolsSuivis: migWatch.tracked } } : {}),
      ...(pnWatch ? { pn30: { ...pnWatch.counts, poolsSuivis: pnWatch.tracked } } : {}),
      ...(pnaWatch ? { pn30a: { ...pnaWatch.counts, poolsSuivis: pnaWatch.tracked } } : {}),
      ...(pnzWatch ? { pn30z: { ...pnzWatch.counts, poolsSuivis: pnzWatch.tracked, reglage: pnzBrain?.state.arm, brasTermines: pnzArms?.done.length } } : {}),
      ...(newPools ? { poolsNeufsEnAttente: { rendus: newPools.released, evinces: newPools.dropped, enAttente: newPools.size } } : {}),
      reconnexionsPourRetard: feed.lagWatch.reconnects,
      ...(backups.length ? { secoursHelius: `${feed.governor.summary()} — ${feed.governor.telemetry()}` } : {}),
      swapsBruts: rawFile,
      ...(tg ? { telegram: { envoyes: tg.sent, echecs: tg.failures } } : {}),
      ...(liq ? { sondeAntiRug: { evenementsLiquidite: liq.events, ...(probe ? { sondes: probe.probes, erreurs: probe.errors, ignorees: probe.dropped, enAttente: probe.backlog } : {}) } } : {}),
    });
    // laisse partir les dernières alertes (ventes de fin de session) et les dernières sondes avant de quitter
    // exécution réelle : plus d'achat, positions réelles vendues (au plus 45 s), puis bilan
    const closeLive = liveTrader ? liveTrader.closeAll('fin de séance', undefined, liveResume?.(), carryNow ? liveKeep : undefined).then(() => console.log(`exécution réelle : ${JSON.stringify(liveTrader?.summary())}`)) : Promise.resolve();
    void Promise.all([closeLive.then(() => Promise.race([liveAlertChain, new Promise((r) => setTimeout(r, 10_000))])).then(() => { if (liveTgRef) console.log(`telegram exécution : ${JSON.stringify({ envoyes: liveTgRef.sent, echecs: liveTgRef.failures })}`); }), tg ? tg.flush() : Promise.resolve(), probe ? probe.drain(5000) : Promise.resolve(), gardeProbe ? gardeProbe.drain(3000) : Promise.resolve()]).finally(() => process.exit(0));
  };
  // Diagnostic (03/12 : bilan de la séance de 04h absent, sans trace) : cause de l'arrêt, erreur non rattrapée, code de sortie.
  // Ne change rien au comportement (« uncaughtExceptionMonitor » observe sans rattraper).
  const stopBy = (why: string) => (): void => {
    if (!done) console.error(`${new Date().toISOString()} INFO  arrêt demandé : ${why}`);
    if (!done) stopReason = why;
    stop();
  };
  process.on('uncaughtExceptionMonitor', (err, origin) => console.error(`${new Date().toISOString()} ERROR ${origin} : ${err?.stack ?? err}`));
  process.once('exit', (code) => console.error(`${new Date().toISOString()} INFO  sortie du processus (code ${code}${done ? '' : ', AVANT le bilan'})`));
  setTimeout(stopBy('fin de la durée de séance'), Math.max(0, end - Date.now()));
  // 05/12 (séance de 16h, UTC 15h-16h) : l'arrêt programmé et le SIGINT du lanceur sont arrivés dans la même seconde ;
  // le processus est mort sans bilan ni « sortie du processus » (= tué par un signal sans écouteur). Avec « once », un
  // 2e SIGINT/SIGTERM pendant l'arrêt n'a plus d'écouteur et tue Node net : en réel, plus de vente de fin de séance.
  // « on » : tout signal répété est absorbé, l'arrêt va à son terme (closeAll ≤ 45 s, puis exit).
  process.on('SIGINT', stopBy('SIGINT (lanceur)'));
  process.on('SIGTERM', stopBy('SIGTERM'));
}

if (env.str('PUMPSWAP_SOURCE', 'ws') === 'replay') await replay(env.list('REPLAY_FILES'));
else live();
