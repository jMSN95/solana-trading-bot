/**
 * Tableau de bord Obsidian en cartes (06/12, à la demande de l'utilisateur, d'après un modèle d'image) : cartes de
 * couleur, courbe, anneau, chiffres clés, calendrier par heure. HTML + SVG en ligne, mis en forme par l'extrait CSS
 * « bot-solana » : aucun plugin. Fonctions PURES (testées) ; obsidian-sync.ts lit les journaux et assemble.
 * Le HTML ne contient aucune ligne vide (sinon Obsidian coupe le bloc) ni de Markdown (non interprété dans le HTML).
 */

import { sellReasonText } from '../5-execution/live/alerts';
import { cumulative, duration, parisTime, type RealSummary } from './real-summary';

export interface SessionRow {
  id: string;
  day: string;
  label: string;
  pnlSol: number;
  trades: number;
  wins?: number;
  rugs: number;
}

export interface Candidate {
  id: string;
  name: string;
  sessions: number;
  total: number;
  worst: number;
  ratio: number;
  fullDays: number;
  posDays: number;
  eligible: boolean;
}

/** Jour « complet » : au moins 20 séances (comme le duel G4). */
const FULL_DAY = 20;

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const fmtSol = (x: number, d = 2): string => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(d).replace('.', ',')}`;
const hourOf = (r: SessionRow): number => Number(/session (\d{2})h/.exec(r.label)?.[1] ?? NaN);

/** Classement de la section 26 (PARAMETRES) : éligibilité et rapport gain ÷ |pire séance|. */
export function ranking(rows: SessionRow[], ids: Array<[string, string]>, fromDay: string): Candidate[] {
  return ids.map(([id, name]) => {
    const rs = rows.filter((r) => r.id === id && r.day >= fromDay);
    const total = rs.reduce((a, r) => a + r.pnlSol, 0);
    const worst = rs.length ? Math.min(...rs.map((r) => r.pnlSol)) : 0;
    const byDay = new Map<string, { n: number; pnl: number }>();
    for (const r of rs) {
      const d = byDay.get(r.day) ?? { n: 0, pnl: 0 };
      d.n++;
      d.pnl += r.pnlSol;
      byDay.set(r.day, d);
    }
    const full = [...byDay.values()].filter((d) => d.n >= FULL_DAY);
    const posDays = full.filter((d) => d.pnl > 0).length;
    const eligible = rs.length >= 60 && worst >= -Math.max(0.6, 0.2 * total) && full.length > 0 && posDays / full.length >= 0.75;
    return { id, name, sessions: rs.length, total, worst, ratio: worst < 0 ? total / -worst : total > 0 ? Infinity : 0, fullDays: full.length, posDays, eligible };
  });
}

/** Courbe du gain cumulé, séance après séance, pour plusieurs comptes (SVG en ligne). */
export function lineChart(series: Array<{ name: string; color: string; values: number[] }>, xLabels: Array<{ i: number; text: string }>, w = 420, h = 150, decimals = 0): string {
  const n = Math.max(1, ...series.map((s) => s.values.length));
  const all = series.flatMap((s) => s.values).concat(0);
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const pad = { l: 34, r: 8, t: 8, b: 20 };
  const X = (i: number): number => pad.l + (n <= 1 ? 0 : (i / (n - 1)) * (w - pad.l - pad.r));
  const Y = (v: number): number => pad.t + (hi === lo ? 0.5 : (hi - v) / (hi - lo)) * (h - pad.t - pad.b);
  const lines = series
    .filter((s) => s.values.length)
    .map((s) => `<polyline fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linejoin="round" points="${s.values.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(' ')}"/>` +
      `<circle cx="${X(s.values.length - 1).toFixed(1)}" cy="${Y(s.values.at(-1)!).toFixed(1)}" r="3.5" fill="${s.color}"/>`)
    .join('');
  const ticks = [hi, (hi + lo) / 2, lo].map((v) => `<text x="${pad.l - 4}" y="${(Y(v) + 3).toFixed(1)}" text-anchor="end" class="bs-axis">${decimals ? fmtSol(v, decimals) : Math.round(v)}</text>`).join('');
  const zero = lo < 0 && hi > 0 ? `<line x1="${pad.l}" x2="${w - pad.r}" y1="${Y(0).toFixed(1)}" y2="${Y(0).toFixed(1)}" class="bs-zero"/>` : '';
  const xl = xLabels.map((l) => `<text x="${X(l.i).toFixed(1)}" y="${h - 4}" text-anchor="middle" class="bs-axis">${esc(l.text)}</text>`).join('');
  return `<svg viewBox="0 0 ${w} ${h}" class="bs-chart" xmlns="http://www.w3.org/2000/svg">${zero}${ticks}${xl}${lines}</svg>`;
}

/** Anneau (donut) en SVG : parts proportionnelles. */
export function donut(parts: Array<{ value: number; color: string }>, size = 120): string {
  const total = parts.reduce((a, p) => a + p.value, 0);
  const r = size / 2 - 12;
  const c = 2 * Math.PI * r;
  let off = 0;
  const arcs = total
    ? parts
        .filter((p) => p.value > 0)
        .map((p) => {
          const len = (p.value / total) * c;
          const s = `<circle cx="${size / 2}" cy="${size / 2}" r="${r.toFixed(1)}" fill="none" stroke="${p.color}" stroke-width="16" stroke-dasharray="${len.toFixed(2)} ${(c - len).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 ${size / 2} ${size / 2})"/>`;
          off += len;
          return s;
        })
        .join('')
    : `<circle cx="${size / 2}" cy="${size / 2}" r="${r.toFixed(1)}" fill="none" stroke="#3B3256" stroke-width="16"/>`;
  return `<svg viewBox="0 0 ${size} ${size}" class="bs-donut" xmlns="http://www.w3.org/2000/svg">${arcs}</svg>`;
}

/** Calendrier : une ligne par jour, une case par heure (vert gain, corail perte, gris sans séance). */
export function heatmap(rows: SessionRow[], id: string, days: string[]): string {
  const cell = new Map(rows.filter((r) => r.id === id).map((r) => [`${r.day} ${hourOf(r)}`, r.pnlSol]));
  const head = `<span class="bs-hm-day"></span>${Array.from({ length: 24 }, (_, h) => `<span class="bs-hm-h">${h % 6 === 0 ? `${h}h` : ''}</span>`).join('')}`;
  const body = days
    .map((d) => {
      const cells = Array.from({ length: 24 }, (_, h) => {
        const v = cell.get(`${d} ${h}`);
        const cls = v === undefined ? 'bs-hm-none' : v > 0 ? 'bs-hm-pos' : v < 0 ? 'bs-hm-neg' : 'bs-hm-none';
        return `<span class="bs-hm-c ${cls}" title="${d} ${h}h${v === undefined ? ' : pas de séance' : ` : ${fmtSol(v)} SOL`}"></span>`;
      }).join('');
      return `<span class="bs-hm-day">${d.slice(8, 10)}/${d.slice(5, 7)}</span>${cells}`;
    })
    .join('');
  return `<div class="bs-hm">${head}${body}</div>`;
}

export interface DashData {
  stamp: string;
  liveMode: string;
  walletSol?: number;
  portfolioToday?: number;
  portfolioWhen?: string;
  sims: { ok: number; n: number };
  /** `cuts` : vraies coupures (données perdues) de santeDuFlux ; `noFluxS` : secondes sans données ; `backupS` : secondes de secours Helius. */
  flux: { ok: boolean | null; reconnects: string; lagMs: string; helius: string; cuts?: number; noFluxS?: number; backupS?: number; session?: string };
  lastSession: string;
  /** Heures du jour sans bilan : `open` après le dernier correctif (problème), `fixed` avant (incident corrigé). */
  noBilan: { open: string[]; fixed: Array<{ hour: string; fix: string }> };
  followed: { id: string; name: string };
  /** `when` : « aujourd'hui », ou « hier (06/12) » tant qu'aucune heure du jour n'est terminée (bilans à l'heure pleine). */
  todayFollowed: { pnl: number; trades: number; wins: number; rugs: number; sessions: number; when?: string };
  candidates: Candidate[];
  /** 10/12 soir : une courbe par stratégie suivie (gain fictif cumulé heure par heure), chacune dans sa carte. */
  charts: Array<{ name: string; color: string; total: number; trades: number; rugs: number; hours: number; values: number[] }>;
  /** 10/12 soir : gain de l'ombre (positions simulées au prix réel des pools), cumulé vente par vente. */
  ombre?: { total: number; trades: number; gagnes: number; stake: number; values: number[] };
  calendar: string;
  events: Array<{ when: string; what: string }>;
  /** Exécution réelle (08/12) : absent = pas de bloc « réel ». */
  real?: RealDash;
}

/** Bloc « réel » du tableau de bord (08/12, demande de l'utilisateur : voir le réel, pas seulement le fictif). */
export interface RealDash {
  /** Titre de la période, ex. « test du 09/12 au vendredi 11/12 22h ». */
  period: string;
  test: RealSummary;
  today: RealSummary;
  /** Objectif de trades de la période (critère 1 du § 28). */
  target: number;
  /** Plafond de perte du jour (SOL, positif). */
  dailyCap: number;
  /** Positions ouvertes en ce moment (etat.json). */
  openNow: number;
  /** Mise par trade (SOL). */
  stake: number;
  /** Fichier STOP posé : heure de Paris où le réel a été mis en pause. */
  pausedSince?: string;
}

/**
 * Ligne « Connexion à la blockchain » (07/12, avec l'avis de Gemini) : une reconnexion n'est pas une coupure. Le bilan de 21h
 * comptait 15 reconnexions (gRPC en retard, secours Helius branché 33 min) mais 0 coupure et 0 s sans données : avertissement, pas échec.
 */
export function fluxLine(f: DashData['flux']): { ok: boolean | null; text: string } {
  const at = f.session ? ` (heure de ${f.session})` : '';
  const reco = Number(f.reconnects);
  if (f.cuts === undefined || !Number.isFinite(f.cuts)) return { ok: f.ok, text: f.ok ? 'Connexion à la blockchain : OK' : `Connexion à la blockchain : ${f.reconnects} reconnexion(s)${at}` };
  if (f.cuts > 0) return { ok: false, text: `Connexion à la blockchain : ${f.cuts} vraie(s) coupure(s), ${f.noFluxS ?? '?'} s sans données${at}` };
  if (reco > 0) {
    const backup = f.backupS ? `, secours Helius branché ${Math.round(f.backupS / 60)} min` : '';
    return { ok: null, text: `Connexion à la blockchain : aucune donnée perdue${at} ; ${reco} reconnexion(s) car le flux gRPC était en retard${backup}` };
  }
  return { ok: true, text: 'Connexion à la blockchain : OK' };
}

const check = (ok: boolean | null, text: string): string => `<li><span class="bs-ic">${ok === null ? '⚠️' : ok ? '✅' : '❌'}</span>${text}</li>`;

/** Tableau de bord complet (bloc HTML unique). */
export function dashboardHtml(d: DashData): string {
  const simPct = d.sims.n ? (100 * d.sims.ok) / d.sims.n : NaN;
  const t = d.todayFollowed;
  const when = t.when ?? "aujourd'hui";
  const losers = Math.max(0, t.trades - t.wins - t.rugs);
  const flux = fluxLine(d.flux);
  const reel = d.liveMode === 'reel';
  const rp = d.real ? realProblems(d.real) : 0;
  const problems = [flux.ok === false, d.noBilan.open.length > 0, !reel && !Number.isNaN(simPct) && !(simPct >= 98)].filter(Boolean).length + rp;
  const status = problems === 0 ? '✅ tout fonctionne' : `⚠️ ${problems} point(s) à regarder${rp ? ' (voir « Mécanique du réel »)' : ' dans « État du bot »'}`;
  const banner =
    `<div class="bs-banner ${reel ? 'bs-banner-reel' : ''}"><b>${reel && d.real?.pausedSince ? `⏸️ RÉEL EN PAUSE depuis le ${esc(d.real.pausedSince)} — fichier STOP posé, le bot n'achète plus rien` : reel ? '💶 ARGENT RÉEL — le bot achète et vend avec de vrais SOL' : '🧪 ARGENT FICTIF — le bot s\'entraîne, aucun vrai SOL n\'est engagé'}</b>` +
    (reel && d.real
      ? `<span>Test réel : ${fmtSol(d.real.test.net, 4)} SOL en ${d.real.test.closed} trade(s) · aujourd'hui ${fmtSol(d.real.today.net, 4)} SOL · ${status}</span></div>`
      : `<span>${esc(d.followed.name)} : ${fmtSol(t.pnl)} SOL fictifs ${esc(when)} en ${t.sessions} h · ${status}</span></div>`);
  const paperTitle = d.real ? `<div class="bs-section bs-c12">🧪 Stratégies en fictif — entraînement, aucun vrai SOL (l'ombre, puis le réel, recopient ${esc(d.followed.name)})</div>` : '';
  const cards = [
    banner,
    ...(d.real ? realCards(d.real) : []),
    paperTitle,
    // 10/12 soir : une carte par stratégie, chacune sa courbe (demande de l'utilisateur : « chacun de son côté »)
    ...d.charts.map(
      (c) =>
        `<div class="bs-card bs-v0 bs-c4"><div class="bs-t">${esc(c.name)} · gain fictif depuis le 10/12<small class="bs-sub">${c.trades} trade(s) · ${c.rugs} rug(s) · ${c.hours} h</small></div><div class="bs-big ${c.total > 0 ? 'bs-pos' : c.total < 0 ? 'bs-neg' : ''}">${fmtSol(c.total, 3)}<small> SOL</small></div>` +
        (c.values.length > 1 ? lineChart([{ name: c.name, color: c.color, values: [0, ...c.values] }], [], 420, 120, 2) : '<div class="bs-sub">pas encore de séance terminée</div>') +
        `</div>`,
    ),
    d.ombre
      ? `<div class="bs-card bs-v0 bs-c4"><div class="bs-t">👻 Ombre de ${esc(d.followed.name)} · gain calculé au prix réel<small class="bs-sub">${d.ombre.trades} vente(s) · ${d.ombre.gagnes} gagnée(s) · mise ${d.ombre.stake.toFixed(2).replace(".", ",")} SOL · rien d'envoyé</small></div><div class="bs-big ${d.ombre.total > 0 ? 'bs-pos' : d.ombre.total < 0 ? 'bs-neg' : ''}">${fmtSol(d.ombre.total, 4)}<small> SOL</small></div>` +
        (d.ombre.values.length > 1 ? lineChart([{ name: 'ombre', color: '#A3E635', values: [0, ...d.ombre.values] }], [], 420, 120, 2) : '<div class="bs-sub">pas encore de vente de l\'ombre</div>') +
        `</div>`
      : '',
    // 1re rangée
    `<div class="bs-card bs-v1 bs-c4"><div class="bs-t">État du bot</div><ul class="bs-list">` +
      check(flux.ok, esc(flux.text)) +
      check(d.noBilan.open.length === 0, d.noBilan.open.length === 0
        ? `Chaque heure a son bilan${d.noBilan.fixed.length ? ` (${d.noBilan.fixed.map((f) => `${esc(f.hour)} : incident déjà corrigé ${esc(f.fix)}`).join(' ; ')})` : ''}`
        : `Heure(s) sans bilan aujourd'hui : ${d.noBilan.open.map(esc).join(', ')} — à vérifier`) +
      check(Number.isNaN(simPct) ? null : reel ? true : simPct >= 98, `Achats/ventes simulés réussis : ${Number.isNaN(simPct) ? '—' : `${simPct.toFixed(1).replace('.', ',')} %`}`) +
      check(true, `Dernière heure lancée : ${esc(d.lastSession)}`) +
      `</ul></div>`,
    `<div class="bs-card bs-v4 bs-c4 bs-donut-card"><div class="bs-t">Trades de ${esc(d.followed.name)} ${esc(when)}</div><div class="bs-donut-wrap">${donut([
      { value: t.wins, color: '#00E5FF' },
      { value: losers, color: '#8B5CF6' },
      { value: t.rugs, color: '#F43F5E' },
    ])}<div class="bs-donut-mid">${t.trades}<small>trades</small></div></div><div class="bs-legend2"><span><i style="background:#00E5FF"></i>gagnés ${t.wins}</span><span><i style="background:#8B5CF6"></i>perdus ${losers}</span><span><i style="background:#F43F5E"></i>arnaques (rugs) ${t.rugs}</span></div></div>`,
    // 2e rangée : chiffres clés (07/12 : le compte suivi d'abord ; l'ancien portefeuille en dernier, dit comme tel)
    `<div class="bs-card bs-v1 ${d.real ? 'bs-c4' : 'bs-c3'} bs-kpi"><div class="bs-t">⭐ ${esc(d.followed.name)} ${d.real ? 'fictif (recopié par le réel)' : '(suivi)'} · ${esc(when)} (${t.sessions} h)</div><div class="bs-big">${fmtSol(t.pnl)}<small> SOL</small></div></div>`,
    ...(d.real ? [] : [`<div class="bs-card bs-v2 bs-c3 bs-kpi"><div class="bs-t">Wallet du bot (vrais SOL)</div><div class="bs-big">${d.walletSol === undefined ? '—' : d.walletSol.toFixed(3).replace('.', ',')}<small> SOL</small></div></div>`]),
    `<div class="bs-card bs-v4 ${d.real ? 'bs-c4' : 'bs-c3'} bs-kpi"><div class="bs-t">Délai de la connexion</div><div class="bs-big">${Number.isFinite(Number(d.flux.lagMs)) ? (Number(d.flux.lagMs) / 1000).toFixed(2).replace('.', ',') : '?'}<small> s</small></div></div>`,
    `<div class="bs-card bs-v0 ${d.real ? 'bs-c4' : 'bs-c3'} bs-kpi bs-kpi-old"><div class="bs-t">Ancien portefeuille · ${esc(d.portfolioWhen ?? "aujourd'hui")}<small class="bs-sub">stratégies C, E-réf… · non suivi</small></div><div class="bs-big">${d.portfolioToday === undefined ? '—' : fmtSol(d.portfolioToday)}<small> SOL</small></div></div>`,
    // 3e rangée
    `<div class="bs-card bs-v3 bs-c6"><div class="bs-t">Classement des stratégies suivies (fictif depuis le 10/12)</div>` +
      d.candidates
        .map(
          (c, i) =>
            `<div class="bs-rank"><span class="bs-pill">${i + 1}. ${esc(c.name)}</span><span class="bs-num">${fmtSol(c.total, 1)}</span><span class="bs-sub">pire heure ${fmtSol(c.worst)} · gain ÷ pire heure ${Number.isFinite(c.ratio) ? Math.round(c.ratio) : '∞'} · jours gagnants ${c.posDays}/${c.fullDays} · ${c.sessions} h · ${c.eligible ? '<b>✔ peut être choisie</b>' : 'pas encore'}</span></div>`,
        )
        .join('') +
      `</div>`,
    `<div class="bs-card bs-v0 bs-c6"><div class="bs-t">Calendrier · ${esc(d.followed.name)} heure par heure</div><div class="bs-cal">${d.calendar}<div class="bs-hm-key"><span><i class="bs-hm-pos"></i>heure gagnante</span><span><i class="bs-hm-neg"></i>heure perdante</span><span><i class="bs-hm-none"></i>pas de séance</span></div><div class="bs-events"><div class="bs-ev-t">▼ Échéances</div>${d.events.map((e) => `<div class="bs-ev"><b>${esc(e.when)}</b> ${esc(e.what)}</div>`).join('')}</div></div></div>`,
  ].join('');
  return `<div class="bs-dash-wrap"><div class="bs-grid">${cards}</div></div><div class="bs-stamp">Mis à jour le ${esc(d.stamp)} · automatiquement chaque heure</div>`;
}

/** Points anormaux de la mécanique réelle (chacun compte pour un). */
export function realProblems(r: RealDash): number {
  const m = r.test;
  return [m.buyFailures + m.buyCancelled > 0 && m.buyFailures > Math.max(2, 0.05 * (m.trades.length + m.buyFailures)), m.sellFailures > 0, m.closeFailures > 0, m.stopsForErrors > 0, m.inflightProblems > 0].filter(Boolean).length;
}

const pct = (x: number): string => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(1).replace('.', ',')} %`;
const cls = (x: number): string => (x > 0 ? 'bs-pos' : x < 0 ? 'bs-neg' : '');

/** Cartes du réel, en tête du tableau de bord. */
export function realCards(r: RealDash): string[] {
  const t = r.test;
  const d = r.today;
  const losers = t.losses;
  const prog = Math.min(100, (100 * t.closed) / Math.max(1, r.target));
  const capUsed = Math.max(0, -d.net);
  const mech = [
    check(true, `Achats réels confirmés : ${t.trades.length}`),
    check(t.buyFailures <= Math.max(2, 0.05 * (t.trades.length + t.buyFailures)), `Achats non passés (sans perte, juste les frais) : ${t.buyFailures}${t.buyCancelled ? ` · annulés avant signature : ${t.buyCancelled}` : ''}`),
    check(t.sellFailures === 0 ? (t.sellImpossible ? null : true) : false, `Ventes ratées pour de bon : ${t.sellFailures}${t.sellRetried ? ` · passées au 2e essai : ${t.sellRetried}` : ''}${t.sellImpossible ? ` · ventes réessayées : ${t.sellImpossible}` : ''}`),
    check(r.openNow <= 4 ? true : false, `Positions ouvertes en ce moment : ${r.openNow}`),
    check(t.closeFailures === 0, `Comptes de token non fermés : ${t.closeFailures}${t.closeRetried ? ` · fermés au 2e essai : ${t.closeRetried}` : ''}`),
    check(t.stopsForErrors === 0, `Pauses pour erreurs : ${t.stopsForErrors}`),
    check(t.inflightProblems === 0, `Achats perdus de vue après un arrêt : ${t.inflightProblems}`),
  ].join('');
  const refus = Object.entries(d.refusals).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${esc(k)} ${n}`).join(' · ');
  const last = [...t.trades].reverse().slice(0, 12);
  const rows = last
    .map((x) => {
      const done = x.pnlSol !== undefined;
      const p = done && x.solIn > 0 ? (100 * x.pnlSol!) / x.solIn : 0;
      return `<tr><td>${esc(parisTime(x.openedAt))}</td><td>${done ? esc(duration(x.openedAt, x.closedAt)) : 'en cours'}</td><td>${x.solIn.toFixed(4).replace('.', ',')}</td>` +
        `<td class="${cls(x.pnlSol ?? 0)}">${done ? fmtSol(x.pnlSol!, 4) : '—'}</td><td class="${cls(p)}">${done ? pct(p) : '—'}</td>` +
        `<td>${done ? (x.rug ? '💀 rug (pool vidé)' : sellReasonText(x.reason)) : '⏳'}</td>` +
        `<td>${x.sig ? `<a href="https://solscan.io/tx/${esc(x.sig)}">voir</a>` : ''}</td></tr>`;
    })
    .join('');
  const curve = cumulative(t.trades);
  return [
    `<div class="bs-section bs-section-reel bs-c12">💶 Réel — ${esc(r.period)} · mise ${r.stake.toString().replace('.', ',')} SOL par trade${r.pausedSince ? ` · ⏸️ EN PAUSE depuis le ${esc(r.pausedSince)}` : ''}</div>`,
    `<div class="bs-card bs-vr bs-c3 bs-kpi"><div class="bs-t">Résultat réel du test<small class="bs-sub">ventes ${fmtSol(t.tradesPnl, 4)} · loyers rendus ${fmtSol(t.rentBack, 4)} · frais d'échecs ${fmtSol(t.failedFees, 4)}</small></div><div class="bs-big ${cls(t.net)}">${fmtSol(t.net, 4)}<small> SOL</small></div></div>`,
    `<div class="bs-card bs-vr bs-c3 bs-kpi"><div class="bs-t">Trades réels terminés<small class="bs-sub">repère : ${r.target} trades avant de conclure</small></div><div class="bs-big">${t.closed}<small> / ${r.target}</small></div><div class="bs-bar"><i style="width:${prog.toFixed(1)}%"></i></div></div>`,
    `<div class="bs-card bs-vr bs-c3 bs-kpi"><div class="bs-t">Aujourd'hui en réel<small class="bs-sub">${d.closed} trade(s) · perte max du jour ${r.dailyCap.toString().replace('.', ',')} SOL (utilisée ${capUsed.toFixed(3).replace('.', ',')})</small></div><div class="bs-big ${cls(d.net)}">${fmtSol(d.net, 4)}<small> SOL</small></div><div class="bs-bar bs-bar-cap"><i style="width:${Math.min(100, (100 * capUsed) / r.dailyCap).toFixed(1)}%"></i></div></div>`,
    `<div class="bs-card bs-vr bs-c3 bs-kpi"><div class="bs-t">Wallet du bot<small class="bs-sub">${t.walletFirst !== undefined && t.walletLast !== undefined ? `début du test ${t.walletFirst.toFixed(4).replace('.', ',')} → ${fmtSol(t.walletLast - t.walletFirst, 4)}` : 'solde lu à chaque heure'}</small></div><div class="bs-big">${t.walletLast === undefined ? '—' : t.walletLast.toFixed(4).replace('.', ',')}<small> SOL</small></div></div>`,
    `<div class="bs-card bs-v0 bs-c4"><div class="bs-t">Mécanique du réel (depuis le début du test)</div><ul class="bs-list">${mech}</ul>${refus ? `<div class="bs-sub">Achats refusés aujourd'hui : ${refus}</div>` : ''}</div>`,
    `<div class="bs-card bs-v4 bs-c4 bs-donut-card"><div class="bs-t">Trades réels du test</div><div class="bs-donut-wrap">${donut([
      { value: t.wins, color: '#00E5FF' },
      { value: losers, color: '#8B5CF6' },
      { value: t.rugs, color: '#F43F5E' },
    ])}<div class="bs-donut-mid">${t.closed}<small>trades</small></div></div><div class="bs-legend2"><span><i style="background:#00E5FF"></i>gagnés ${t.wins}</span><span><i style="background:#8B5CF6"></i>perdus ${losers}</span><span><i style="background:#F43F5E"></i>rugs ${t.rugs}</span></div></div>`,
    `<div class="bs-card bs-v0 bs-c4"><div class="bs-t">Résultat réel cumulé, trade après trade (SOL)</div>${curve.length ? lineChart([{ name: 'réel', color: '#F43F5E', values: [0, ...curve] }], [], 420, 150, 3) : '<div class="bs-sub">aucun trade terminé pour l\'instant</div>'}</div>`,
    `<div class="bs-card bs-v0 bs-c12"><div class="bs-t">Derniers trades réels</div>${rows ? `<table class="bs-tbl"><thead><tr><th>Achat</th><th>Durée</th><th>Payé (SOL)</th><th>Résultat</th><th>%</th><th>Pourquoi vendu</th><th>Chaîne</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="bs-sub">aucun trade réel pour l\'instant</div>'}</div>`,
  ];
}

/** Menu en liens Obsidian [[…]] (cliquables en lecture ET en édition, contrairement aux liens HTML). */
export function navMarkdown(dir: string): string {
  const items: Array<[string, string]> = [
    ['📊', 'Tableau de bord'],
    ['⚔️', 'Duel G4'],
    ['✅', 'Verdicts'],
    ['⚙️', 'Paramètres'],
    ['📓', 'Journal'],
    ['⏰', 'Horaires'],
    ['🧭', 'Architecture'],
    ['🏠', 'Accueil'],
  ];
  const links = items.map(([i, n]) => `[[${dir}/${n}|${i} ${n}]]`);
  return `> [!bs-nav] Menu\n> ${links.join(' ')} [[Bot Solana - Notes/Mes notes|✍️ Mes notes]]\n`;
}

export const DASH_CSS = `
/* Thème noir et violet de toutes les notes générées (cssclasses: bs-theme), palette de Gemini du 06/12 */
.bs-theme {
  --background-primary: #09090B; --background-primary-alt: #121019; --background-secondary: #181622; --background-secondary-alt: #121019;
  --background-modifier-border: #3B3256; --background-modifier-hover: #2F264D;
  --text-normal: #F4F4F5; --text-muted: #A1A1AA; --text-faint: #71717A; --text-accent: #C4B5FD; --text-accent-hover: #EDE9FE;
  --link-color: #C4B5FD; --link-color-hover: #EDE9FE; --link-unresolved-color: #8B5CF6;
  --h1-color: #C4B5FD; --h2-color: #A78BFA; --h3-color: #8B5CF6; --h4-color: #8B5CF6;
  --interactive-accent: #8B5CF6; --code-background: #181622; --blockquote-border-color: #8B5CF6;
  --table-header-background: #2F264D; --table-header-color: #EDE9FE; --table-border-color: #3B3256;
  --color-green: #00E5FF; --color-red: #F43F5E; --color-orange: #FB923C;
  background-color: #09090B;
}
.bs-theme h1 { border-bottom: 2px solid #8B5CF6; padding-bottom: 6px; }
.bs-theme h2 { border-left: 4px solid #8B5CF6; padding-left: 10px; }
.bs-theme .markdown-rendered table, .bs-theme table { border-radius: 10px; overflow: hidden; }
.bs-theme .markdown-rendered th, .bs-theme th { background: #2F264D !important; color: #EDE9FE; }
.bs-theme .markdown-rendered tbody tr:nth-child(even), .bs-theme tbody tr:nth-child(even) { background: #121019; }
.bs-theme .markdown-rendered tbody tr:hover, .bs-theme tbody tr:hover { background: #2F264D; }
.bs-theme .callout { border-radius: 10px; background: #181622; border: 1px solid #3B3256; }
.bs-theme code { color: #C4B5FD; }
.bs-theme hr { border-color: #3B3256; }
.bs-theme .bs-auto { font-size: .75em; color: #71717A; }

/* Tableau de bord en cartes (06/12), noir et violet (palette proposée par Gemini, daltonisme : gain cyan, perte rose) */
.bs-dash { --file-line-width: 1150px; }
.bs-dash .markdown-preview-sizer, .bs-dash .cm-sizer, .bs-dash .cm-content, .bs-dash .cm-line { max-width: 1150px !important; }
.bs-dash-wrap { display: flex; gap: 14px; background: #09090B; border-radius: 14px; padding: 14px; color: #F4F4F5; }
.bs-grid { flex: 1; display: grid; grid-template-columns: repeat(12, 1fr); gap: 12px; }
.bs-card { border-radius: 12px; padding: 12px 14px; color: #F4F4F5; min-width: 0; border: 1px solid #3B3256; }
.bs-sub { display: block; font-size: 10px; font-weight: 400; text-transform: none; letter-spacing: 0; opacity: .75; margin-top: 2px; }
.bs-kpi-old .bs-big { opacity: .7; }
.bs-c3 { grid-column: span 3; } .bs-c4 { grid-column: span 4; } .bs-c5 { grid-column: span 5; } .bs-c6 { grid-column: span 6; }
.bs-v0 { background: #181622; }
.bs-v1 { background: linear-gradient(135deg, #6D28D9, #8B5CF6); border-color: #8B5CF6; }
.bs-v2 { background: #1E1A2E; border-top: 3px solid #8B5CF6; }
.bs-v3 { background: #252038; border-top: 3px solid #C4B5FD; }
.bs-v4 { background: #2F264D; border-top: 3px solid #A78BFA; }
.bs-t { font-size: .72em; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; margin-bottom: 8px; display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; color: #C4B5FD; }
.bs-v1 .bs-t { color: #EDE9FE; }
.bs-big { font-size: 1.9em; font-weight: 800; line-height: 1.1; font-variant-numeric: tabular-nums; color: #F4F4F5; }
.bs-big small { font-size: .45em; font-weight: 600; color: #A1A1AA; }
.bs-list { list-style: none; padding: 0; margin: 0; font-size: .85em; }
.bs-list li { margin: 4px 0; } .bs-ic { margin-right: 6px; }
.bs-chart { width: 100%; height: auto; }
.bs-axis { font-size: 9px; fill: #A1A1AA; } .bs-zero { stroke: #3B3256; stroke-dasharray: 3 3; }
.bs-legend { font-weight: 600; text-transform: none; letter-spacing: 0; color: #F4F4F5; }
.bs-legend i, .bs-legend2 i { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin: 0 4px 0 10px; }
.bs-donut-wrap { position: relative; width: 120px; margin: 0 auto; }
.bs-donut { width: 120px; height: 120px; }
.bs-donut-mid { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; font-size: 1.5em; font-weight: 800; }
.bs-donut-mid small { font-size: .45em; font-weight: 600; color: #A1A1AA; }
.bs-legend2 { display: flex; flex-wrap: wrap; justify-content: center; font-size: .75em; margin-top: 6px; color: #A1A1AA; }
.bs-legend2 i { margin-left: 8px; }
.bs-rank { display: grid; grid-template-columns: auto auto 1fr; align-items: center; gap: 10px; margin: 6px 0; }
.bs-pill { background: #8B5CF6; color: #fff; border-radius: 4px; padding: 2px 8px; font-weight: 700; font-size: .8em; white-space: nowrap; }
.bs-num { font-size: 1.35em; font-weight: 800; font-variant-numeric: tabular-nums; }
.bs-sub { font-size: .74em; color: #A1A1AA; } .bs-sub b { color: #00E5FF; }
.bs-cal { display: flex; flex-direction: column; gap: 10px; }
.bs-hm { display: grid; grid-template-columns: 38px repeat(24, minmax(0, 1fr)); gap: 3px; align-items: center; width: 100%; }
.bs-hm-day { font-size: .7em; font-weight: 700; color: #C4B5FD; white-space: nowrap; }
.bs-hm-h { font-size: .6em; color: #A1A1AA; white-space: nowrap; overflow: visible; }
.bs-hm-c { aspect-ratio: 1; border-radius: 2px; min-height: 6px; }
.bs-hm-pos { background: #00E5FF; } .bs-hm-neg { background: #F43F5E; } .bs-hm-none { background: #3F3F46; }
.bs-events { font-size: .8em; display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: baseline; }
.bs-ev-t { color: #8B5CF6; font-weight: 700; }
.bs-ev { margin: 0; } .bs-ev b { color: #C4B5FD; }
.bs-banner { grid-column: span 12; background: #181622; border: 1px solid #8B5CF6; border-radius: 12px; padding: 10px 14px; display: flex; flex-wrap: wrap; gap: 4px 18px; align-items: baseline; }
.bs-banner b { color: #C4B5FD; } .bs-banner span { color: #F4F4F5; font-size: .9em; }
.bs-banner-reel { border-color: #F43F5E; } .bs-banner-reel b { color: #F43F5E; }
.bs-section { grid-column: span 12; font-weight: 800; font-size: .95em; color: #C4B5FD; padding: 6px 2px 0; border-bottom: 1px solid #3B3256; }
.bs-section-reel { color: #F43F5E; border-bottom-color: #F43F5E; }
.bs-c12 { grid-column: span 12; }
.bs-vr { background: #1E1A2E; border-top: 3px solid #F43F5E; }
.bs-pos { color: #00E5FF !important; } .bs-neg { color: #F43F5E !important; }
.bs-bar { height: 6px; background: #3F3F46; border-radius: 3px; margin-top: 8px; overflow: hidden; } .bs-bar i { display: block; height: 100%; background: #00E5FF; }
.bs-bar-cap i { background: #F43F5E; }
.bs-tbl { width: 100%; border-collapse: collapse; font-size: .8em; font-variant-numeric: tabular-nums; }
.bs-tbl th { text-align: left; color: #C4B5FD; font-weight: 700; padding: 4px 6px; border-bottom: 1px solid #3B3256; background: transparent !important; }
.bs-tbl td { padding: 4px 6px; border-bottom: 1px solid #22202E; } .bs-tbl a { color: #C4B5FD; }
.bs-hm-key { display: flex; gap: 14px; font-size: .72em; color: #A1A1AA; flex-wrap: wrap; }
.bs-hm-key i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; vertical-align: -1px; }
.callout[data-callout="bs-nav"] { --callout-color: 139, 92, 246; background: #121019; border: 1px solid #3B3256; border-radius: 12px; padding: 8px 12px; margin-bottom: 10px; }
.callout[data-callout="bs-nav"] .callout-title { display: none; }
.callout[data-callout="bs-nav"] .callout-content p { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; }
.callout[data-callout="bs-nav"] .internal-link { background: #2F264D; color: #EDE9FE !important; text-decoration: none !important; border-radius: 8px; padding: 3px 10px; font-size: .85em; font-weight: 600; }
.callout[data-callout="bs-nav"] .internal-link:hover { background: #8B5CF6; }
.bs-stamp { font-size: .75em; color: var(--text-muted); margin-top: 6px; }
/* La grille s'adapte à SA largeur (note étroite, panneau latéral ouvert…), pas à celle de l'écran */
.bs-dash-wrap { container-type: inline-size; }
@container (max-width: 900px) {
  .bs-grid { grid-auto-flow: dense; }
  .bs-c3 { grid-column: span 6; } .bs-c4, .bs-c3.bs-donut-card { grid-column: span 6; } .bs-c5, .bs-c6 { grid-column: span 12; }
  }
@container (max-width: 560px) {
  .bs-c3, .bs-c4, .bs-c5, .bs-c6, .bs-c3.bs-donut-card { grid-column: span 12; }
  }
`;
