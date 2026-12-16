/**
 * Décodage des événements Anchor de pump.fun depuis les logs « Program data: <base64> ».
 * L'événement contient les montants réellement exécutés ET les réserves après le trade :
 * pas besoin d'API tierce ni d'un second appel RPC pour avoir le prix.
 *
 * Layout 2026 (IDL chainstacklabs/pumpfun-bonkfun-bot, idl/pump_fun_idl.json) : les champs
 * historiques sont en tête, puis viennent frais, mayhem mode, actionnaires et surtout la
 * « quote » (monnaie de cotation de la courbe : SOL, USDC, ou un autre token). Les champs
 * récents sont optionnels : un ancien événement plus court reste décodable.
 */
import { EVENT, isSolQuote } from '../../config/programs';
import { base58 } from '../shared/base58';
import type { MarketEvent } from '../types';
import { curveFromRaw } from './curve';

/** Extension 2026 du TradeEvent (absente sur les événements anciens). */
export interface TradeQuote {
  /** Frais de protocole et frais créateur réellement appliqués à ce trade (points de base). */
  feeBps: number;
  creatorFeeBps: number;
  ixName: string;
  mayhemMode: boolean;
  quoteMint: string;
  quoteAmount: bigint;
  virtualQuoteReserves: bigint;
  realQuoteReserves: bigint;
}

export type PumpEvent =
  | {
      type: 'create';
      name: string;
      symbol: string;
      uri: string;
      mint: string;
      bondingCurve: string;
      user: string;
      creator: string;
      /** Extension 2026 */
      mayhemMode?: boolean;
      quoteMint?: string;
      depth?: number;
      timestamp?: bigint;
    }
  | {
      type: 'trade';
      mint: string;
      solAmount: bigint;
      tokenAmount: bigint;
      isBuy: boolean;
      user: string;
      timestamp: bigint;
      virtualSolReserves: bigint;
      virtualTokenReserves: bigint;
      realSolReserves: bigint;
      realTokenReserves: bigint;
      quote?: TradeQuote;
    }
  | { type: 'complete'; user: string; mint: string; bondingCurve: string; timestamp: bigint; quoteMint?: string };

/** Lecteur Borsh little-endian minimal. Lève RangeError si le buffer est trop court. */
class Reader {
  private at = 0;
  constructor(private readonly b: Buffer) {}
  get left(): number {
    return this.b.length - this.at;
  }
  private take(n: number): number {
    if (n > this.left) throw new RangeError('buffer trop court');
    const start = this.at;
    this.at += n;
    return start;
  }
  skip(n: number): void {
    this.take(n);
  }
  bool(): boolean {
    return this.b.readUInt8(this.take(1)) !== 0;
  }
  u8(): number {
    return this.b.readUInt8(this.take(1));
  }
  u32(): number {
    return this.b.readUInt32LE(this.take(4));
  }
  u64(): bigint {
    return this.b.readBigUInt64LE(this.take(8));
  }
  i64(): bigint {
    return this.b.readBigInt64LE(this.take(8));
  }
  pubkey(): string {
    const s = this.take(32);
    return base58(this.b.subarray(s, s + 32));
  }
  string(): string {
    const len = this.u32();
    const s = this.take(len);
    return this.b.toString('utf8', s, s + len);
  }
}

/** Lit la partie 2026 du TradeEvent ; undefined si l'événement est d'un format plus ancien. */
function readTradeQuote(r: Reader): TradeQuote | undefined {
  try {
    r.skip(32); // fee_recipient
    const feeBps = Number(r.u64());
    r.skip(8 + 32); // fee, creator
    const creatorFeeBps = Number(r.u64());
    r.skip(8); // creator_fee
    r.skip(1 + 8 + 8 + 8 + 8); // track_volume, total_unclaimed, total_claimed, current_sol_volume, last_update_timestamp
    const ixName = r.string();
    const mayhemMode = r.bool();
    r.skip(8 + 8 + 8 + 8); // cashback_fee_bps, cashback, buyback_fee_bps, buyback_fee
    r.skip(r.u32() * (32 + 2)); // shareholders: Vec<{ address, share_bps: u16 }>
    return {
      feeBps,
      creatorFeeBps,
      ixName,
      mayhemMode,
      quoteMint: r.pubkey(),
      quoteAmount: r.u64(),
      virtualQuoteReserves: r.u64(),
      realQuoteReserves: r.u64(),
    };
  } catch {
    return undefined;
  }
}

const is = (data: Buffer, disc: Buffer) => data.length >= 8 && data.compare(disc, 0, 8, 0, 8) === 0;

export function decodeEvent(data: Buffer): PumpEvent | null {
  try {
    const r = new Reader(data.subarray(8));
    if (is(data, EVENT.trade)) {
      const base = {
        type: 'trade' as const,
        mint: r.pubkey(),
        solAmount: r.u64(),
        tokenAmount: r.u64(),
        isBuy: r.bool(),
        user: r.pubkey(),
        timestamp: r.i64(),
        virtualSolReserves: r.u64(),
        virtualTokenReserves: r.u64(),
        realSolReserves: r.u64(),
        realTokenReserves: r.u64(),
      };
      const quote = readTradeQuote(r);
      return quote ? { ...base, quote } : base;
    }
    if (is(data, EVENT.create)) {
      const name = r.string();
      const symbol = r.string();
      const uri = r.string();
      const mint = r.pubkey();
      const bondingCurve = r.pubkey();
      const user = r.pubkey();
      const creator = r.left >= 32 ? r.pubkey() : user;
      const ev: PumpEvent = { type: 'create', name, symbol, uri, mint, bondingCurve, user, creator };
      try {
        ev.timestamp = r.i64();
        r.skip(8 + 8 + 8 + 8 + 32); // réserves virtuelles/réelles, supply, token_program
        ev.mayhemMode = r.bool();
        r.skip(1); // is_cashback_enabled
        ev.quoteMint = r.pubkey();
        r.skip(8 + 8 + 1); // virtual_quote_reserves, creator_fee_bps, is_holder_reward
        ev.depth = r.u8();
      } catch {
        /* format ancien */
      }
      return ev;
    }
    if (is(data, EVENT.complete)) {
      const ev: PumpEvent = { type: 'complete', user: r.pubkey(), mint: r.pubkey(), bondingCurve: r.pubkey(), timestamp: r.i64() };
      if (r.left >= 32) ev.quoteMint = r.pubkey();
      return ev;
    }
  } catch {
    return null; // layout inattendu : on ignore au lieu de planter
  }
  return null;
}

const PREFIX = 'Program data: ';

export function decodeLogLine(line: string): PumpEvent | null {
  return line.startsWith(PREFIX) ? decodeEvent(Buffer.from(line.slice(PREFIX.length), 'base64')) : null;
}

/**
 * Normalise en MarketEvent. `ts` = heure de réception locale (ms).
 * Courbe cotée en SOL (natif ou WSOL) → montants et réserves pris dans les champs « quote ».
 * Courbe cotée autrement → `quoteMint` renseigné, la couche décision refusera de la trader.
 */
const chainMs = (t: bigint | undefined): number | undefined => (t !== undefined && t > 0n ? Number(t) * 1000 : undefined);

export function toMarketEvent(ev: PumpEvent, ts: number, signature?: string, slot?: number): MarketEvent {
  switch (ev.type) {
    case 'create':
      return { kind: 'create', ts, mint: ev.mint, creator: ev.creator, name: ev.name, symbol: ev.symbol, quoteMint: ev.quoteMint, chainTs: chainMs(ev.timestamp), slot, signature };
    case 'trade': {
      const q = ev.quote;
      const useQuote = q !== undefined && isSolQuote(q.quoteMint);
      return {
        kind: 'trade',
        ts,
        mint: ev.mint,
        trader: ev.user,
        isBuy: ev.isBuy,
        sol: Number(useQuote ? q.quoteAmount : ev.solAmount) / 1e9,
        tokens: Number(ev.tokenAmount) / 1e6,
        curve: curveFromRaw({
          virtualSolReserves: useQuote ? q.virtualQuoteReserves : ev.virtualSolReserves,
          virtualTokenReserves: ev.virtualTokenReserves,
          realSolReserves: useQuote ? q.realQuoteReserves : ev.realSolReserves,
          realTokenReserves: ev.realTokenReserves,
        }),
        quoteMint: q?.quoteMint,
        mayhemMode: q?.mayhemMode,
        feeBps: q ? q.feeBps + q.creatorFeeBps : undefined,
        chainTs: chainMs(ev.timestamp),
        slot,
        signature,
      };
    }
    case 'complete':
      return { kind: 'migrate', ts, mint: ev.mint, chainTs: chainMs(ev.timestamp), slot, signature };
  }
}

const DAY_MS = 86_400_000;
const MAX_SOL = 1e7; // aucune courbe pump.fun ne détient 10 millions de SOL

/**
 * Rejette un événement invraisemblable (variante mal décodée, données corrompues).
 * Vu en direct le 24/11/2026 : 1 TradeEvent sur ~500 000 avec une heure de l'an 27 milliards,
 * qui faisait exploser la mémoire de l'horloge simulée.
 */
export function isPlausible(e: MarketEvent, receivedAt: number): boolean {
  if (e.kind === 'tick') return true;
  if (e.chainTs !== undefined && Math.abs(e.chainTs - receivedAt) > DAY_MS) return false;
  if (e.kind === 'trade') {
    const c = e.curve;
    const nums = [e.sol, e.tokens, c.virtualSol, c.virtualTokens, c.realSol, c.realTokens];
    if (!nums.every((x) => Number.isFinite(x) && x >= 0)) return false;
    if (e.sol > MAX_SOL || c.virtualSol > MAX_SOL || c.realSol > MAX_SOL) return false;
  }
  return true;
}
