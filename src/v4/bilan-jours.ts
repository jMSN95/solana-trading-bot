/**
 * Bilan par jour de New York (ARGENT FICTIF, lecture seule des journaux) : résultats de chaque journée américaine et
 * comparaison lundi–vendredi / samedi / dimanche, avant / après l'activation du 02/12/2026.
 *
 *   npx tsx src/v4/bilan-jours.ts       V4_DIR=logs/v4  JOURS_OUT=logs/v4/jours-us-JOUR.md
 *
 * Jour d'un trade = jour de New York de son ACHAT (horodatage de la vente − durée du trade).
 * Comptes : recherche (jamais filtrés : mesure du marché par jour), témoins (moyenne, thermomètre), jumeaux
 * « @horaire » et PORTEFEUILLE (ceux qui appliquent les règles). Profit net = après frais, slippage, délai et tx ratées
 * simulés (pnlSol du simulateur). Rien n'est supprimé : les fichiers produits sont recalculés de zéro à chaque bilan.
 */
import { createReadStream, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { ACTIVATION_DAY, type DayInfo, dayInfoAt, groupOfWeekday, MODE_NAME, NY_TZ, WEEKDAY_FR } from './jours-us';
import { parisToEpoch } from './schedule';

export const BILAN = {
  /** Jours minimum dans un groupe avant de lire une différence (≈ 4 semaines pour samedi et dimanche). */
  minDays: 4,
  z: 1.645,
  rugPct: -50,
};

export interface JTrade {
  account: string;
  day: string;
  weekday: number;
  entryMs: number;
  exitMs: number;
  pnlSol: number;
  pnlPct: number;
  solIn: number;
  dataGap: boolean;
}

export interface DayRecord {
  day: string;
  weekday: number;
  group: ReturnType<typeof groupOfWeekday>;
  mode: string;
  active: boolean;
  sessions: number;
  gaps: number;
  /** Positions évitées (pools distincts refusés) par compte : filtres de la stratégie, règles horaires/jour, portefeuille. */
  avoided: Record<string, number>;
}

export interface Book {
  trades: JTrade[];
  days: Map<string, DayRecord>;
}

const WITNESS = /^(.*)-hasard-\d+$/;
const accountOf = (a: string) => {
  const w = WITNESS.exec(a);
  return w?.[1] ? `${w[1]} · témoins` : a;
};

async function lines(f: string): Promise<unknown[]> {
  const out: unknown[] = [];
  if (!existsSync(f)) return out;
  for await (const l of createInterface({ input: createReadStream(f) })) {
    if (!l) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      /* ligne tronquée */
    }
  }
  return out;
}

function record(days: Map<string, DayRecord>, info: DayInfo): DayRecord {
  let r = days.get(info.day);
  if (!r) {
    r = { day: info.day, weekday: info.weekday, group: groupOfWeekday(info.weekday), mode: info.active ? info.mode : 'normal', active: info.active, sessions: 0, gaps: 0, avoided: {} };
    days.set(info.day, r);
  }
  return r;
}

/** Jour de New York d'une séance : champ `jourUS` s'il existe, sinon déduit de son libellé (« AAAA-MM-JJ session 4h00 »). */
function sessionInfo(x: { day: string; label: string; jourUS?: DayInfo }): DayInfo | undefined {
  if (x.jourUS?.day) return x.jourUS;
  const m = /(\d{1,2})h(\d{2})/.exec(x.label ?? '');
  return m && x.day ? dayInfoAt(parisToEpoch(x.day, Number(m[1]), Number(m[2]))) : undefined;
}

export async function load(dir: string): Promise<Book> {
  const files = existsSync(dir) ? readdirSync(dir) : [];
  const trades: JTrade[] = [];
  const days = new Map<string, DayRecord>();
  for (const f of files.filter((x) => /^trades-\d{4}-\d{2}-\d{2}\.jsonl$/.test(x)).sort())
    for (const r of (await lines(`${dir}/${f}`)) as Array<{ account: string; entryTc: number; exitTc: number; solIn: number; pnlSol: number; pnlPct: number; at: string; dataGap?: boolean }>) {
      const exitMs = Date.parse(r.at);
      if (!Number.isFinite(exitMs) || typeof r.account !== 'string') continue;
      const entryMs = exitMs - Math.max(0, r.exitTc - r.entryTc);
      const info = dayInfoAt(entryMs);
      record(days, info);
      trades.push({ account: accountOf(r.account), day: info.day, weekday: info.weekday, entryMs, exitMs, pnlSol: r.pnlSol, pnlPct: r.pnlPct, solIn: r.solIn, dataGap: r.dataGap === true });
    }
  type S = { day: string; label: string; id: string; gaps?: number; vetos?: Record<string, number>; jourUS?: DayInfo };
  const seen = new Set<string>();
  for (const f of files.filter((x) => /^(sessions|horaire-sessions)-\d{4}-\d{2}-\d{2}\.jsonl$/.test(x)).sort())
    for (const x of (await lines(`${dir}/${f}`)) as S[]) {
      const info = sessionInfo(x);
      if (!info) continue;
      const r = record(days, info);
      const key = `${x.day}|${x.label}`;
      if (!seen.has(key)) {
        seen.add(key);
        r.sessions++;
        r.gaps += x.gaps ?? 0;
      }
      const n = Object.values(x.vetos ?? {}).reduce((a, v) => a + v, 0);
      r.avoided[x.id] = (r.avoided[x.id] ?? 0) + n;
    }
  return { trades: trades.sort((a, b) => a.exitMs - b.exitMs), days };
}

// ─────────────────────────── statistiques ───────────────────────────
export interface Stats {
  n: number;
  wins: number;
  losses: number;
  pnlSol: number;
  stakedSol: number;
  pf: number;
  maxDdSol: number;
  rugs: number;
  meanPct: number;
  sdPct: number;
  lo: number;
  hi: number;
  gapShare: number;
}

export function stats(ts: JTrade[]): Stats {
  let c = 0;
  let pk = 0;
  let dd = 0;
  for (const t of [...ts].sort((a, b) => a.exitMs - b.exitMs)) {
    c += t.pnlSol;
    pk = Math.max(pk, c);
    dd = Math.min(dd, c - pk);
  }
  const w = ts.filter((t) => t.pnlSol > 0);
  const gw = w.reduce((a, t) => a + t.pnlSol, 0);
  const gl = -ts.filter((t) => t.pnlSol <= 0).reduce((a, t) => a + t.pnlSol, 0);
  const x = ts.map((t) => t.pnlPct);
  const m = x.length ? x.reduce((a, v) => a + v, 0) / x.length : Number.NaN;
  const sd = x.length > 1 ? Math.sqrt(x.reduce((a, v) => a + (v - m) ** 2, 0) / (x.length - 1)) : Number.NaN;
  const half = (BILAN.z * sd) / Math.sqrt(x.length);
  return {
    n: ts.length,
    wins: w.length,
    losses: ts.length - w.length,
    pnlSol: c,
    stakedSol: ts.reduce((a, t) => a + t.solIn, 0),
    pf: gl > 0 ? gw / gl : gw > 0 ? Number.POSITIVE_INFINITY : Number.NaN,
    maxDdSol: dd,
    rugs: ts.filter((t) => t.pnlPct <= BILAN.rugPct).length,
    meanPct: m,
    sdPct: sd,
    lo: m - half,
    hi: m + half,
    gapShare: ts.length ? ts.filter((t) => t.dataGap).length / ts.length : Number.NaN,
  };
}

/** Écart des marges moyennes par trade (b − a) en écarts-types (Welch) ; NaN si trop peu de données. */
export function welchZ(a: Stats, b: Stats): number {
  if (a.n < 2 || b.n < 2) return Number.NaN;
  return (b.meanPct - a.meanPct) / Math.sqrt(a.sdPct ** 2 / a.n + b.sdPct ** 2 / b.n);
}

// ─────────────────────────── rapport ───────────────────────────
const f2 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}` : 'n/a');
const f3 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(3)}` : 'n/a');
const pf = (x: number) => (x === Number.POSITIVE_INFINITY ? '∞' : Number.isFinite(x) ? x.toFixed(2) : 'n/a');
const pct = (x: number) => (Number.isFinite(x) ? `${Math.round(x * 100)} %` : 'n/a');
const GROUPS = ['lundi–vendredi', 'samedi', 'dimanche'] as const;

const kind = (a: string) => (a === 'PORTEFEUILLE' ? 3 : a.endsWith('@horaire') ? 2 : a.endsWith('· témoins') ? 1 : 0);
const sortAccounts = (xs: string[]) => [...xs].sort((a, b) => kind(a) - kind(b) || a.localeCompare(b));

export function writeBilan(b: Book, out: string): string {
  const L: string[] = [];
  const days = [...b.days.values()].sort((a, c) => a.day.localeCompare(c.day));
  const accounts = sortAccounts([...new Set(b.trades.map((t) => t.account))]);
  const last = days.at(-1)?.day ?? '—';
  L.push(`# Bilan par jour de New York — au ${last} (argent fictif)`, '');
  L.push(`Fuseau : **${NY_TZ}** (heure d'été/hiver automatique). Jour d'un trade = jour de New York de son achat. Règles par jour actives depuis le **${ACTIVATION_DAY} 00h00 (New York)** : lun–ven ${MODE_NAME.normal}, samedi ${MODE_NAME.surveillance}, dimanche ${MODE_NAME.prudent}.`, '');
  L.push('Les comptes de recherche et leurs témoins ne suivent jamais les règles (même mesure tous les jours) ; `@horaire` et PORTEFEUILLE les appliquent. Profit net = après frais, slippage, délai et transactions ratées simulés. Rug = trade ≤ −50 %. Positions évitées = pools distincts refusés par les filtres et règles de ce compte.', '');
  L.push(`Couverture : jusqu'au 30/11, le bot tournait de 00h00 à 16h00 (Paris) — une journée de New York regroupait alors Paris J 06h–16h et J+1 00h–06h (05h–06h décalées quelques semaines par an). Avec scripts/bot-24-7.sh, il tourne 24h/24 : la journée de New York est couverte en entier.`, '');

  // 1. comparatif
  L.push('## 1. Comparatif lundi–vendredi / samedi / dimanche', '');
  L.push(`Marge = PnL net ÷ SOL engagés, par trade (IC90). « z vs lun–ven » = écart des marges moyennes en écarts-types (Welch) ; |z| ≥ ${BILAN.z} = différence au seuil de 90 %. Aucune lecture en dessous de ${BILAN.minDays} journées dans le groupe.`, '');
  L.push('| Compte | Groupe | Jours | Trades (G / P) | PnL net (SOL) | PnL moyen / jour | Marge moy. (IC90) | PF | Pire drawdown d\'un jour | Rugs / 100 trades | Évitées / jour | z vs lun–ven | Lecture |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const acc of accounts) {
    const ts = b.trades.filter((t) => t.account === acc);
    const ref = stats(ts.filter((t) => groupOfWeekday(t.weekday) === 'lundi–vendredi'));
    for (const g of GROUPS) {
      const gd = days.filter((d) => d.group === g);
      const xs = ts.filter((t) => groupOfWeekday(t.weekday) === g);
      const nd = new Set(xs.map((t) => t.day)).size;
      if (!xs.length) continue;
      const s = stats(xs);
      const worst = Math.min(0, ...[...new Set(xs.map((t) => t.day))].map((d) => stats(xs.filter((t) => t.day === d)).maxDdSol));
      const av = gd.reduce((a, d) => a + (d.avoided[acc] ?? 0), 0) / Math.max(1, gd.length);
      const z = g === 'lundi–vendredi' ? Number.NaN : welchZ(ref, s);
      const read = nd < BILAN.minDays ? `insuffisant (${nd} j < ${BILAN.minDays})` : g === 'lundi–vendredi' ? 'référence' : Math.abs(z) >= BILAN.z ? (z > 0 ? 'meilleur que lun–ven (90 %)' : 'moins bon que lun–ven (90 %)') : 'pas de différence démontrée';
      L.push(`| ${acc} | ${g} | ${nd} | ${s.n} (${s.wins} / ${s.losses}) | ${f3(s.pnlSol)} | ${f3(s.pnlSol / Math.max(1, nd))} | ${f2(s.meanPct)} % [${f2(s.lo)} ; ${f2(s.hi)}] | ${pf(s.pf)} | ${f3(worst)} | ${s.n ? ((100 * s.rugs) / s.n).toFixed(1) : 'n/a'} | ${acc.endsWith('· témoins') ? '—' : av.toFixed(0)} | ${f2(z)} | ${read} |`);
    }
  }
  L.push('');

  // 2. avant / après
  L.push(`## 2. Avant / après l'activation (${ACTIVATION_DAY})`, '');
  L.push('Pour isoler l\'effet des règles du marché du jour : écart entre le compte qui applique les règles (`@horaire`) et sa stratégie brute (recherche), avant et après, par groupe de jours.', '');
  L.push('| Stratégie | Groupe | Période | Jours | Brute : PnL / jour (trades) | @horaire : PnL / jour (trades) | Écart / jour | Rugs brute → @horaire |', '|---|---|---|---|---|---|---|---|');
  for (const tw of accounts.filter((a) => a.endsWith('@horaire'))) {
    const raw = tw.replace(/@horaire$/, '');
    for (const g of GROUPS)
      for (const [per, test] of [['avant', (d: string) => d < ACTIVATION_DAY], ['après', (d: string) => d >= ACTIVATION_DAY]] as const) {
        const pick = (a: string) => b.trades.filter((t) => t.account === a && groupOfWeekday(t.weekday) === g && test(t.day));
        const r = pick(raw);
        const t = pick(tw);
        const nd = new Set([...r, ...t].map((x) => x.day)).size;
        if (!nd) continue;
        const sr = stats(r);
        const st = stats(t);
        L.push(`| ${raw} | ${g} | ${per} | ${nd} | ${f3(sr.pnlSol / nd)} (${sr.n}) | ${f3(st.pnlSol / nd)} (${st.n}) | ${f3((st.pnlSol - sr.pnlSol) / nd)} | ${sr.rugs} → ${st.rugs} |`);
      }
  }
  L.push('');

  // 3. journée par journée
  L.push('## 3. Journée par journée (New York)', '');
  for (const d of [...days].reverse()) {
    const ts = b.trades.filter((t) => t.day === d.day);
    const q = stats(ts);
    L.push(`### ${WEEKDAY_FR[d.weekday]} ${d.day} — ${d.active ? MODE_NAME[d.mode as keyof typeof MODE_NAME] : 'normal (avant activation)'}`, '');
    L.push(`Qualité des données : ${d.sessions} séance(s), ${d.gaps} trou(s) du flux > 5 s, ${pct(q.gapShare)} des trades achetés dans un trou.`, '');
    L.push('| Compte | Trades | Gagnants / perdants | PnL net (SOL) | PF | Drawdown max (SOL) | Rugs | Rendement moyen / trade | Positions évitées |', '|---|---|---|---|---|---|---|---|---|');
    for (const acc of accounts) {
      const xs = ts.filter((t) => t.account === acc);
      if (!xs.length && !(d.avoided[acc] ?? 0)) continue;
      const s = stats(xs);
      L.push(`| ${acc} | ${s.n} | ${s.wins} / ${s.losses} | ${f3(s.pnlSol)} | ${pf(s.pf)} | ${f3(s.maxDdSol)} | ${s.rugs} | ${f2(s.meanPct)} % | ${acc.endsWith('· témoins') ? '—' : (d.avoided[acc] ?? 0)} |`);
    }
    L.push('');
  }
  const after = days.filter((d) => d.day >= ACTIVATION_DAY);
  const sat = after.filter((d) => d.group === 'samedi').length;
  const sun = after.filter((d) => d.group === 'dimanche').length;
  L.push(`Depuis l'activation : ${after.length} journée(s), dont ${sat} samedi(s) et ${sun} dimanche(s). Aucune modification permanente avant ≥ ${BILAN.minDays} samedis et ≥ ${BILAN.minDays} dimanches (4 à 5 semaines) et une différence démontrée ci-dessus. Une seule journée ne permet aucune conclusion. Aucun passage en argent réel.`, '');
  const text = L.join('\n');
  writeFileSync(out, text);
  return text;
}

async function main(): Promise<void> {
  const dir = process.env.V4_DIR ?? 'logs/v4';
  const b = await load(dir);
  const last = [...b.days.keys()].sort().at(-1) ?? 'vide';
  const out = process.env.JOURS_OUT ?? `${dir}/jours-us-${last}.md`;
  writeBilan(b, out);
  writeFileSync(`${dir}/jours-us-journees.json`, JSON.stringify([...b.days.values()].sort((a, c) => a.day.localeCompare(c.day)), null, 1));
  console.log(`bilan par jour de New York : ${out} (${b.days.size} journées, ${b.trades.length} trades)`);
}

if (process.argv[1]?.endsWith('bilan-jours.ts')) void main();
