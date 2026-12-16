/**
 * Bilan horaire (ARGENT FICTIF, lecture seule des journaux) : calcule le calendrier adaptatif de chaque stratégie
 * et écrit le rapport quotidien + le classement hebdomadaire des créneaux.
 *
 *   npx tsx src/v4/horaires.ts                       → jours complets avant aujourd'hui (heure de Paris)
 *   HORAIRE_JUSQUA=2026-11-29 (exclu) HORAIRE_JOUR=2026-11-28 (jour du rapport)
 *   HORAIRE_ETAT=logs/v4/horaire-etat.json  HORAIRE_OUT=logs/v4/horaires-JOUR.md  V4_DIR=logs/v4
 *
 * Source : logs/v4/trades-AAAA-MM-JJ.jsonl (live). Heure d'un trade = heure de Paris de son ACHAT
 * (horodatage de la vente − durée du trade). Seuls les comptes de recherche des stratégies servent au calendrier ;
 * les témoins du hasard servent de thermomètre du marché ; « @horaire » et le portefeuille sont seulement affichés.
 */
import { appendFileSync, createReadStream, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { BASE, classify, HORAIRE, type HourStats, hourStats, type HTrade, LEVEL_NAME, parisHourOfSlot, parisParts, type ScheduleState, SLOT_TZ, type Slot, slotHour, slotLabel } from './schedule';

interface Raw {
  account: string;
  entryTc: number;
  exitTc: number;
  solIn: number;
  pnlSol: number;
  pnlPct: number;
  at: string;
  entryReserveSol?: number;
  dataGap?: boolean;
}

export interface Book {
  /** compte → trades (comptes de recherche, @horaire, PORTEFEUILLE). */
  accounts: Map<string, HTrade[]>;
  /** stratégie → heure → marges des témoins. */
  witness: Map<string, number[][]>;
  days: string[];
}

export async function load(dir: string, days: string[]): Promise<Book> {
  const accounts = new Map<string, HTrade[]>();
  const witness = new Map<string, number[][]>();
  for (const day of days) {
    const f = `${dir}/trades-${day}.jsonl`;
    if (!existsSync(f)) continue;
    for await (const line of createInterface({ input: createReadStream(f) })) {
      if (!line) continue;
      let r: Raw;
      try {
        r = JSON.parse(line) as Raw;
      } catch {
        continue;
      }
      const exitMs = Date.parse(r.at);
      if (!Number.isFinite(exitMs)) continue;
      const hour = slotHour(exitMs - Math.max(0, r.exitTc - r.entryTc)); // créneau = heure de New York de l'achat
      const w = /^(.*)-hasard-\d+$/.exec(r.account);
      if (w?.[1]) {
        const arr = witness.get(w[1]) ?? witness.set(w[1], Array.from({ length: 24 }, () => [])).get(w[1]);
        arr?.[hour]?.push(r.pnlPct);
        continue;
      }
      const t: HTrade = { day, hour, pnlSol: r.pnlSol, pnlPct: r.pnlPct, solIn: r.solIn, exitMs, reserveSol: r.entryReserveSol, dataGap: r.dataGap };
      (accounts.get(r.account) ?? accounts.set(r.account, []).get(r.account))?.push(t);
    }
  }
  return { accounts, witness, days };
}

const isStrategy = (a: string) => a !== 'PORTEFEUILLE' && !a.endsWith('@horaire');

export function statsOf(b: Book, account: string, days?: Set<string>): HourStats[] {
  const ts = (b.accounts.get(account) ?? []).filter((t) => !days || days.has(t.day));
  const wid = account.replace(/@horaire$/, '');
  return Array.from({ length: 24 }, (_, h) => hourStats(h, ts.filter((t) => t.hour === h), b.witness.get(wid)?.[h] ?? []));
}

export function computeState(b: Book): ScheduleState {
  const strategies: Record<string, Slot[]> = {};
  for (const [acct, ts] of b.accounts) {
    if (!isStrategy(acct)) continue;
    const rr = ts.length ? ts.filter((t) => t.pnlPct <= HORAIRE.rugPct).length / ts.length : 0;
    strategies[acct] = statsOf(b, acct).map((s) => classify(s, rr));
  }
  return { computedAt: new Date().toISOString(), tz: SLOT_TZ, days: b.days, strategies };
}

// ─────────────────────────── rapport ───────────────────────────
const f2 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}` : 'n/a');
const f3 = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(3)}` : 'n/a');
const pct = (x: number) => (Number.isFinite(x) ? `${Math.round(x * 100)} %` : 'n/a');
const pf = (x: number) => (x === Number.POSITIVE_INFINITY ? '∞' : Number.isFinite(x) ? x.toFixed(2) : 'n/a');
const hh = (h: number) => slotLabel(h); // « 18h NY (00h Paris) »
const hhShort = (h: number) => `${String(h).padStart(2, '0')}h (${String(parisHourOfSlot(h)).padStart(2, '0')}h)`;
const LV = { 1: '🟢 N1', 2: '🟡 N2', 3: '🔴 N3' } as const;

function hourTable(rows: HourStats[], slots?: Slot[]): string[] {
  const L = [
    '| Heure | Départ | Niveau | PnL net (SOL) | Rendement / misé | Trades | Gagnants | PF | Gain / perte moy. | Rugs | Pire drawdown (SOL) | Réserve méd. (SOL) | Achats dans un trou | Écart aux témoins |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const s of rows) {
    if (!s.n) continue;
    const sl = slots?.[s.hour];
    L.push(
      `| ${hh(s.hour)} | ${BASE[s.hour]} | ${sl ? LV[sl.level] : '—'} | ${f3(s.pnlSol)} | ${f2(s.returnPct)} % | ${s.n} | ${pct(s.winRate)} | ${pf(s.pf)} | ${f2(s.avgWinPct)} / ${f2(s.avgLossPct)} % | ${s.rugs} | ${f3(s.worstDdSol)} | ${Number.isFinite(s.medianReserveSol) ? s.medianReserveSol.toFixed(0) : 'n/a'} | ${pct(s.gapShare)} | ${f2(s.edgePt)} pt |`,
    );
  }
  return L;
}

function bestWorst(rows: HourStats[], k = 3): string {
  const r = rows.filter((s) => s.n > 0).sort((a, b) => b.pnlSol - a.pnlSol);
  const fmt = (xs: HourStats[]) => xs.map((s) => `${hh(s.hour)} (${f3(s.pnlSol)} SOL, ${s.n} trades, ${s.rugs} rugs)`).join(', ') || '—';
  return `meilleures : ${fmt(r.slice(0, k))} · pires : ${fmt(r.slice(-k).reverse())}`;
}

export function writeHoraireReport(b: Book, state: ScheduleState, day: string, out: string): string {
  const L: string[] = [];
  const strategies = Object.keys(state.strategies);
  L.push(`# Horaires adaptatifs — bilan du ${day} (argent fictif)`, '');
  L.push(`Calendrier calculé le ${state.computedAt} sur ${state.days.length} journée(s) : ${state.days.join(', ') || 'aucune'}. Créneaux en **heure de New York** (été/hiver automatique), heure de l'ACHAT ; l'heure de Paris correspondante est entre parenthèses.`, '');
  L.push(`Règles : réduire ou suspendre ≥ ${HORAIRE.minDaysDown} jours et ≥ ${HORAIRE.minTrades} trades ; promouvoir ≥ ${HORAIRE.minDaysUp} jours ; un jour compte s'il a ≥ ${HORAIRE.minTradesDay} trades dans le créneau. N1 = normal ; N2 = filtres renforcés + ${Math.round(HORAIRE.level2OpenFactor * 100)} % des positions ; N3 = aucune entrée. Mises inchangées. Rug = trade ≤ ${HORAIRE.rugPct} %.`, '');

  L.push('## 1. Calendrier appliqué demain (par stratégie)', '');
  L.push(`| Stratégie — heure NY (Paris) | ${Array.from({ length: 24 }, (_, h) => hhShort(h)).join(' | ')} |`, `|---|${'---|'.repeat(24)}`);
  L.push(`| *départ* | ${BASE.map((t) => (t === 'priorité maximale' ? 'max' : t === 'priorité élevée' ? 'élevée' : t === 'tests contrôlés' ? 'test' : 'réduite')).join(' | ')} |`);
  for (const id of strategies) L.push(`| **${id}** | ${(state.strategies[id] ?? []).map((s) => `${LV[s.level]}${s.verdict === 'insuffisant' ? '·' : ''}`).join(' | ')} |`);
  L.push('', '« · » = échantillon insuffisant : niveau de départ conservé (créneau expérimental).', '');
  for (const id of strategies) {
    const changed = (state.strategies[id] ?? []).filter((s) => s.level !== s.baseLevel || s.verdict === 'dangereux');
    L.push(`- **${id}** : ${changed.length ? changed.map((s) => `${hh(s.hour)} ${LEVEL_NAME[s.baseLevel]} → ${LEVEL_NAME[s.level]} (${s.reasons.join(' ; ')})`).join(' · ') : 'aucun changement par rapport au départ'}`);
  }

  const today = new Set([day]);
  L.push('', `## 2. Journée du ${day}`, '');
  for (const id of [...strategies, ...[...b.accounts.keys()].filter((a) => !isStrategy(a)).sort()]) {
    const rows = statsOf(b, id, today);
    if (!rows.some((s) => s.n)) continue;
    const tot = rows.reduce((a, s) => a + s.pnlSol, 0);
    L.push(`### ${id} — ${f3(tot)} SOL`, '', bestWorst(rows), '', ...hourTable(rows, state.strategies[id]), '');
  }

  L.push('## 3. Toutes les journées (base du calendrier)', '');
  for (const id of strategies) L.push(`### ${id}`, '', bestWorst(statsOf(b, id)), '', ...hourTable(statsOf(b, id), state.strategies[id]), '');

  const week = new Set(b.days.slice(-7));
  L.push(`## 4. Classement hebdomadaire des créneaux (${[...week].join(', ')})`, '', 'Classés par borne basse de l\'IC90 de la marge par trade (prudence), puis PnL net. Un taux de réussite élevé ne suffit pas.', '');
  for (const id of strategies) {
    const r = statsOf(b, id, week).filter((s) => s.n > 0).sort((a, b2) => b2.lo - a.lo || b2.pnlSol - a.pnlSol);
    L.push(`### ${id}`, '', '| Rang | Heure | PnL net (SOL) | Marge moy. (IC90) | PF | Trades | Jours +/− | Rugs |', '|---|---|---|---|---|---|---|---|');
    r.forEach((s, i) => L.push(`| ${i + 1} | ${hh(s.hour)} | ${f3(s.pnlSol)} | ${f2(s.meanPct)} % [${f2(s.lo)} ; ${f2(s.hi)}] | ${pf(s.pf)} | ${s.n} | ${s.posDays}/${s.negDays} | ${s.rugs} |`));
    L.push('');
  }

  const twins = [...b.accounts.keys()].filter((a) => a.endsWith('@horaire'));
  if (twins.length) {
    L.push('## 5. Avant / après : stratégie brute contre son jumeau qui suit le calendrier', '', '| Jour | Stratégie | Brute (SOL, trades, rugs) | @horaire (SOL, trades, rugs) |', '|---|---|---|---|');
    for (const t of twins) {
      const id = t.replace(/@horaire$/, '');
      for (const d of b.days) {
        const s = (a: string) => (b.accounts.get(a) ?? []).filter((x) => x.day === d);
        const fm = (xs: HTrade[]) => `${f3(xs.reduce((a, x) => a + x.pnlSol, 0))} · ${xs.length} · ${xs.filter((x) => x.pnlPct <= HORAIRE.rugPct).length}`;
        if (s(t).length || s(id).length) L.push(`| ${d} | ${id} | ${fm(s(id))} | ${fm(s(t))} |`);
      }
    }
    L.push('');
  }
  L.push('Ces chiffres sont des observations : quelques journées ne prouvent pas une rentabilité durable. Aucun passage en argent réel.', '');
  const text = L.join('\n');
  writeFileSync(out, text);
  return text;
}

async function main(): Promise<void> {
  const dir = process.env.V4_DIR ?? 'logs/v4';
  const todayParis = parisParts(Date.now()).day;
  const until = process.env.HORAIRE_JUSQUA ?? todayParis; // exclu
  const days = readdirSync(dir)
    .map((f) => /^trades-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)?.[1])
    .filter((d): d is string => !!d && d < until)
    .sort();
  const b = await load(dir, days);
  const state = computeState(b);
  const etat = process.env.HORAIRE_ETAT ?? `${dir}/horaire-etat.json`;
  writeFileSync(etat, JSON.stringify(state, null, 1));
  appendFileSync(`${dir}/horaire-historique.jsonl`, JSON.stringify({ ...state, file: etat }) + '\n');
  const day = process.env.HORAIRE_JOUR ?? days.at(-1) ?? todayParis;
  const out = process.env.HORAIRE_OUT ?? `${dir}/horaires-${day}.md`;
  writeHoraireReport(b, state, day, out);
  console.log(`calendrier : ${etat} (${days.length} journées) · rapport : ${out}`);
}

if (process.argv[1]?.endsWith('horaires.ts')) void main();
