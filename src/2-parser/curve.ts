/**
 * Bonding curve pump.fun : produit constant sur réserves virtuelles.
 *   Prix (SOL) = (virtualSolReserves / 1e9) / (virtualTokenReserves / 1e6)
 */
import { BONDING_CURVE_ACCOUNT, CURVE, LAMPORTS_PER_SOL, TOKEN_UNIT } from '../../config/programs';
import type { Curve } from '../types';

export const LAUNCH_PRICE = CURVE.virtualSol / CURVE.virtualTokens;
const K0 = CURVE.virtualSol * CURVE.virtualTokens;

export function freshCurve(): Curve {
  return { virtualSol: CURVE.virtualSol, virtualTokens: CURVE.virtualTokens, realSol: 0, realTokens: CURVE.realTokens, complete: false };
}

export const price = (c: Curve): number => c.virtualSol / c.virtualTokens;

/**
 * Réserves de départ, retrouvées par l'invariant k = vSol × vTok (les courbes 2026 « mayhem »
 * ne démarrent pas toutes à 30 SOL) : vSol0 = vSol − realSol, vTok0 = k / vSol0.
 */
export function launchReserves(c: Curve): { virtualSol: number; virtualTokens: number } | null {
  const vs0 = c.virtualSol - c.realSol;
  if (!(vs0 > 0.01) || !(c.virtualTokens > 0)) return null;
  return { virtualSol: vs0, virtualTokens: (c.virtualSol * c.virtualTokens) / vs0 };
}

/** Prix actuel / prix de lancement de CETTE courbe. */
export function multiple(c: Curve): number {
  const l = launchReserves(c);
  return l ? price(c) / (l.virtualSol / l.virtualTokens) : 1;
}

/** Part des tokens vendables déjà achetée (0-100). */
export function progressPct(c: Curve): number {
  const l = launchReserves(c);
  if (!l) return Math.min(100, (c.realSol / CURVE.graduationSol) * 100);
  const sold = l.virtualTokens - c.virtualTokens;
  const total = sold + c.realTokens;
  return total > 0 ? Math.min(100, Math.max(0, (sold / total) * 100)) : 100;
}

/** Courbe cohérente (réserves de départ positives) ? Sinon ses chiffres ne sont pas exploitables. */
export const isConsistentCurve = (c: Curve): boolean => launchReserves(c) !== null;

/** Réserves virtuelles en SOL correspondant à un multiple du prix de lancement (k constant). */
export const virtualSolForMultiple = (m: number): number => Math.sqrt(K0 * m * LAUNCH_PRICE);

export function priceFromRaw(virtualSolLamports: bigint, virtualTokenRaw: bigint): number {
  if (virtualTokenRaw === 0n) return 0;
  return Number(virtualSolLamports) / LAMPORTS_PER_SOL / (Number(virtualTokenRaw) / TOKEN_UNIT);
}

export function curveFromRaw(r: {
  virtualSolReserves: bigint;
  virtualTokenReserves: bigint;
  realSolReserves: bigint;
  realTokenReserves: bigint;
  complete?: boolean;
}): Curve {
  return {
    virtualSol: Number(r.virtualSolReserves) / LAMPORTS_PER_SOL,
    virtualTokens: Number(r.virtualTokenReserves) / TOKEN_UNIT,
    realSol: Number(r.realSolReserves) / LAMPORTS_PER_SOL,
    realTokens: Number(r.realTokenReserves) / TOKEN_UNIT,
    complete: r.complete ?? false,
  };
}

/** Données brutes du compte BondingCurve (abonnement `accounts`). */
export function decodeCurveAccount(data: Buffer): Curve {
  const o = BONDING_CURVE_ACCOUNT.offsets;
  if (data.length <= o.complete) throw new Error(`compte BondingCurve trop court (${data.length} o)`);
  return curveFromRaw({
    virtualTokenReserves: data.readBigUInt64LE(o.virtualTokenReserves),
    virtualSolReserves: data.readBigUInt64LE(o.virtualSolReserves),
    realTokenReserves: data.readBigUInt64LE(o.realTokenReserves),
    realSolReserves: data.readBigUInt64LE(o.realSolReserves),
    complete: data.readUInt8(o.complete) !== 0,
  });
}

/** Tokens obtenus pour `sol` (hors frais). */
export function quoteBuy(c: Curve, sol: number): number {
  if (sol <= 0 || c.complete) return 0;
  const out = c.virtualTokens - (c.virtualSol * c.virtualTokens) / (c.virtualSol + sol);
  return Math.max(0, Math.min(out, c.realTokens));
}

/** SOL obtenus pour `tokens` (hors frais). */
export function quoteSell(c: Curve, tokens: number): number {
  if (tokens <= 0) return 0;
  const out = c.virtualSol - (c.virtualSol * c.virtualTokens) / (c.virtualTokens + tokens);
  return Math.max(0, Math.min(out, c.realSol));
}

export function buy(c: Curve, sol: number): { curve: Curve; tokens: number; sol: number } {
  const tokens = quoteBuy(c, sol);
  if (tokens <= 0) return { curve: c, tokens: 0, sol: 0 };
  const k = c.virtualSol * c.virtualTokens;
  const spent = tokens >= c.realTokens ? k / (c.virtualTokens - tokens) - c.virtualSol : sol;
  const realTokens = c.realTokens - tokens;
  return {
    curve: {
      virtualSol: c.virtualSol + spent,
      virtualTokens: c.virtualTokens - tokens,
      realSol: c.realSol + spent,
      realTokens,
      complete: realTokens <= 1e-6,
    },
    tokens,
    sol: spent,
  };
}

export function sell(c: Curve, tokens: number): { curve: Curve; sol: number } {
  const sol = quoteSell(c, tokens);
  if (sol <= 0) return { curve: c, sol: 0 };
  return {
    curve: {
      virtualSol: c.virtualSol - sol,
      virtualTokens: c.virtualTokens + tokens,
      realSol: c.realSol - sol,
      realTokens: c.realTokens + tokens,
      complete: c.complete,
    },
    sol,
  };
}

/**
 * Courbe telle qu'elle serait si NOS tokens fictifs y étaient (notre achat n'existe pas on-chain).
 * Sans ça, quand tous les autres détenteurs sortent, la courbe observée n'a plus de SOL réel et nos
 * tokens fictifs deviennent artificiellement invendables. Par l'invariant k : vTok' = vTok − nos tokens,
 * vSol' = k / vTok', et le SOL réel augmente d'autant (c'est le SOL que notre achat y aurait laissé).
 */
export function withOurTokens(c: Curve, ourTokens: number): Curve {
  if (ourTokens <= 0) return c;
  const vt = c.virtualTokens - ourTokens;
  if (!(vt > 0)) return c;
  const vs = (c.virtualSol * c.virtualTokens) / vt;
  return { virtualSol: vs, virtualTokens: vt, realSol: c.realSol + (vs - c.virtualSol), realTokens: Math.max(0, c.realTokens - ourTokens), complete: c.complete };
}
