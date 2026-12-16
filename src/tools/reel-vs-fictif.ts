/**
 * Réel contre fictif (02/12) : pour chaque aller-retour RÉEL du jour, le trade fictif du compte suivi sur le même pool,
 * et l'écart de rendement. C'est LA mesure qui décide : la simulation de C+vendeurs laisse ≈ 2 points de marge par trade
 * (docs/COUTS.md) ; si l'écart moyen réel − fictif approche −2 points, la stratégie ne gagne plus en vrai.
 *
 * Entrées : LIVE_DIR/journal-JOUR.jsonl (achats / ventes confirmés, quantités lues sur chaîne, frais et pourboire
 * inclus) et V4_DIR/trades-JOUR.jsonl (trades fictifs, champ `account`). Appariement : même pool, sortie fictive la
 * plus proche de la vente réelle (2 min au plus) ; un trade fictif ne sert qu'une fois.
 * Les rendements se comparent en % (les mises diffèrent : 0,05 SOL en réel, 0,1 à 0,25 SOL en fictif ; une petite mise
 * glisse un peu moins, mais paie plus de frais fixes en %).
 * Usage : npx tsx src/tools/reel-vs-fictif.ts [AAAA-MM-JJ]   → LIVE_DIR/reel-vs-fictif-JOUR.md (LIVE_ACCOUNT : compte suivi)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RealTrip {
  pool: string;
  buyAt: number;
  sellAt: number;
  solIn: number;
  pnlSol: number;
  pnlPct: number;
  buyMs?: number;
  tipLamports?: number;
  reason?: string;
}

export interface FictTrade {
  pool: string;
  at: number;
  pnlPct: number;
  reason?: string;
}

export interface Pair {
  real: RealTrip;
  fict?: FictTrade;
  gapPt?: number;
}

/** Allers-retours réels complets lus dans le journal (achat confirmé → vente totale), dans l'ordre. Pure (testée). */
export function realTrips(rows: ReadonlyArray<Record<string, unknown>>): RealTrip[] {
  const open = new Map<string, { at: number; solIn: number; ms?: number; tip?: number }>();
  const lastConfirm = new Map<string, { ms?: number; tip?: number }>();
  const out: RealTrip[] = [];
  // 09/12 : `solIn` de l'achat contient le loyer du compte du token (~0,0015 SOL), rendu par la fermeture qui suit la
  // vente totale (`comptes-fermes`, n = 1). Sans ce retour, chaque trade paraissait perdre ~3 pts de trop à 0,05 SOL.
  let awaitingRent: RealTrip | undefined;
  for (const r of rows) {
    const pool = String(r.pool ?? '');
    const at = Date.parse(String(r.at));
    if (r.event === 'comptes-fermes') {
      const rent = Number(r.loyerRecupereSol);
      if (awaitingRent && Number(r.n) === 1 && rent > 0) {
        const t = awaitingRent;
        t.pnlSol += rent;
        t.solIn -= rent;
        t.pnlPct = (100 * t.pnlSol) / t.solIn;
      }
      awaitingRent = undefined;
      continue;
    }
    if (r.event === 'confirmee-achat') lastConfirm.set(pool, { ms: Number(r.ms), tip: Number(r.pourboireLamports) });
    else if (r.event === 'achat') {
      const c = lastConfirm.get(pool);
      open.set(pool, { at, solIn: Number(r.solIn), ms: c?.ms, tip: c?.tip });
    } else if (r.event === 'vente-totale') {
      const o = open.get(pool);
      if (!o || !(o.solIn > 0)) continue;
      const pnlSol = Number(r.pnlSol);
      const trip: RealTrip = { pool, buyAt: o.at, sellAt: at, solIn: o.solIn, pnlSol, pnlPct: (100 * pnlSol) / o.solIn, buyMs: o.ms, tipLamports: o.tip, reason: r.reason === undefined ? undefined : String(r.reason) };
      out.push(trip);
      awaitingRent = trip;
      open.delete(pool);
    }
  }
  return out;
}

/** Apparie chaque aller-retour réel au trade fictif du même pool dont la sortie est la plus proche (≤ maxMs). Pure (testée). */
export function matchTrades(real: readonly RealTrip[], fict: readonly FictTrade[], maxMs = 120_000): Pair[] {
  const used = new Set<number>();
  return real.map((r) => {
    let best = -1;
    let bestD = Number.POSITIVE_INFINITY;
    fict.forEach((f, i) => {
      if (used.has(i) || f.pool !== r.pool) return;
      const d = Math.abs(f.at - r.sellAt);
      if (d <= maxMs && d < bestD) {
        best = i;
        bestD = d;
      }
    });
    if (best < 0) return { real: r };
    used.add(best);
    const f = fict[best]!;
    return { real: r, fict: f, gapPt: r.pnlPct - f.pnlPct };
  });
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length ? (s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2) : Number.NaN;
};
const f2 = (x: number | undefined): string => (x === undefined || !Number.isFinite(x) ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}`);
const hm = (t: number): string => new Date(t).toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Rapport Markdown. Pure (testée). */
export function report(day: string, account: string, pairs: readonly Pair[], rows: ReadonlyArray<Record<string, unknown>>, marginPt = 2): string {
  const L: string[] = [`# Réel contre fictif — ${day} (compte suivi : ${account})`, ''];
  const count = (e: string) => rows.filter((r) => r.event === e).length;
  const refused = new Map<string, number>();
  for (const r of rows) if (r.event === 'achat-refuse') refused.set(String(r.raison).replace(/\(.*\)/, '').trim(), (refused.get(String(r.raison).replace(/\(.*\)/, '').trim()) ?? 0) + 1);
  L.push(`Achats réels : ${count('achat')} — refusés : ${count('achat-refuse')} — échecs d'achat : ${count('echec-achat')} — ventes impossibles : ${count('vente-impossible')} — comptes de token fermés : ${rows.filter((r) => r.event === 'comptes-fermes').reduce((a, r) => a + Number(r.n ?? 0), 0)}`);
  if (refused.size) L.push('', 'Refus : ' + [...refused].map(([k, v]) => `${k} ×${v}`).join(' ; '));
  const sims = rows.filter((r) => String(r.event).startsWith('simulation-'));
  if (sims.length) L.push('', `Ombre : ${sims.filter((r) => r.event === 'simulation-achat' && r.ok === true).length}/${sims.filter((r) => r.event === 'simulation-achat').length} achats et ${sims.filter((r) => r.event === 'simulation-vente' && r.ok === true).length}/${sims.filter((r) => r.event === 'simulation-vente').length} ventes simulés OK`);
  const m = pairs.filter((p) => p.gapPt !== undefined);
  L.push('', `Allers-retours réels : ${pairs.length}, appariés au fictif : ${m.length}`);
  if (!pairs.length) return L.concat('', 'Aucun aller-retour réel ce jour : rien à comparer.', '').join('\n');
  const gaps = m.map((p) => p.gapPt!);
  const meanGap = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : Number.NaN;
  const realPnl = pairs.reduce((a, p) => a + p.real.pnlSol, 0);
  L.push(
    '',
    '| | Valeur |',
    '|---|---|',
    `| PnL réel total (frais, pourboires, slippage inclus) | ${f2(realPnl)} SOL |`,
    `| Rendement réel moyen | ${f2(pairs.reduce((a, p) => a + p.real.pnlPct, 0) / pairs.length)} % / trade |`,
    `| Rendement fictif moyen (mêmes trades) | ${f2(m.length ? m.reduce((a, p) => a + p.fict!.pnlPct, 0) / m.length : Number.NaN)} % / trade |`,
    `| **Écart réel − fictif** | **moyenne ${f2(meanGap)} pt, médiane ${f2(median(gaps))} pt** (n = ${gaps.length}) |`,
    `| Délai d'achat (envoi → confirmation), médiane | ${Number.isFinite(median(pairs.map((p) => p.real.buyMs ?? Number.NaN).filter(Number.isFinite))) ? Math.round(median(pairs.map((p) => p.real.buyMs ?? Number.NaN).filter(Number.isFinite))) : '—'} ms |`,
    '',
  );
  if (gaps.length < 30) L.push(`> Moins de 30 trades appariés : écart indicatif seulement.`, '');
  L.push(
    Number.isFinite(meanGap)
      ? meanGap <= -marginPt
        ? `> ⛔ L'écart moyen (${f2(meanGap)} pt) mange toute la marge simulée (≈ ${marginPt} pt) : en réel, la stratégie ne gagne pas.`
        : meanGap <= -marginPt / 2
          ? `> ⚠️ L'écart moyen (${f2(meanGap)} pt) mange plus de la moitié de la marge simulée (≈ ${marginPt} pt).`
          : `> L'écart moyen (${f2(meanGap)} pt) laisse de la marge (simulée ≈ ${marginPt} pt).`
      : '> Aucun trade apparié.',
    '',
    '| Achat | Vente | Pool | Réel | Fictif | Écart | Sortie réelle | Achat (ms) | Pourboire |',
    '|---|---|---|---|---|---|---|---|---|',
  );
  for (const p of pairs)
    L.push(`| ${hm(p.real.buyAt)} | ${hm(p.real.sellAt)} | ${p.real.pool.slice(0, 6)}… | ${f2(p.real.pnlPct)} % | ${p.fict ? `${f2(p.fict.pnlPct)} %` : 'non trouvé'} | ${f2(p.gapPt)} pt | ${p.real.reason ?? ''} | ${p.real.buyMs ?? '—'} | ${p.real.tipLamports ?? '—'} |`);
  return L.concat('').join('\n');
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

if (process.argv[1]?.endsWith('reel-vs-fictif.ts')) {
  const day = process.argv[2] ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
  const liveDir = process.env.LIVE_DIR ?? 'logs/live';
  const v4Dir = process.env.V4_DIR ?? 'logs/v4';
  const account = process.env.LIVE_ACCOUNT || 'PORTEFEUILLE'; // vide = non réglé dans le .env
  const rows = readJsonl(join(liveDir, `journal-${day}.jsonl`));
  const fict = readJsonl(join(v4Dir, `trades-${day}.jsonl`))
    .filter((r) => r.account === account)
    .map((r) => ({ pool: String(r.pool), at: Date.parse(String(r.at)), pnlPct: Number(r.pnlPct), reason: Array.isArray(r.reasons) ? String(r.reasons[0]) : undefined }));
  const out = join(liveDir, `reel-vs-fictif-${day}.md`);
  writeFileSync(out, report(day, account, matchTrades(realTrips(rows), fict), rows));
  console.log(`réel contre fictif : ${out}`);
}
