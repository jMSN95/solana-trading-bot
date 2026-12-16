/**
 * Programmes, discriminators Anchor (8 octets) et offsets de l'IDL pump.fun.
 *
 * ⚠️ pump.fun change régulièrement ses comptes (ex. mise à jour du 28/04/2026 signalée par
 * Chainstack). Avant le flux réel, compare avec l'IDL à jour :
 * https://github.com/chainstacklabs/pumpfun-bonkfun-bot (README).
 * Les décodeurs ne lisent que les premiers champs : un ajout en fin de structure ne casse rien.
 */
import { createHash } from 'node:crypto';

export const PROGRAMS = {
  pumpFun: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
  pumpSwap: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
} as const;

/** SOL « emballé ». */
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
/** Clé nulle : quote_mint observé en direct (2026) pour les courbes en SOL natif — la grande majorité. */
export const NATIVE_SOL_QUOTE = '11111111111111111111111111111111';
export const isSolQuote = (mint: string | undefined): boolean => mint === undefined || mint === NATIVE_SOL_QUOTE || mint === WSOL_MINT;

export const DECIMALS = { sol: 9, pumpToken: 6 } as const;
export const LAMPORTS_PER_SOL = 1e9;
export const TOKEN_UNIT = 1e6;

/** Courbe initiale pump.fun, en unités humaines. */
export const CURVE = {
  virtualSol: 30,
  virtualTokens: 1_073_000_000,
  realTokens: 793_100_000,
  /** SOL réel levé à la complétion (≈ migration PumpSwap). */
  graduationSol: 85,
} as const;

/** Rent d'un compte de token associé, rendue à la fermeture. */
export const ATA_RENT_SOL = 0.00203928;

/** sha256("<namespace>:<nom>")[0..8] — convention Anchor. */
export function discriminator(namespace: 'global' | 'event' | 'account', name: string): Buffer {
  return createHash('sha256').update(`${namespace}:${name}`).digest().subarray(0, 8);
}

export const INSTRUCTION = {
  create: discriminator('global', 'create'),
  buy: discriminator('global', 'buy'), // 66063d1201daebea
  sell: discriminator('global', 'sell'), // 33e685a4017f83ad
} as const;

export const EVENT = {
  create: discriminator('event', 'CreateEvent'), // 1b72a94ddeeb6376
  trade: discriminator('event', 'TradeEvent'), // bddb7fd34ee661ee
  complete: discriminator('event', 'CompleteEvent'), // 5f72619cd42e9808
} as const;

/** Compte BondingCurve : ordre TOKEN puis SOL. */
export const BONDING_CURVE_ACCOUNT = {
  discriminator: discriminator('account', 'BondingCurve'),
  offsets: {
    virtualTokenReserves: 8,
    virtualSolReserves: 16,
    realTokenReserves: 24,
    realSolReserves: 32,
    tokenTotalSupply: 40,
    complete: 48,
  },
} as const;
