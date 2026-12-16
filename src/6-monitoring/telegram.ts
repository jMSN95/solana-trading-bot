/**
 * Alertes Telegram SORTANTES (ARGENT FICTIF) : un message à chaque achat et à chaque vente d'UNE stratégie.
 *
 * Jeton et conversation : ceux du premier bot d'alertes (TELEGRAM_ENV_FILE, par ex. ../alertes-memecoins/memecoin-alerts/.env),
 * lus dans ce fichier sans être copiés ni affichés ; sinon TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID. Seules ces deux
 * valeurs sont lues dans le fichier. Le bot n'écoute rien : aucun ordre ne peut venir de Telegram.
 *
 *   TELEGRAM_NOTIFY=C+vendeurs          stratégie suivie (vide = aucune alerte)
 *   TELEGRAM_ENV_FILE=/chemin/.env      où lire TELEGRAM_BOT_TOKEN et TELEGRAM_CHAT_ID
 * Jamais pendant un rejeu (PUMPSWAP_SOURCE=replay).
 */
import { rpcFetch } from '../shared/rpc-failover';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { ExitParams } from '../bot-e/params';
import type { ETrade, OpenInfo } from '../bot-e/trader';
import { base58 } from '../2-parser/pumpswap';
import { httpRpcUrl } from '../shared/endpoints';

const WSOL = 'So11111111111111111111111111111111111111112';

export interface EntryContext {
  /** Achats nets, acheteurs, part des achats sur 60 s, âge du pool (min), au moment de la décision. */
  netBuy60?: number;
  buyers60?: number;
  buyShare60?: number;
  poolAgeMin?: number;
  openPositions: number;
  maxOpen: number;
  hourPnl: number;
}

export interface ExitContext {
  openPositions: number;
  hourPnl: number;
  hourTrades: number;
  hourWins: number;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fr = (x: number, d = 2) => x.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d });
const sgn = (x: number, d = 2) => (x > 0 ? '+' : x < 0 ? '−' : '') + fr(Math.abs(x), d);
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

/** Raison de sortie lisible, avec son emoji. */
export function exitReason(t: ETrade): string {
  const r = t.reasons[t.reasons.length - 1] ?? '';
  if (t.pnlPct <= -90) return '💀 Pool vidé (rug) : la liquidité a disparu d\'un coup';
  if (t.forcedExit) return '⚠️ Vente forcée (la vente normale échouait)';
  if (r.startsWith('TP')) return '🎯 Objectif atteint (take-profit)';
  if (r.startsWith('SL') || r.startsWith('stop')) return '🛑 Stop-loss touché';
  if (r.startsWith('point mort')) return '🛟 Stop remonté au point mort après +20 % : vendu sans perte';
  if (r.startsWith('trailing')) return '📉 Trailing stop (le prix a reculé depuis son plus haut)';
  if (r.startsWith('durée')) return '⏱️ Durée max atteinte : vendu au prix du moment';
  if (r.startsWith('fin de session')) return '🔚 Fin de l\'heure de trading : vendu au prix du moment';
  return esc(r);
}

export function entryMessage(strategy: string, p: OpenInfo, exit: ExitParams, ctx: EntryContext, mint?: string): string {
  const tp = (p.size * exit.takeProfitPct) / 100;
  const sl = (p.size * exit.stopLossPct) / 100;
  const why: string[] = [];
  if (ctx.netBuy60 !== undefined) why.push(`${fr(ctx.netBuy60, 1)} SOL d'achats nets en 60 s`);
  if (ctx.buyers60 !== undefined) why.push(`${ctx.buyers60} acheteurs différents`);
  if (ctx.buyShare60 !== undefined) why.push(`${fr(ctx.buyShare60 * 100, 0)} % du volume en achats`);
  if (ctx.poolAgeMin !== undefined) why.push(`pool vu depuis ${fr(ctx.poolAgeMin, 0)} min`);
  // 10/12 : stratégies à sortie propre (PN-30…) : TP/SL du compte non utilisés, la règle est dans exit.name
  const ownExit = !(exit.takeProfitPct > 0) || !Number.isFinite(exit.maxHoldMs);
  if (ownExit) why.splice(0, why.length, 'pool tout juste migré de pump.fun, ≥ 20 achats dans sa 1re ou 2e minute, réserve 20-80 SOL, peu de ventes');
  else why.push('aucune grosse vente sur 10 s');
  const exitLines = ownExit
    ? [`🎯 Sortie : <b>${esc(exit.name)}</b>`]
    : [
        `🎯 Objectif : <b>+${fr(exit.takeProfitPct, 0)} %</b> (≈ +${fr(tp, 3)} SOL)`,
        `🛑 Stop-loss : <b>−${fr(exit.stopLossPct, 0)} %</b> (≈ −${fr(sl, 3)} SOL)`,
        `⏱️ Vente au plus tard à <b>${hhmm(Date.now() + exit.maxHoldMs)}</b> (${fr(exit.maxHoldMs / 60_000, 0)} min)`,
      ];
  return [
    `🟢 <b>ACHAT</b> · ${esc(strategy)}`,
    `<i>argent fictif, aucun ordre réel</i>`,
    '',
    `🪙 Token : <code>${esc(mint ?? p.pool)}</code>`,
    `💰 Mise : <b>${fr(p.size, 2)} SOL</b> · pool de ${fr(p.entryReserveSol, 0)} SOL`,
    '',
    ...exitLines,
    '',
    `📋 <b>Pourquoi cet achat</b> : ${why.join(' · ')}.`,
    `📂 Positions ouvertes : ${ctx.openPositions}/${ctx.maxOpen} · heure en cours : ${sgn(ctx.hourPnl, 3)} SOL`,
    ...(p.dataGap ? ['⚠️ Acheté pendant un trou du flux de données : prix exécuté prudemment.'] : []),
  ].join('\n');
}

export function exitMessage(strategy: string, t: ETrade, ctx: ExitContext, dayPnl: number, mint?: string): string {
  const head = t.pnlPct <= -90 ? '💀' : t.pnlSol > 0 ? '✅' : '🔻';
  const word = t.pnlSol > 0 ? 'GAIN' : 'PERTE';
  return [
    `${head} <b>VENTE · ${word} ${sgn(t.pnlPct, 1)} %</b> · ${esc(strategy)}`,
    `<i>argent fictif, aucun ordre réel</i>`,
    '',
    `🪙 Token : <code>${esc(mint ?? t.pool)}</code>`,
    `💵 Résultat : <b>${sgn(t.pnlSol, 4)} SOL</b> (${sgn(t.pnlPct, 1)} %)`,
    `↔️ Misé ${fr(t.solIn, 3)} SOL → récupéré ${fr(t.solOut, 3)} SOL · frais inclus ${fr(t.feesSol, 4)} SOL`,
    `📌 Raison : ${exitReason(t)}`,
    `⌛ Durée de la position : ${dur(t.exitTc - t.entryTc)}`,
    '',
    `📊 Heure en cours : ${ctx.hourTrades} trades, ${ctx.hourWins} gagnants, <b>${sgn(ctx.hourPnl, 3)} SOL</b>`,
    `📅 Aujourd'hui : <b>${sgn(dayPnl, 3)} SOL</b> · positions encore ouvertes : ${ctx.openPositions}`,
  ].join('\n');
}

/** Boutons sous le message : mêmes liens que le premier bot d'alertes (Axiom, DexScreener, RugCheck). */
export function buttons(pool: string, mint?: string): Array<Array<{ text: string; url: string }>> {
  return [
    [{ text: '🚀 Ouvrir sur Axiom', url: `https://axiom.trade/meme/${pool}` }],
    [
      { text: '📊 DexScreener', url: `https://dexscreener.com/solana/${mint ?? pool}` },
      ...(mint ? [{ text: '🛡️ RugCheck', url: `https://rugcheck.xyz/tokens/${mint}` }] : []),
    ],
  ];
}

/** Lit seulement TELEGRAM_BOT_TOKEN et TELEGRAM_CHAT_ID dans un fichier .env (les autres lignes sont ignorées). */
export function readTelegramEnv(file: string): { token?: string; chatId?: string } {
  if (!existsSync(file)) return {};
  const out: { token?: string; chatId?: string } = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    const v = m[2]!.replace(/^["']|["']$/g, '').trim();
    if (m[1] === 'TELEGRAM_BOT_TOKEN') out.token = v;
    else out.chatId = v;
  }
  return out;
}

/** Jeton et conversation Telegram : variables du .env, sinon fichier TELEGRAM_ENV_FILE. */
export function telegramCredentials(e: { str(k: string, d?: string): string }): { token?: string; chatId?: string } {
  const file = e.str('TELEGRAM_ENV_FILE', '');
  const fromFile = file ? readTelegramEnv(file) : {};
  return { token: e.str('TELEGRAM_BOT_TOKEN', '') || fromFile.token, chatId: e.str('TELEGRAM_CHAT_ID', '') || fromFile.chatId };
}

export class TelegramNotifier {
  private queue: Array<{ text: string; pool: string; mint?: string }> = [];
  private busy = false;
  private readonly mints = new Map<string, Promise<string | undefined>>();
  /** File ordonnée : chaque message attend le précédent (une vente ne passe jamais avant son achat). */
  private chain: Promise<void> = Promise.resolve();
  failures = 0;
  sent = 0;

  constructor(
    private readonly token: string,
    private readonly chatId: string,
    readonly strategy: string,
    private readonly dayFile: string,
    private readonly rpcUrl = 'https://api.mainnet-beta.solana.com',
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly gapMs = 1100,
  ) {}

  static fromEnv(e: { str: (k: string, d?: string) => string }, dayFile: string): TelegramNotifier | null {
    const strategy = e.str('TELEGRAM_NOTIFY', '');
    if (!strategy || e.str('PUMPSWAP_SOURCE', 'ws') === 'replay') return null;
    const { token, chatId } = telegramCredentials(e);
    if (!token || !chatId) {
      console.log('Telegram : jeton ou conversation introuvable, aucune alerte');
      return null;
    }
    return new TelegramNotifier(token, chatId, strategy, dayFile, e.str('RPC_URL', '') || httpRpcUrl(), rpcFetch());
  }

  /** PnL du jour cumulé entre les heures (fichier du jour). */
  addDay(pnl: number): number {
    let v = 0;
    try {
      v = (JSON.parse(readFileSync(this.dayFile, 'utf8')) as { pnlSol: number }).pnlSol;
    } catch {
      /* premier trade du jour */
    }
    v += pnl;
    try {
      writeFileSync(this.dayFile, JSON.stringify({ strategy: this.strategy, pnlSol: v, at: new Date().toISOString() }));
    } catch {
      /* alerte seulement */
    }
    return v;
  }

  /** Adresse du token d'un pool PumpSwap (le côté qui n'est pas du WSOL), lue une fois sur le RPC, lecture seule. */
  mintOf(pool: string): Promise<string | undefined> {
    let p = this.mints.get(pool);
    if (!p) {
      p = this.lookup(pool);
      this.mints.set(pool, p);
    }
    return p;
  }

  private async lookup(pool: string): Promise<string | undefined> {
    let mint: string | undefined;
    try {
      const r = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [pool, { encoding: 'base64', dataSlice: { offset: 43, length: 64 } }] }),
        signal: AbortSignal.timeout(5000),
      });
      const j = (await r.json()) as { result?: { value?: { data: [string, string] } | null } };
      const d = j.result?.value ? Buffer.from(j.result.value.data[0], 'base64') : undefined;
      if (d && d.length >= 64) {
        const base = base58(d.subarray(0, 32));
        const quote = base58(d.subarray(32, 64));
        mint = base === WSOL ? quote : base;
      }
    } catch {
      /* lien de repli sur le pool */
    }
    return mint;
  }

  /** Met un message en file ; `build` reçoit l'adresse du token (ou undefined). */
  push(pool: string, build: (mint?: string) => string): void {
    const mint = this.mintOf(pool);
    this.pending++;
    this.chain = this.chain.then(async () => {
      const m = await mint;
      this.queue.push({ text: build(m), pool, mint: m });
      this.pending--;
      await this.drain();
    });
  }
  private pending = 0;

  private async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length) {
      const m = this.queue.shift()!;
      await this.send(m.text, m.pool, m.mint);
      await new Promise((r) => setTimeout(r, this.gapMs));
    }
    this.busy = false;
  }

  /** Envoi avec 3 essais ; le jeton n'apparaît jamais dans les journaux. */
  async send(text: string, pool?: string, mint?: string): Promise<boolean> {
    const body = {
      chat_id: this.chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(pool ? { reply_markup: { inline_keyboard: buttons(pool, mint) } } : {}),
    };
    for (let i = 0; i < 3; i++) {
      try {
        const r = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
        if (r.ok) {
          this.sent++;
          return true;
        }
        const j = (await r.json().catch(() => ({}))) as { parameters?: { retry_after?: number }; description?: string };
        if (r.status === 429) await new Promise((res) => setTimeout(res, 1000 * (j.parameters?.retry_after ?? 2)));
        else {
          console.log(`Telegram : refus ${r.status} (${j.description ?? 'sans détail'})`);
          break;
        }
      } catch {
        await new Promise((res) => setTimeout(res, 2000));
      }
    }
    this.failures++;
    return false;
  }

  /** Attend la fin de la file (fin de session), au plus `maxMs`. */
  async flush(maxMs = 20_000): Promise<void> {
    const end = Date.now() + maxMs;
    while ((this.queue.length || this.busy || this.pending) && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
  }
}
