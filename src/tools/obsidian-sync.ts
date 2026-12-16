/**
 * Coffre Obsidian du bot (refonte du 01/12) : construit `<OBSIDIAN_VAULT>/Bot Solana/` à partir du dépôt et des journaux.
 * LECTURE SEULE du projet ; n'écrit QUE dans `Bot Solana/` (dossier entièrement régénéré à chaque passage), jamais
 * ailleurs dans le coffre (exception du 06/12 : une copie du tableau de bord dans le Cerveau, voir cerveauCopy) : les notes personnelles (`Bot Solana - Notes/` créé vide une fois, ou n'importe où) ne sont
 * jamais touchées.
 *
 * Contenu : Accueil (carte du projet), Architecture (depuis le 12/12 : plus aucune note sur le réel), une note par
 * section de PARAMETRES.md, une note par entrée de JOURNAL.md, verdicts v4, bilans horaires / jours de New York / GARDE,
 * journal réel (LIVE_DIR). Liens [[…]] entre notes, propriétés (tags, date), tout en français.
 * Usage : npx tsx src/tools/obsidian-sync.ts   (OBSIDIAN_VAULT, V4_DIR, LIVE_DIR remplaçables)
 *
 * 03/12 (esthétique et performance, revu avec Gemini) :
 *  - écriture INCRÉMENTALE : une note n'est réécrite que si son contenu change, et seules les notes disparues du projet
 *    sont supprimées (avant : dossier effacé puis 109 notes réécrites à chaque passage → réindexation, onglets cassés) ;
 *    l'heure de génération n'est plus dans chaque note, seulement dans le Tableau de bord ;
 *  - « Tableau de bord » : flux (gRPC / secours Helius), portefeuille du jour, duel G4, mode ombre, en un coup d'œil ;
 *  - extrait CSS « bot-solana » (.obsidian/snippets, activé une fois) : tableaux lisibles, gains en vert, pertes en rouge ;
 *  - régénéré à chaque heure (evaluate-hour.sh) et non plus seulement à minuit.
 */
import { parisTime } from './real-summary';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DASH_CSS, dashboardHtml, heatmap, navMarkdown, ranking, type SessionRow } from './dashboard-html';
import { duel, loadRows, markdown as duelMarkdown } from './duel-g4';
import { ARMS, readRecords, zTargets, PNZ, type ZState } from '../v4/pn30z';
import { TRANCHE_RULE, tranches, type TradeRow } from './tranches';

const VAULT = process.env.OBSIDIAN_VAULT ?? join(homedir(), 'Documents', 'Obsidian Vault');
const ROOT = join(VAULT, 'Bot Solana');
const NOTES = join(VAULT, 'Bot Solana - Notes');
/** Coffre « Cerveau Memecoin » (écrit à la main) : on n'y écrit QU'UNE note, la copie du tableau de bord (06/12). */
const CERVEAU = process.env.CERVEAU_VAULT ?? join(homedir(), 'Documents', 'Cerveau Memecoin');
const CERVEAU_NOTE = join(CERVEAU, '00 Accueil', '📊 Tableau de bord du bot.md');
/** Cartes du dernier tableau de bord produit (réutilisées pour la copie dans le Cerveau). */
let lastCards = '';
const V4 = process.env.V4_DIR ?? 'logs/v4';
const LIVE = process.env.LIVE_DIR ?? 'logs/live';
const STAMP = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });

/** Nom de fichier sûr pour Obsidian (pas de / \ : * ? " < > | # ^ [ ]), 90 caractères max. */
export function safeName(s: string): string {
  return s
    .replace(/[`*_]/g, '')
    .replace(/[\\/:*?"<>|#^[\]]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90)
    .replace(/[ .-]+$/, '');
}

/** Découpe un Markdown en sections de niveau 2 (`## titre`). Pure (testée). */
export function splitH2(md: string): Array<{ title: string; body: string }> {
  const out: Array<{ title: string; body: string }> = [];
  let cur: { title: string; body: string[] } | undefined;
  for (const line of md.split('\n')) {
    const m = /^## (.+)$/.exec(line);
    if (m) {
      if (cur) out.push({ title: cur.title, body: cur.body.join('\n').trim() });
      cur = { title: m[1]!.trim(), body: [] };
    } else cur?.body.push(line);
  }
  if (cur) out.push({ title: cur.title, body: cur.body.join('\n').trim() });
  return out;
}

/** Propriétés YAML ; toute note générée porte la classe « bs-theme » (thème noir et violet, 06/12). */
const fm = (o0: Record<string, string | string[]>): string => {
  const o: Record<string, string | string[]> = { ...o0, cssclasses: [...new Set(['bs-theme', ...((o0.cssclasses as string[] | undefined) ?? [])])] };
  return '---\n' + Object.entries(o).map(([k, v]) => (Array.isArray(v) ? `${k}:\n${v.map((x) => `  - ${x}`).join('\n')}` : `${k}: "${v.replace(/"/g, "'")}"`)).join('\n') + '\n---\n';
};

const read = (f: string): string => (existsSync(f) ? readFileSync(f, 'utf8') : '');
const files = (d: string, re: RegExp): string[] => (existsSync(d) ? readdirSync(d).filter((f) => re.test(f)).sort() : []);

/** Notes produites par ce passage (chemins absolus) et nombre réellement réécrites. */
const written = new Set<string>();
let changed = 0;

/** Écrit seulement si le contenu change (Obsidian ne réindexe pas, les onglets ouverts restent). */
export function writeIfChanged(f: string, text: string): boolean {
  if (existsSync(f) && readFileSync(f, 'utf8') === text) return false;
  mkdirSync(join(f, '..'), { recursive: true });
  writeFileSync(f, text);
  return true;
}

function write(rel: string, text: string): void {
  const f = join(ROOT, rel);
  written.add(f);
  if (writeIfChanged(f, text)) changed++;
}

/** Supprime les notes de `dir` qui ne sont plus produites, puis les dossiers vides. Renvoie le nombre supprimé. */
export function prune(dir: string, keep: Set<string>): number {
  let n = 0;
  if (!existsSync(dir)) return 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name);
    if (e.isDirectory()) {
      n += prune(f, keep);
      if (readdirSync(f).length === 0) rmdirSync(f);
    } else if (e.name.endsWith('.md') && !keep.has(f)) {
      unlinkSync(f);
      n++;
    }
  }
  return n;
}

/** Montant signé, coloré par l'extrait CSS (vert / rouge). */
export function signed(x: number, digits = 2, unit = ' SOL'): string {
  const v = `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(digits)}${unit}`;
  return `<span class="${x > 0 ? 'bs-pos' : x < 0 ? 'bs-neg' : 'bs-nul'}">${v}</span>`;
}

/** En tête de chaque note générée : le menu (liens [[…]]) puis un rappel discret. */
const generated = `${navMarkdown('Bot Solana')}\n_Note mise à jour automatiquement — ne pas la modifier ici. Tes notes : [[Bot Solana - Notes/Mes notes|Mes notes]]._\n\n`;

export const CSS = `/* Bot Solana — extrait généré par src/tools/obsidian-sync.ts (03/12). Désactivable : Réglages → Apparence → Extraits CSS. */
.bs-pos { color: var(--color-green); font-weight: 600; }
.bs-neg { color: var(--color-red); font-weight: 600; }
.bs-nul { color: var(--text-muted); }
.bs-badge { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 0.85em; font-weight: 600; background: var(--background-modifier-hover); }
.bs-ok { color: var(--color-green); } .bs-warn { color: var(--color-orange); } .bs-ko { color: var(--color-red); }
.markdown-rendered table { font-size: 0.92em; border-collapse: collapse; }
.markdown-rendered th { background: var(--background-secondary); font-weight: 600; }
.markdown-rendered th, .markdown-rendered td { padding: 4px 10px; border: 1px solid var(--background-modifier-border); }
.markdown-rendered tbody tr:nth-child(even) { background: var(--background-secondary-alt); }
.markdown-rendered tbody tr:hover { background: var(--background-modifier-hover); }
.markdown-rendered td { font-variant-numeric: tabular-nums; }
.callout[data-callout="bot"] { --callout-color: 153, 69, 255; --callout-icon: lucide-bot; }
` + DASH_CSS;

/** Installe l'extrait CSS et l'active UNE fois (si l'utilisateur le désactive ensuite, on ne le réactive pas). */
function installCss(): void {
  const dir = join(VAULT, '.obsidian', 'snippets');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'bot-solana.css');
  const first = !existsSync(file);
  writeIfChanged(file, CSS);
  if (!first) return;
  const ap = join(VAULT, '.obsidian', 'appearance.json');
  try {
    const cfg = existsSync(ap) ? (JSON.parse(readFileSync(ap, 'utf8')) as { enabledCssSnippets?: string[] }) : {};
    cfg.enabledCssSnippets = [...new Set([...(cfg.enabledCssSnippets ?? []), 'bot-solana'])];
    writeFileSync(ap, JSON.stringify(cfg, null, 2));
  } catch {
    /* réglage illisible : l'extrait reste à activer à la main */
  }
}

const LOGS = process.env.LOG_DIR ?? 'logs';
const parisDay = (t = Date.now()): string => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });

/** Bilan de la dernière séance PumpSwap terminée (lignes « clé : valeur » de la fin du fichier). Pure sur le texte (testée). */
export function sessionFacts(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([a-zA-Zéèàû ]+?) : (.+)$/.exec(line.trim());
    if (m && !/\d{4}-\d{2}-\d{2}T/.test(line)) out[m[1]!.trim()] = m[2]!.trim();
  }
  return out;
}

/** Toutes les séances (tous comptes) des fichiers sessions-AAAA-MM-JJ.jsonl. */
function allRows(): SessionRow[] {
  return files(V4, /^sessions-\d{4}-\d{2}-\d{2}\.jsonl$/).flatMap((f) =>
    read(join(V4, f)).split('\n').filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l) as SessionRow];
      } catch {
        return [];
      }
    }),
  );
}

/** Compte suivi par l'exécution (LIVE_ACCOUNT du .env de ce dossier, lu sans rien afficher d'autre), G4-E6 par défaut. */
function followedAccount(): string {
  const m = /^LIVE_ACCOUNT=(.+)$/m.exec(read('.env'));
  return m?.[1]?.split('#')[0]?.trim() || 'C+vendeurs-G4-E6'; // commentaire en fin de ligne ignoré
}

/** Réglage numérique du réel lu dans le .env de ce dossier (sans rien afficher d'autre). */
function liveNum(key: string, dflt: number): number {
  const m = new RegExp(`^${key}=([^#\\s]+)`, 'm').exec(read('.env'));
  const v = Number(m?.[1]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

// 11/12 : stratégies suivies : PN-30-A et PN-30 (PN-30-B retirée le 11/12 : sans avantage après correction des prix)
const SHORT: Record<string, string> = { 'PN-30-A': 'PN-30-A', 'PN-30': 'PN-30', PN30z: 'PN30z' };
/** Début de la fenêtre de la section 26 (séances toutes sur gRPC). */
/** Dernier correctif des séances sans bilan (tag prod-2026-12-06-1931). */
const BILAN_FIX = { at: '20261206-1931', text: 'le 06/12 à 19h31' };
const S26_FROM = '2026-12-10';

/** Note « Tranches horaires » (§39) : résultats par tranche de 4 h (Paris) depuis le 11/12, règle 20h-24h. */
function tranchesNote(): string {
  const rows: TradeRow[] = [];
  for (const f of files(V4, /^trades-\d{4}-\d{2}-\d{2}\.jsonl$/)) {
    if (f.slice(7, 17) < TRANCHE_RULE.from) continue;
    for (const l of read(join(V4, f)).split('\n')) {
      if (!l.includes('"account":"PN')) continue;
      try {
        const r = JSON.parse(l) as TradeRow;
        if (typeof r.pnlSol === 'number' && typeof r.solIn === 'number') rows.push(r);
      } catch {
        /* ligne coupée */
      }
    }
  }
  const today = parisDay();
  const f1 = (x: number) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(1).replace('.', ',')}`;
  const f3 = (x: number) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(3).replace('.', ',')}`;
  const main = tranches(rows, TRANCHE_RULE.account, TRANCHE_RULE.from, today);
  const table = (acc: string) => {
    const t = tranches(rows, acc, TRANCHE_RULE.from, today);
    return `### ${acc}\n\n| Tranche (Paris) | Trades | Gain | %/SOL misé |\n|---|---|---|---|\n${t.by.map((b, i) => `| ${i === TRANCHE_RULE.watched ? '**' + b.label + '** 👀' : b.label} | ${b.n} | ${f3(b.pnlSol)} SOL | ${f1(b.pct)} % |`).join('\n')}\n`;
  };
  const icon = main.verdict === 'en cours' ? '⏳' : main.verdict === 'couper 20h-24h' ? '✂️' : '✅';
  return (
    fm({ tags: ['bot/horaires', 'bot/tranches'] }) +
    generated +
    `# 🕗 Tranches horaires — faut-il couper 20h-24h ?\n\n` +
    `> [!bot] ${icon} Verdict : **${main.verdict}**\n> ${TRANCHE_RULE.account}, depuis le 11/12 : jour ${main.days} / ${TRANCHE_RULE.minDays} · trades 20h-24h ${main.watched.n} / ${TRANCHE_RULE.minTrades}\n> 20h-24h : ${f1(main.watched.pct)} %/SOL (${f3(main.watched.pnlSol)} SOL) · reste de la journée : ${f1(main.rest.pct)} %/SOL (${f3(main.rest.pnlSol)} SOL)\n\n` +
    `Règle fixée le 11/12, avant ces données (PARAMETRES § 39) : la tranche 20h-24h de ${TRANCHE_RULE.account} n'est coupée que si, après au moins ${TRANCHE_RULE.minDays} jours **et** ${TRANCHE_RULE.minTrades} trades dans la tranche, elle est négative **et** le reste de la journée positif. Sinon on la garde. Rien n'est coupé automatiquement : la décision te revient. Origine : rejeu corrigé 03-10/12, seule tranche négative dans les deux moitiés (57 trades, trop peu pour conclure).\n\n` +
    `## Par tranche de 4 heures, depuis le 11/12\n\n${table('PN-30-A')}\n${table('PN-30-A-H')}`
  );
}

/**
 * 15/12 (ménage demandé par l'utilisateur) : comptes gardés, mis en avant, et comptes retirés avec leur raison.
 * Chiffres relus dans les trades fictifs depuis le 10/12 (jumeaux @horaire et témoins « hasard » exclus).
 */
export const KEPT: Array<{ id: string; star?: boolean; role: string; verdict: string }> = [
  { id: 'PN-30-A', star: true, role: 'Compte principal, suivi par l\'ombre (prêt pour le réel)', verdict: '≥ 150 trades (§36/§39)' },
  { id: 'PN-30-A-H', star: true, role: 'PN-30-A sans 8-12h / 20-24h, achat refusé si glissement > 3 % (le plus fidèle au réel)', verdict: '≥ 150 trades et 10 jours (§41)' },
  { id: 'LPB-G4-E6', role: 'Pools pump.fun migrés (LP brûlé), entrée E6', verdict: '≥ 200 trades / 10 jours (§31)' },
  { id: 'LPB-C-STRICT', role: 'Pools pump.fun migrés (LP brûlé), entrée C-STRICT', verdict: '≥ 200 trades / 10 jours (§31)' },
  { id: 'C+vendeurs', role: 'Référence historique de la plateforme (jamais en réel : pools base-sol)', verdict: 'référence' },
];
export const RETIRED: Array<{ id: string; why: string }> = [
  { id: 'PN-30', why: 'remplacé par PN-30-A (même entrée, meilleure sortie)' },
  { id: 'PN30z', why: 'le « cerveau » fait moins bien que PN-30-A' },
  { id: 'PN30z-H', why: 'même raison que PN30z' },
  { id: 'MIG-X5', why: 'gain du rejeu venu du biais du survivant ; grosses pertes en fictif' },
  { id: 'S1-SCALP-IMPULSION', why: 'pools base-sol (fermes à rug), jamais en réel' },
  { id: 'S2-SUIVI-VALIDATION', why: 'pools base-sol (fermes à rug), jamais en réel' },
  { id: 'S3-HYBRIDE-ABSORPTION', why: 'pools base-sol (fermes à rug), jamais en réel' },
  { id: 'C+vendeurs-G4', why: 'variante base-sol, jamais en réel' },
  { id: 'C+vendeurs-G4-E6', why: 'variante base-sol ; réel du 09/12 : 40 % de rugs' },
  { id: 'C+vendeurs-0,5×8', why: 'variante base-sol, jamais en réel' },
  { id: 'C+vendeurs-âge90×2', why: 'variante base-sol, jamais en réel' },
  { id: 'GARDE', why: '10 comptes de modules, gain quasi nul par trade, sur pools base-sol' },
];
export function accountStats(lines: string[], from: string): Map<string, { n: number; pnl: number; sol: number; win: number; rugs: number; days: Map<string, number> }> {
  const m = new Map<string, { n: number; pnl: number; sol: number; win: number; rugs: number; days: Map<string, number> }>();
  for (const l of lines) {
    try {
      const r = JSON.parse(l) as { account?: string; pnlSol?: number; solIn?: number; pnlPct?: number; at?: string };
      if (!r.account || r.account.includes('@') || r.account.includes('-hasard') || typeof r.pnlSol !== 'number') continue;
      const day = (r.at ?? '').slice(0, 10);
      if (day < from) continue;
      const id = r.account.startsWith('GARDE') ? 'GARDE' : r.account;
      const s = m.get(id) ?? { n: 0, pnl: 0, sol: 0, win: 0, rugs: 0, days: new Map<string, number>() };
      s.n++;
      s.pnl += r.pnlSol;
      s.sol += r.solIn ?? 0;
      if (r.pnlSol > 0) s.win++;
      if ((r.pnlPct ?? 0) < -40) s.rugs++;
      s.days.set(day, (s.days.get(day) ?? 0) + r.pnlSol);
      m.set(id, s);
    } catch {
      /* ligne coupée */
    }
  }
  return m;
}
function comptesNote(): string {
  const from = '2026-12-10';
  const lines = files(V4, /^(garde-)?trades-\d{4}-\d{2}-\d{2}\.jsonl$/).filter((f) => f.slice(-16, -6) >= from).flatMap((f) => read(join(V4, f)).split('\n'));
  const st = accountStats(lines, from);
  const f1 = (x: number) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(1).replace('.', ',')}`;
  const f3 = (x: number) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(3).replace('.', ',')}`;
  const row = (id: string) => {
    const s = st.get(id);
    if (!s || !s.n) return '0 | — | — | — | —';
    const last = [...s.days.entries()].sort().slice(-5).map(([, v]) => (v > 0 ? '🟩' : v < 0 ? '🟥' : '⬜')).join('');
    return `${s.n} | ${f3(s.pnl)} SOL | ${s.sol ? f1((100 * s.pnl) / s.sol) : '—'} % | ${Math.round((100 * s.win) / s.n)} % / ${Math.round((100 * s.rugs) / s.n)} % | ${last}`;
  };
  return (
    fm({ tags: ['bot/comptes'] }) +
    generated +
    `# ⭐ Comptes du bot\n\n> [!bot] Ménage du 15/12 : on garde ce qui peut aller en réel (pools pump.fun migrés, LP brûlé) et une référence. Tout le reste est retiré.\n> ARGENT FICTIF. Chiffres depuis le ${from.slice(8)}/${from.slice(5, 7)}, témoins du hasard exclus. Rien ne passe en réel sans ta décision.\n\n` +
    `## Comptes gardés\n\n| | Compte | Rôle | Trades | Gain | %/SOL misé | Gagnants / rugs | 5 derniers jours | Verdict |\n|---|---|---|---|---|---|---|---|---|\n` +
    KEPT.map((k) => `| ${k.star ? '⭐' : ''} | **${k.id}** | ${k.role} | ${row(k.id)} | ${k.verdict} |`).join('\n') +
    `\n\n## Comptes retirés le 15/12\n\n| Compte | Pourquoi | Trades | Gain | %/SOL misé | Gagnants / rugs | 5 derniers jours |\n|---|---|---|---|---|---|---|\n` +
    RETIRED.map((r) => `| ${r.id} | ${r.why} | ${row(r.id)} |`).join('\n') +
    `\n\nFusions étudiées : filtre anti-rug par les détenteurs (§42) rejoué figé sur le 14/12, jamais vu : stratégies +0,5 → +0,7 %/SOL, rugs 25 → 15 % ; critères non remplis, **pas de fusion**. PN-30-A-H est déjà la fusion utile (PN-30-A + heures + glissement ≤ 3 %).\n`
  );
}

/** Note « Cerveau PN30z » (§38) : réglage choisi, raison, classement des 10 réglages, erreurs du jour. Fictif seulement. */
function pn30zNote(): string {
  let st: ZState | undefined;
  try {
    st = JSON.parse(read(join(V4, 'pn30z-cerveau.json')) || 'null') as ZState | undefined;
  } catch {
    st = undefined;
  }
  const recs = readRecords(join(V4, 'pn30z-bras.jsonl'));
  const f = (x: number) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(1).replace('.', ',')}`;
  const arm = st?.arm ?? PNZ.startArm;
  const ref = zTargets(PNZ.sigmaRef, arm);
  const table = (st?.last?.table ?? ARMS.map((a) => ({ arm: a, n: 0, mean: 0 })))
    .map((r) => `| ${r.arm === arm ? '**' + r.arm + '** ◀' : r.arm} | ${r.n} | ${f(r.mean)} % |`)
    .join('\n');
  const mine = recs.filter((r) => r.arms[r.chosen] !== undefined);
  const kinds = new Map<string, number>();
  for (const r of mine) kinds.set(r.exits[r.chosen] ?? '?', (kinds.get(r.exits[r.chosen] ?? '?') ?? 0) + 1);
  const days = [...new Set(mine.map((r) => r.day))].sort().reverse().slice(0, 10);
  const perDay = days.map((d) => {
    const xs = mine.filter((r) => r.day === d);
    const m = xs.reduce((a, r) => a + r.arms[r.chosen]!, 0) / xs.length;
    const rugs = xs.filter((r) => r.exits[r.chosen] === 'rug').length;
    return `| ${d.slice(8)}/${d.slice(5, 7)} | ${xs.length} | ${f(m)} % | ${rugs} |`;
  });
  const last = [...mine].reverse().slice(0, 15).map((r) => {
    const best = ARMS.reduce((b, a) => ((r.arms[a] ?? -1e9) > (r.arms[b] ?? -1e9) ? a : b), ARMS[0]!);
    return `| ${parisTime(r.at)} | ${r.pool.slice(0, 6)} | ${r.sigma.toFixed(2).replace('.', ',')} | ${r.exits[r.chosen]} | ${f(r.arms[r.chosen]!)} % | ${best} (${f(r.arms[best]!)} %) |`;
  });
  const hist = (st?.history ?? []).map((h) => `- ${h.at.slice(0, 16).replace('T', ' ')} : ${h.from} → **${h.to}** — ${h.reason}`);
  return (
    fm({ tags: ['bot/strategie', 'bot/pn30z'] }) +
    generated +
    `# 🧠 Cerveau PN30z — argent fictif\n\n` +
    `> [!bot] Réglage en cours : **${arm}** depuis le ${(st?.since ?? '—').slice(0, 16).replace('T', ' ')}\n> À volatilité médiane : objectif +${Math.round((ref.tp - 1) * 100)} % net, stop −${Math.round((1 - ref.sl) * 100)} % net ; chaque token a les siens, selon sa propre volatilité.\n> Dernière décision : ${st?.last?.reason ?? 'pas encore de séance'}\n\n` +
    `Entrée PN-30. Le cerveau suit 10 réglages en parallèle sur chaque entrée (vente 2 s après la décision, comme un vrai ordre) et ne change que si un autre fait mieux de façon nette sur les 10 derniers jours : au moins ${PNZ.minTrades} entrées et ${PNZ.minDays} jours, +${PNZ.minGainPts} pt par trade, t ≥ ${PNZ.minT}, meilleur ${PNZ.minDayShare * 100} % des jours, un changement par jour au plus (PARAMETRES § 38).\n\n` +
    `## Classement des réglages (10 derniers jours)\n\n| Réglage (objectif × stop) | Entrées | Gain net moyen |\n|---|---|---|\n${table}\n\n` +
    `## Erreurs et sorties du réglage choisi\n\n${[...kinds].map(([k, n]) => `- ${k} : ${n}`).join('\n') || '_Aucune entrée pour l’instant._'}\n\n` +
    `## Par jour\n\n| Jour | Entrées | Gain net moyen | Rugs |\n|---|---|---|---|\n${perDay.join('\n')}\n\n` +
    `## 15 dernières entrées\n\n| Heure | Pool | Volatilité | Sortie | Gain | Meilleur réglage a posteriori |\n|---|---|---|---|---|---|\n${last.join('\n')}\n\n` +
    `## Changements de réglage\n\n${hist.join('\n') || '_Aucun pour l’instant._'}\n`
  );
}


function dashboard(d: ReturnType<typeof duel>): string {
  const sessions = files(LOGS, /^pumpswap-session-\d{8}-\d{4}\.txt$/).filter((f) => read(join(LOGS, f)).includes('reconnexions :'));
  const lastName = sessions.at(-1);
  const f = lastName ? sessionFacts(read(join(LOGS, lastName))) : {};
  const reco = Number(f['reconnexions'] ?? NaN);
  const coupures = Number(/(\d+) coupure/.exec(f['santeDuFlux'] ?? '')?.[1] ?? NaN);
  const helius = /(\d+) activation/.exec(f['secoursHelius'] ?? '')?.[1] ?? '?';
  const noFluxS = Number(/(\d+) s sans flux/.exec(f['santeDuFlux'] ?? '')?.[1] ?? NaN);
  const backupS = Number(/(\d+) s branché/.exec(f['secoursHelius'] ?? '')?.[1] ?? 0);
  const fluxSession = lastName ? `${lastName.slice(23, 25)}/${lastName.slice(21, 23)} ${lastName.slice(26, 28)}h${lastName.slice(28, 30)}` : undefined;
  const fluxOk = reco === 0 && coupures === 0;
  const badge = (ok: boolean | null, txt: string) => `<span class="bs-badge ${ok === null ? 'bs-warn' : ok ? 'bs-ok' : 'bs-ko'}">${txt}</span>`;
  const day = parisDay();
  const pfOf = (d: string) => {
    try {
      return JSON.parse(read(join(V4, `portefeuille-${d}.json`)) || 'null') as { realizedSol?: number } | null;
    } catch {
      return null;
    }
  };
  // juste après minuit, pas encore de fichier du jour : la veille, dite comme telle (07/12)
  const pfYesterday = new Date(Date.parse(`${day}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const pfToday = pfOf(day);
  const pf = pfToday ?? pfOf(pfYesterday);
  const pfWhen = pfToday || !pf ? "aujourd'hui" : `hier (${pfYesterday.slice(8)}/${pfYesterday.slice(5, 7)})`;
  const journal = (d: string) => read(join(LIVE, `journal-${d}.jsonl`)).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {}; } });
  const live = journal(day);
  const isSim = (r: Record<string, unknown>) => String(r.event).startsWith('simulation-');
  // juste après minuit, aucune simulation du jour encore : on prend celles de la veille (sinon « — » et ⚠️, 07/12)
  const yesterday = new Date(Date.parse(`${day}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const sims = live.some(isSim) ? live.filter(isSim) : journal(yesterday).filter(isSim);
  const simOk = sims.filter((r) => r.ok === true).length;
  const ex = (() => { try { return JSON.parse(f['exécution réelle'] ?? 'null') as { mode?: string; soldeSol?: number } | null; } catch { return null; } })();
  const lead = d.test.pnl - d.ref.pnl;
  // cartes (06/12)
  const rows = allRows();
  const fid = followedAccount();
  const cands = ranking(rows, Object.entries(SHORT), S26_FROM).sort((x, y) => y.ratio - x.ratio);
  const colors: Array<[string, string]> = [['PN-30', '#38BDF8'], ['PN-30-A', '#C4B5FD'], ['PN30z', '#34D399']];
  const since = rows.filter((r) => r.day >= S26_FROM);
  // Les résultats d'une heure n'arrivent qu'à sa fin : juste après minuit, aucune heure du jour n'est terminée et le
  // tableau affichait 0 trade (07/12, « le bot n'a rien décidé ») ; on montre alors la veille, en le disant.
  const fRows = rows.filter((r) => r.id === fid);
  const lastDay = fRows.some((r) => r.day === day) ? day : fRows.map((r) => r.day).filter((x) => x < day).sort().at(-1);
  const tf = fRows.filter((r) => r.day === lastDay);
  const when = lastDay === day || !lastDay ? "aujourd'hui" : `hier (${lastDay.slice(8)}/${lastDay.slice(5, 7)})`;
  const days = [...new Set(rows.filter((r) => r.id === fid).map((r) => r.day))].sort().slice(-7); // jours où le compte suivi existe
  const todayFiles = files(LOGS, new RegExp(`^pumpswap-session-${day.replace(/-/g, '')}-\\d{4}\\.txt$`));
  // Séances sans bilan ; celles d'avant le correctif du 06/12 19h31 (node --import tsx, cause prouvée) sont marquées corrigées
  const missed = todayFiles.slice(0, -1).filter((x) => !read(join(LOGS, x)).includes('sortie du processus')).map((x) => x.slice(17, 30));
  const noBilan = {
    open: missed.filter((k) => k >= BILAN_FIX.at).map((k) => `${k.slice(9, 11)}h`),
    fixed: missed.filter((k) => k < BILAN_FIX.at).map((k) => ({ hour: `${k.slice(9, 11)}h`, fix: BILAN_FIX.text })),
  };
  const lastStart = todayFiles.at(-1)?.slice(26, 30);
  const cards = dashboardHtml({
    stamp: STAMP,
    // mode de la séance EN COURS (dernier événement du journal du réel), sinon celui de la dernière séance finie (08/12 : le bandeau restait « fictif » la 1re heure du réel)
    liveMode: (live.at(-1)?.mode as string | undefined) ?? ex?.mode ?? '—',
    walletSol: undefined, // 12/12 : solde réel retiré d'Obsidian
    portfolioToday: pf?.realizedSol,
    portfolioWhen: pfWhen,
    sims: { ok: simOk, n: sims.length },
    flux: { ok: Number.isNaN(reco) ? null : fluxOk, reconnects: f['reconnexions'] ?? '?', lagMs: f['retardMedianFluxMs'] ?? '?', helius, cuts: Number.isNaN(coupures) ? undefined : coupures, noFluxS: Number.isNaN(noFluxS) ? undefined : noFluxS, backupS, session: fluxSession },
    lastSession: lastStart ? `${day.slice(8, 10)}/${day.slice(5, 7)} ${lastStart.slice(0, 2)}h${lastStart.slice(2)}` : '—',
    noBilan,
    followed: { id: fid, name: SHORT[fid] ?? fid },
    todayFollowed: { pnl: tf.reduce((a, r) => a + r.pnlSol, 0), trades: tf.reduce((a, r) => a + r.trades, 0), wins: tf.reduce((a, r) => a + (r.wins ?? 0), 0), rugs: tf.reduce((a, r) => a + r.rugs, 0), sessions: tf.length, when },
    candidates: cands,
    charts: colors.map(([id, color]) => {
      const rs = since.filter((r) => r.id === id);
      let c = 0;
      return { name: SHORT[id] ?? id, color, total: rs.reduce((a, r) => a + r.pnlSol, 0), trades: rs.reduce((a, r) => a + r.trades, 0), rugs: rs.reduce((a, r) => a + r.rugs, 0), hours: rs.length, values: rs.map((r) => (c += r.pnlSol)) };
    }),
    // 10/12 soir : gain de l'ombre (positions simulées, prix lus sur la blockchain), vente par vente
    ombre: (() => {
      const vs = files(LIVE, /^journal-\d{4}-\d{2}-\d{2}\.jsonl$/)
        .map((f) => f.slice(8, 18))
        .filter((x) => x >= S26_FROM)
        .sort()
        .flatMap((x) => journal(x).filter((r) => r.event === 'ombre-vente' && typeof r.pnlSol === 'number'));
      let c = 0;
      const pnl = vs.map((r) => r.pnlSol as number);
      return { total: pnl.reduce((a, b) => a + b, 0), trades: pnl.length, gagnes: pnl.filter((x) => x > 0).length, stake: liveNum('LIVE_SOL_PER_TRADE', 0.05), values: pnl.map((x) => (c += x)) };
    })(),
    calendar: heatmap(rows, fid, days),
    events: [
      { when: 'Ven 11/12 0h', what: 'prix corrigés (réserve virtuelle des pools) ; PN-30-B retirée' },
      { when: 'Ven 11/12 1h', what: 'PN30z ajoutée en fictif : objectif et stop par token, cerveau qui choisit seul son réglage' },
      { when: 'Mar 15/12', what: 'réel PN-30-A REPOUSSÉ (14/12, §43 : −4 %/trade au test 11-13/12) ; alarme retirée' },
    ],
    // 12/12 : plus de bloc « réel » sur le tableau de bord (demande de l'utilisateur)
  });
  lastCards = cards;
  return (
    fm({ tags: ['bot/tableau-de-bord'], cssclasses: ['bs-dash'], maj: STAMP }) +
    `# 📊 Tableau de bord\n\n${navMarkdown('Bot Solana')}\n${cards}\n\n` +
    `## Détails\n\n` +
    `> [!bot] Flux de données — dernière séance (${lastName?.slice(17, 30) ?? '—'})\n` +
    `> ${badge(Number.isNaN(reco) ? null : fluxOk, fluxOk ? '🟢 gRPC Chainstack propre' : '🟠 flux à surveiller')} · reconnexions **${f['reconnexions'] ?? '?'}** · retard médian **${f['retardMedianFluxMs'] ?? '?'} ms** · secours Helius : **${helius}** activation(s)\n` +
    `> ${f['santeDuFlux'] ?? '_bilan de séance introuvable_'}\n\n` +
    `### Duel C+vendeurs contre G4 (${d.sessions} séance(s), verdict à 30)\n\n| Compte | Gain | Trades | %/trade | Rugs | Pire séance |\n|---|---|---|---|---|---|\n` +
    `| C+vendeurs | ${signed(d.ref.pnl)} | ${d.ref.trades} | ${d.ref.pctPerTrade.toFixed(2)} | ${d.ref.rugs} | ${signed(d.ref.worst)} |\n` +
    `| G4 | ${signed(d.test.pnl)} | ${d.test.trades} | ${d.test.pctPerTrade.toFixed(2)} | ${d.test.rugs} | ${signed(d.test.worst)} |\n\n` +
    `Écart G4 − C+vendeurs : ${signed(lead)} · critères remplis : **${d.criteria.filter((c) => c.ok).length} / ${d.criteria.length}** · [[Duel G4|détail]]\n\n` +
    `## Accès rapides\n\n| | |\n|---|---|\n| 🧭 [[Architecture]] | 📊 [[Tableau de bord]] |\n| ⚙️ [[Paramètres]] | 📓 [[Journal]] |\n| ✅ [[Verdicts]] | ⏰ [[Horaires]] · 🇺🇸 [[Jours US]] · 🛡️ [[GARDE]] |\n`
  );
}

/**
 * Copie du tableau de bord dans le Cerveau (06/12, demande de l'utilisateur) : mêmes cartes, liens vers les notes du
 * Cerveau (pour que la note soit au centre de son graphe), extrait CSS « bot-solana-tableau » installé et activé une
 * fois. Aucune autre note du Cerveau n'est touchée. Sans le coffre (autre machine) : rien.
 */
function cerveauCopy(): void {
  if (!existsSync(join(CERVEAU, '.obsidian')) || !lastCards) return;
  const hubs = ['🏠 Accueil', 'Chiffres clés', 'Prochaines étapes', 'MOC Stratégies', 'MOC Journées', 'MOC Leçons', 'MOC Bugs', 'MOC Infrastructure', 'MOC Méthode']
    .filter((n) => existsSync(join(CERVEAU, '00 Accueil', `${n}.md`)))
    .map((n) => `[[${n}]]`);
  writeIfChanged(
    CERVEAU_NOTE,
    `---\ncssclasses:\n  - bs-dash\ntags:\n  - tableau-de-bord\n---\n# 📊 Tableau de bord du bot\n\n${lastCards}\n\n` +
      `> [!info] Copie automatique du tableau de bord du coffre « Obsidian Vault / Bot Solana », mise à jour chaque heure — ne pas la modifier ici.\n> Dans le Cerveau : ${hubs.join(' · ')}\n`,
  );
  const dir = join(CERVEAU, '.obsidian', 'snippets');
  mkdirSync(dir, { recursive: true });
  const css = join(dir, 'bot-solana-tableau.css');
  const first = !existsSync(css);
  writeIfChanged(css, `/* Tableau de bord du bot — généré par src/tools/obsidian-sync.ts, réécrit chaque heure */\n${DASH_CSS}`);
  if (!first) return;
  const ap = join(CERVEAU, '.obsidian', 'appearance.json');
  try {
    const cfg = JSON.parse(readFileSync(ap, 'utf8')) as { enabledCssSnippets?: string[] };
    cfg.enabledCssSnippets = [...new Set([...(cfg.enabledCssSnippets ?? []), 'bot-solana-tableau'])];
    writeFileSync(ap, JSON.stringify(cfg, null, 2));
  } catch {
    /* réglage illisible : extrait à activer à la main */
  }
}

function main(): void {
  if (!existsSync(VAULT)) throw new Error(`coffre Obsidian introuvable : ${VAULT} (OBSIDIAN_VAULT)`);
  mkdirSync(ROOT, { recursive: true });
  installCss();
  if (!existsSync(NOTES)) {
    mkdirSync(NOTES, { recursive: true });
    writeFileSync(join(NOTES, 'Mes notes.md'), "# Mes notes\n\nTes notes personnelles sur le bot. Ce dossier n'est jamais modifié par le générateur.\n\n- Retour à l'[[Bot Solana/Accueil|accueil]]\n");
  }

  // Paramètres : une note par section
  const params = splitH2(read('PARAMETRES.md'));
  const paramLinks: string[] = [];
  params.forEach((s, i) => {
    const name = safeName(`P${String(i + 1).padStart(2, '0')} ${s.title}`);
    paramLinks.push(`- [[Paramètres/${name}|${s.title}]]`);
    write(`Paramètres/${name}.md`, fm({ tags: ['bot/parametres'], source: 'PARAMETRES.md' }) + generated + `# ${s.title}\n\n${s.body}\n\n---\n← [[Paramètres|Tous les paramètres]]\n`);
  });
  write('Paramètres.md', fm({ tags: ['bot/parametres'] }) + generated + `# Paramètres (${params.length} sections)\n\nRéglages, règles et décisions, dans l'ordre de PARAMETRES.md.\n\n${paramLinks.join('\n')}\n`);

  // Journal : une note par entrée, la plus récente en premier dans l'index
  const journal = splitH2(read('JOURNAL.md'));
  const jLinks: string[] = [];
  journal.forEach((s, i) => {
    const name = safeName(`J${String(i + 1).padStart(3, '0')} ${s.title}`);
    jLinks.push(`- [[Journal/${name}|${s.title}]]`);
    write(`Journal/${name}.md`, fm({ tags: ['bot/journal'], source: 'JOURNAL.md' }) + generated + `# ${s.title}\n\n${s.body}\n\n---\n← [[Journal|Tout le journal]]\n`);
  });
  write('Journal.md', fm({ tags: ['bot/journal'] }) + generated + `# Journal du projet (${journal.length} entrées, plus récentes en haut)\n\n${jLinks.reverse().join('\n')}\n`);

  // Verdicts, horaires, jours de New York, GARDE
  const sections: Array<[string, string, RegExp]> = [
    ['Verdicts', 'Verdict v4 (10 critères pré-enregistrés)', /^verdict-\d{4}-\d{2}-\d{2}\.md$/],
    ['Horaires', 'Bilan horaire et calendrier adaptatif', /^horaires-\d{4}-\d{2}-\d{2}\.md$/],
    ['Jours US', 'Bilan par jour de New York', /^jours-us-\d{4}-\d{2}-\d{2}\.md$/],
    ['GARDE', 'Modules GARDE (observation)', /^garde-bilan.*\.md$/],
  ];
  const latest: Record<string, string> = {};
  for (const [dir, label, re] of sections) {
    const list = files(V4, re);
    const links: string[] = [];
    for (const f of list) {
      const name = basename(f, '.md');
      links.push(`- [[${dir}/${name}|${name}]]`);
      write(`${dir}/${name}.md`, fm({ tags: [`bot/${dir.toLowerCase().replace(/\s/g, '-')}`], date: name.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? '' }) + generated + read(join(V4, f)));
    }
    if (list.length) latest[dir] = `${dir}/${basename(list.at(-1)!, '.md')}`;
    write(`${dir}.md`, fm({ tags: ['bot/bilans'] }) + generated + `# ${label}\n\n${list.length ? links.reverse().join('\n') : '_Aucun pour l’instant._'}\n`);
  }

  // 12/12 : notes du réel retirées d'Obsidian à la demande de l'utilisateur (Réel/, Test réel, Exécution réelle)
  write('Comptes du bot.md', comptesNote());
  write('Cerveau PN30z.md', pn30zNote());
  write('Tranches horaires.md', tranchesNote());
  // Architecture (docs/ARCHITECTURE.md si présent, sinon README)
  write('Architecture.md', fm({ tags: ['bot/architecture'] }) + generated + (read('docs/ARCHITECTURE.md') || read('README.md')));
  if (existsSync('GARDE.md')) write('GARDE - méthode.md', fm({ tags: ['bot/garde'] }) + generated + read('GARDE.md'));

  // Accueil
  const embed = (k: string) => (latest[k] ? `![[${latest[k]}]]` : '_Pas encore de bilan._');
  const lastVerdictDate = latest.Verdicts?.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? '—';
  // Duel C+vendeurs contre G4 (compte test du 03/12, PARAMETRES section 24)
  const d = duel(loadRows(V4));
  write('Duel G4.md', fm({ tags: ['bot/duel'] }) + generated + duelMarkdown(d));
  write('Tableau de bord.md', dashboard(d));
  cerveauCopy();
  write(
    'Accueil.md',
    fm({ tags: ['bot/accueil'] }) +
      generated +
      `# Bot Solana — accueil\n\n> [!bot] [[Tableau de bord]] — l'état du bot en un coup d'œil (mis à jour chaque heure)\n> [!bot] ⭐ [[Comptes du bot]] — les comptes gardés (PN-30-A, PN-30-A-H, LPB) et ceux retirés le 15/12\n\nBot de trading de memecoins Solana (PumpSwap). Fonctionne 24 h/24 en argent fictif.\n\n` +
      `## Carte du projet\n\n- [[Architecture]] — comment le bot est construit\n- [[Paramètres]] — toutes les règles et réglages (${params.length} sections)\n- [[Journal]] — toutes les décisions, dans l'ordre (${journal.length} entrées)\n- [[Verdicts]] — les 10 critères de validation, jour par jour\n- [[Tranches horaires]] — 🕗 faut-il arrêter de trader entre 20h et 24h ? (suivi fixé d'avance)\n- [[Horaires]] · [[Jours US]]\n- Archives (comptes retirés le 15/12) : [[Duel G4]] · [[Cerveau PN30z]] · [[GARDE]]${existsSync('GARDE.md') ? ' · [[GARDE - méthode]]' : ''}\n- [[Bot Solana - Notes/Mes notes|Mes notes]] — à toi\n\n` +
      `## Dernier verdict (${lastVerdictDate})\n\n${embed('Verdicts')}\n`,
  );
  const removed = prune(ROOT, written);
  const n = (dir: string): number => readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.md') && statSync(join(dir, String(f))).isFile()).length;
  console.log(`Obsidian : ${n(ROOT)} notes dans ${ROOT} (${changed} réécrite(s), ${removed} supprimée(s))`);
}

if (process.argv[1]?.endsWith('obsidian-sync.ts')) main();
