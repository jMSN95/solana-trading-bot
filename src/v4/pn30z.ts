/**
 * Compte TEST « PN30z » (10/12/2026 soir, PARAMETRES section 38) — ARGENT FICTIF SEULEMENT (jamais recopié par l'ombre ni
 * le réel sans décision de l'utilisateur).
 *
 * Demande de l'utilisateur : un bot qui calcule lui-même l'objectif et le stop de CHAQUE token, et qui apprend seul, jour
 * après jour, de ses erreurs.
 *
 *  1. Entrée : celle de PN-30, sans changement (surveillance à part).
 *  2. Objectif et stop PAR TOKEN : proportionnels à la volatilité réalisée du prix du pool (réserve virtuelle comprise)
 *     entre sa première vue et la clôture de la minute du signal (σ, par minute). À σ = σ de référence (médiane des
 *     entrées PN-30 rejouées), objectif +30 % net et stop −50 % net (= PN-30) ; un token deux fois plus agité a un
 *     objectif et un stop deux fois plus larges. Bornes : objectif +10 à +200 % net, stop −15 à −70 % net. Durée max
 *     30 minutes réelles.
 *  3. Cerveau : à chaque entrée, 10 réglages (« bras ») sont suivis en parallèle sur le même prix réel : multiplicateur
 *     de l'objectif 0,6 / 1 / 1,6 × multiplicateur du stop 0,6 / 1 / 1,6, plus le réglage fixe de PN-30. Chaque vente
 *     hypothétique est exécutée au premier prix vu 2 s après la décision (comme un vrai ordre : un stop pendant un rug
 *     se vend au prix d'après le rug). Au démarrage de chaque séance, le cerveau relit ces résultats (10 derniers jours)
 *     et ne change de réglage que si un autre fait mieux de façon nette (règle pré-enregistrée dans chooseArm). Au plus
 *     un changement par jour. Tout est écrit dans pn30z-cerveau.json et pn30z-bras.jsonl (lus par Obsidian).
 *
 * Ce que le cerveau NE fait PAS : il ne change ni l'entrée, ni la mise, ni le mode (fictif) ; il ne choisit qu'entre
 * des réglages fixés à l'avance, pour ne pas apprendre le bruit (leçon de la piste migration et des 630 règles).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Swap } from '../2-parser/pumpswap';
import type { Pos } from '../bot-e/trader';
import { entryReal, PN, type PoolNeufWatch, poolNeuf30 } from './pool-neuf';
import type { StrategyDef } from './strategies';

export const PNZ = {
  /** σ de référence (par minute) : médiane des 276 entrées PN-30 du rejeu corrigé 03-10/12 (0,0502 ; quartiles 0,041-0,061). */
  sigmaRef: 0.05,
  tpRefNet: 1.3,
  slRefNet: 0.5,
  tpMinNet: 1.1,
  tpMaxNet: 3,
  /** Profondeur du stop (perte nette) : 15 à 70 %. */
  slMinDepth: 0.15,
  slMaxDepth: 0.7,
  mults: [0.6, 1, 1.6],
  startArm: '1x1',
  fixedArm: 'FIXE',
  /** Délai d'une vente réelle (décision → prix d'exécution). */
  fillDelayMs: 2000,
  /** Règle de changement de réglage (pré-enregistrée). */
  windowDays: 10,
  minTrades: 60,
  minDays: 3,
  minGainPts: 1,
  minT: 2,
  minDayShare: 0.6,
} as const;

export const ARMS: readonly string[] = [...PNZ.mults.flatMap((a) => PNZ.mults.map((b) => `${a}x${b}`)), PNZ.fixedArm];

/** Objectif et stop NETS (multiplicateurs du prix d'entrée, frais non compris) d'un bras pour un token de volatilité σ. Pure. */
export function zTargets(sigma: number, arm: string): { tp: number; sl: number } {
  if (arm === PNZ.fixedArm || !(sigma > 0)) return { tp: PN.takeProfitNet, sl: PN.stopLossNet };
  const [a, b] = arm.split('x').map(Number) as [number, number];
  const k = sigma / PNZ.sigmaRef;
  const up = Math.min(PNZ.tpMaxNet - 1, Math.max(PNZ.tpMinNet - 1, (PNZ.tpRefNet - 1) * k * a));
  const down = Math.min(PNZ.slMaxDepth, Math.max(PNZ.slMinDepth, (1 - PNZ.slRefNet) * k * b));
  return { tp: 1 + up, sl: 1 - down };
}

export type ZExit = 'objectif' | 'stop' | 'rug' | 'durée' | "fin d'heure";
export interface ZRecord {
  at: string;
  day: string;
  pool: string;
  sigma: number;
  chosen: string;
  /** Gain net (%) de chaque bras. */
  arms: Record<string, number>;
  /** Sortie de chaque bras. */
  exits: Record<string, ZExit>;
  /** Chemin du prix (rejeu, PN30Z_PATHS=on) : [ms depuis l'entrée, prix / prix d'entrée]. */
  path?: Array<[number, number]>;
}

type ArmState = { tp: number; sl: number; decidedAt?: number; kind?: ZExit; net?: number };
type Track = { pool: string; entryPx: number; entryReal: number; endAt: number; sigma: number; chosen: string; arms: Map<string, ArmState>; last: number; path?: Array<[number, number]> };

/** Suit les 10 bras d'une entrée sur le prix réel du pool jusqu'à ce que tous soient vendus. */
export class ZArms {
  private readonly tracks = new Map<string, Track>();
  readonly done: ZRecord[] = [];
  constructor(
    private readonly px: (pool: string) => number | undefined,
    private readonly onDone: (r: ZRecord) => void,
    private readonly keepPath = false,
    /** Vieux comportement (positions vendues à l'heure pleine) : bras fermés « fin d'heure ». */
    private readonly hourEnd = false,
  ) {}

  /** 11/12 : suivis en cours, pour la séance suivante (positions gardées). */
  exportTracks(): unknown[] {
    return [...this.tracks.values()].map((t) => ({ ...t, arms: [...t.arms] }));
  }

  importTracks(list: unknown[]): void {
    for (const x of list as Array<Omit<Track, 'arms'> & { arms: Array<[string, ArmState]> }>) if (!this.tracks.has(x.pool)) this.tracks.set(x.pool, { ...x, arms: new Map(x.arms) });
  }

  has(pool: string): boolean {
    return this.tracks.has(pool);
  }

  start(pool: string, entryPx: number, entryReal: number, sigma: number, chosen: string): void {
    if (this.tracks.has(pool) || !(entryPx > 0)) return;
    const arms = new Map<string, ArmState>();
    for (const a of ARMS) arms.set(a, zTargets(sigma, a));
    // 11/12 : les positions passent à la séance suivante (V4_CARRY) : plus de fin forcée à l'heure pleine
    const endAt = this.hourEnd ? Math.min(entryReal + PN.maxHoldRealMs, (Math.floor(entryReal / 3_600_000) + 1) * 3_600_000) : entryReal + PN.maxHoldRealMs;
    this.tracks.set(pool, { pool, entryPx, entryReal, endAt, sigma, chosen, arms, last: 1, ...(this.keepPath ? { path: [[0, 1]] } : {}) });
  }

  observe(s: Swap): void {
    const t = s.chainTs;
    if (!(t > 0) || !this.tracks.size) return;
    for (const tr of this.tracks.values()) {
      if (tr.pool === s.pool) {
        const p = this.px(s.pool);
        if (p !== undefined && p > 0) {
          tr.last = p / tr.entryPx;
          if (tr.path && Math.abs(tr.last / (tr.path.at(-1)?.[1] ?? 1) - 1) > 0.005) tr.path.push([t - tr.entryReal, Math.round(tr.last * 1e5) / 1e5]);
        }
      }
      this.step(tr, t, tr.pool === s.pool);
    }
  }

  private step(tr: Track, t: number, fresh: boolean): void {
    const r = tr.last;
    const net = (x: number) => Math.round((x / PN.costPad - 1) * 1e4) / 100;
    let open = 0;
    for (const a of tr.arms.values()) {
      if (a.net !== undefined) continue;
      if (t >= tr.endAt) {
        // fin d'heure (fermeture de séance) ou durée max : vente immédiate au dernier prix connu
        a.kind ??= t - tr.entryReal >= PN.maxHoldRealMs ? 'durée' : "fin d'heure";
        a.net = net(r);
        continue;
      }
      if (a.decidedAt !== undefined) {
        if (fresh && t >= a.decidedAt + PNZ.fillDelayMs) {
          a.net = net(r);
          if (a.kind === 'stop' && a.net <= -80) a.kind = 'rug';
        } else open++;
        continue;
      }
      if (fresh && r >= a.tp * PN.costPad) [a.decidedAt, a.kind] = [t, 'objectif'];
      else if (fresh && r <= a.sl * PN.costPad) [a.decidedAt, a.kind] = [t, 'stop'];
      else if (t - tr.entryReal >= PN.maxHoldRealMs) [a.decidedAt, a.kind] = [t, 'durée'];
      open++;
    }
    if (open) return;
    this.tracks.delete(tr.pool);
    const rec: ZRecord = {
      at: new Date(tr.entryReal).toISOString(),
      day: new Date(tr.entryReal).toISOString().slice(0, 10),
      pool: tr.pool,
      sigma: Math.round(tr.sigma * 1e4) / 1e4,
      chosen: tr.chosen,
      arms: Object.fromEntries([...tr.arms].map(([k, a]) => [k, a.net ?? 0])),
      exits: Object.fromEntries([...tr.arms].map(([k, a]) => [k, a.kind ?? 'durée'])),
      ...(tr.path ? { path: tr.path } : {}),
    };
    this.done.push(rec);
    this.onDone(rec);
  }
}

export interface ZDecision {
  arm: string;
  changed: boolean;
  reason: string;
  n: number;
  days: number;
  table: Array<{ arm: string; n: number; mean: number }>;
}

/**
 * Règle de changement (pré-enregistrée, PARAMETRES section 38). Sur les entrées des `windowDays` derniers jours :
 * le meilleur bras (gain net moyen) remplace le bras actuel seulement si n ≥ 60 entrées, ≥ 3 jours, écart apparié
 * ≥ +1 pt par trade, t apparié ≥ 2, meilleur au moins 60 % des jours, et pas déjà un changement aujourd'hui. Pure.
 */
export function chooseArm(recs: readonly ZRecord[], current: string, today: string, lastChangeDay?: string): ZDecision {
  const days = [...new Set(recs.map((r) => r.day).filter((d) => d <= today))].sort().slice(-PNZ.windowDays);
  const win = recs.filter((r) => days.includes(r.day));
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const table = ARMS.map((arm) => {
    const xs = win.map((r) => r.arms[arm]).filter((x): x is number => x !== undefined);
    return { arm, n: xs.length, mean: Math.round(mean(xs) * 100) / 100 };
  }).sort((a, b) => b.mean - a.mean);
  const keep = (reason: string): ZDecision => ({ arm: current, changed: false, reason, n: win.length, days: days.length, table });
  if (win.length < PNZ.minTrades || days.length < PNZ.minDays) return keep(`pas assez de données (${win.length} entrées / ${PNZ.minTrades}, ${days.length} jours / ${PNZ.minDays})`);
  const best = table[0]!.arm;
  if (best === current) return keep('le réglage actuel reste le meilleur');
  if (lastChangeDay === today) return keep('déjà un changement aujourd’hui');
  const pairs = win.filter((r) => r.arms[best] !== undefined && r.arms[current] !== undefined);
  const d = pairs.map((r) => r.arms[best]! - r.arms[current]!);
  const md = mean(d);
  const sd = Math.sqrt(mean(d.map((x) => (x - md) ** 2)) * (d.length / Math.max(1, d.length - 1)));
  const t = sd > 0 ? md / (sd / Math.sqrt(d.length)) : 0;
  const byDay = days.map((day) => mean(pairs.filter((r) => r.day === day).map((r) => r.arms[best]! - r.arms[current]!)));
  const share = byDay.filter((x) => x > 0).length / Math.max(1, byDay.length);
  const fmt = (x: number) => x.toFixed(2).replace('.', ',');
  const stats = `${best} contre ${current} : écart ${fmt(md)} pt/trade, t ${fmt(t)}, meilleur ${Math.round(share * 100)} % des jours`;
  if (md >= PNZ.minGainPts && t >= PNZ.minT && share >= PNZ.minDayShare) return { arm: best, changed: true, reason: `changement : ${stats}`, n: win.length, days: days.length, table };
  return keep(`pas de preuve nette (${stats})`);
}

export interface ZState {
  arm: string;
  since: string;
  lastChangeDay?: string;
  history: Array<{ at: string; from: string; to: string; reason: string }>;
  last?: ZDecision & { at: string };
}

export function readRecords(file: string): ZRecord[] {
  if (!existsSync(file)) return [];
  const out: ZRecord[] = [];
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l) as ZRecord);
    } catch {
      /* ligne coupée : ignorée */
    }
  }
  return out;
}

/** Cerveau : relit les résultats, décide du réglage de la séance, l'écrit. Fichiers dans `dir`. */
export class ZBrain {
  readonly stateFile: string;
  readonly recordsFile: string;
  state: ZState;
  constructor(readonly dir: string, nowIso = new Date().toISOString()) {
    mkdirSync(dir, { recursive: true });
    this.stateFile = join(dir, 'pn30z-cerveau.json');
    this.recordsFile = join(dir, 'pn30z-bras.jsonl');
    let st: ZState = { arm: PNZ.startArm, since: nowIso, history: [] };
    try {
      if (existsSync(this.stateFile)) st = { ...st, ...(JSON.parse(readFileSync(this.stateFile, 'utf8')) as ZState) };
    } catch {
      /* état illisible : départ */
    }
    if (!ARMS.includes(st.arm)) st.arm = PNZ.startArm;
    const today = nowIso.slice(0, 10);
    const d = chooseArm(readRecords(this.recordsFile), st.arm, today, st.lastChangeDay);
    if (d.changed) {
      st.history.push({ at: nowIso, from: st.arm, to: d.arm, reason: d.reason });
      st = { ...st, arm: d.arm, since: nowIso, lastChangeDay: today };
    }
    st.last = { ...d, at: nowIso };
    this.state = st;
    writeFileSync(this.stateFile, JSON.stringify(st, null, 2));
  }

  record(r: ZRecord): void {
    appendFileSync(this.recordsFile, JSON.stringify(r) + '\n');
  }
}

/** PN30z : utiliser un PoolNeufWatch À PART. `arms.start` est appelé à la première vue de chaque position du compte. */
export function poolNeuf30Z(w: PoolNeufWatch, arm: string, arms: ZArms, id = 'PN30z'): StrategyDef {
  const base = poolNeuf30(w, id);
  const entered = new Set<string>();
  const ref = zTargets(PNZ.sigmaRef, arm);
  return {
    ...base,
    description: `entrée PN-30 ; objectif et stop calculés pour chaque token selon sa volatilité (réglage du cerveau : ${arm}, soit +${Math.round((ref.tp - 1) * 100)} % / −${Math.round((1 - ref.sl) * 100)} % net à volatilité médiane), 30 min réelles max ; mise ${PN.size} SOL`,
    observe: (s) => {
      w.observe(s);
      arms.observe(s);
    },
    trigger: (_m, pool) => {
      const ok = w.due(pool);
      if (ok) entered.add(pool);
      return ok;
    },
    exit: { ...base.exit, name: `objectif / stop selon la volatilité du token (réglage ${arm}) ou 30 min réelles` },
    params: { ...base.params, sigmaRef: PNZ.sigmaRef, armTp: Number(arm.split('x')[0]) || 0, armSl: Number(arm.split('x')[1]) || 0 },
    // 11/12 : objectif et stop écrits dans la position (meta) : ils passent à la séance suivante avec elle
    policy: () => (p: Readonly<Pos>, _now: number, px: number) => {
      const q = p as Pos;
      if (!q.meta || q.meta.tp === undefined) {
        const sigma = w.snapshot(p.pool)?.sigma ?? 0;
        const t = zTargets(sigma, arm);
        q.meta = { ...q.meta, tp: t.tp, sl: t.sl, sigma };
        if (entered.has(p.pool) && !arms.has(p.pool)) {
          entered.delete(p.pool);
          arms.start(p.pool, p.entryPx, w.realNow, sigma, arm);
        }
      }
      const at = entryReal(p, w);
      const { tp, sl } = q.meta as { tp: number; sl: number };
      if (px >= p.entryPx * tp * PN.costPad) return { fraction: 1, reason: `objectif +${Math.round((tp - 1) * 100)} % net` };
      if (px <= p.entryPx * sl * PN.costPad) return { fraction: 1, reason: `stop −${Math.round((1 - sl) * 100)} % net` };
      if (w.realNow - at >= PN.maxHoldRealMs) return { fraction: 1, reason: 'durée max (30 min réelles)' };
      return null;
    },
  };
}
