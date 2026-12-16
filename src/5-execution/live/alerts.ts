/**
 * Alertes Telegram de l'exécution réelle, lues dans le journal du LiveTrader. Actives en réel ; en ombre seulement
 * avec LIVE_TELEGRAM=on. Jamais en rejeu. Le texte ne contient ni clé ni adresse de wallet.
 *
 * 08/12 (demande de l'utilisateur : « le plus court possible, surtout des emojis, juste à vérifier » ; avis Gemini et
 * ChatGPT) :
 *  - 1re ligne = verdict + montant (aperçu de la notification) ; 2 à 3 lignes en tout ;
 *  - un emoji par information : 🔢 n° du trade · ⏱️ durée · 📊 résultat du jour · 📈 graphique · 🧾 transaction ;
 *  - raisons de vente : 1 emoji + 2-3 mots ; la limite de perte n'apparaît que quand elle approche (≥ 75 %) ;
 *  - problèmes : 🟢 info · 🟠 le bot gère · 🔴 pause ou action · ⏸️ arrêt manuel ; « 👉 » SEULEMENT s'il y a quelque
 *    chose à faire ; 🔁 / ⏰ = ce que le bot fait tout seul ;
 *  - SOL seulement (pas d'euros) ; « rug » jamais affirmé (perte ≥ 90 % = « rug suspecté »).
 */
const esc = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').slice(0, 300);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
/** Nombre à la française : 0,0516 ; signe + ou − si demandé. */
function fr(v: number, d: number, signed = false): string {
  const s = Math.abs(v).toFixed(d).replace('.', ',');
  const zero = Number(s.replace(',', '.')) === 0;
  return (v < 0 && !zero ? '−' : signed && v > 0 && !zero ? '+' : '') + s;
}
const sol = (v: unknown, signed = false): string => (num(v) === undefined ? '?' : `${fr(num(v)!, 4, signed)} SOL`);
/** Durée courte : « 45 s », « 2:31 ». */
function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
const tag = (row: Record<string, unknown>): string => (row.mode === 'reel' ? '' : ' · 👻 test');
function links(row: Record<string, unknown>): string[] {
  const l: string[] = [];
  if (typeof row.mint === 'string') l.push(`<a href="https://dexscreener.com/solana/${esc(row.mint)}">📈</a>`);
  if (typeof row.sig === 'string') l.push(`<a href="https://solscan.io/tx/${esc(row.sig)}">🧾</a>`);
  return l;
}
/** « 📊 jour −0,31 » ; « ⚠️ max −0,40 » ajouté seulement quand la perte du jour atteint 75 % de la limite. */
function today(row: Record<string, unknown>): string | undefined {
  const j = num(row.jour);
  if (j === undefined) return undefined;
  const cap = num(row.plafond);
  const near = cap !== undefined && cap > 0 && -j >= 0.75 * cap;
  return `📊 jour ${fr(j, 2, true)}${near ? ` ⚠️ max −${fr(cap!, 2)}` : ''}`;
}
/** Dernière ligne : bilan du jour et liens, sur une seule ligne. */
const foot = (row: Record<string, unknown>, ...extra: Array<string | undefined>): string => [...extra, today(row), ...links(row)].filter(Boolean).join(' · ');
type Level = '🟢' | '🟠' | '🔴' | '⏸️';
/** Problème : « niveau TITRE · précision », puis ce que fait le bot (🔁/⏰) et, si besoin, 👉 ce qu'il faut faire. */
function problem(level: Level, title: string, row: Record<string, unknown>, lines: Array<string | undefined> = [], detail?: unknown): string {
  return [`${level} <b>${title}</b>${tag(row)}`, ...lines, ...(detail ? [`<i>${esc(detail)}</i>`] : []), foot({ ...row, jour: undefined })].filter(Boolean).join('\n');
}

/** Raison de vente : 1 emoji + 2-3 mots (raisons de la sortie G4 et des autres sorties). */
export function sellReasonText(reason: unknown): string {
  const r = String(reason ?? '');
  if (r.includes('point mort')) return '🛟 point mort';
  if (r.startsWith('SL') || r.startsWith('stop')) return '🛑 stop-loss';
  if (r === 'fenêtre de rug') return '⏳ pas assez monté';
  if (r.startsWith('trailing')) return '🔒 gain sécurisé';
  if (r.startsWith('TP') || r.startsWith('palier')) return '🎯 objectif atteint';
  if (r.startsWith('durée max')) return '⏱️ temps max';
  if (r === 'flux vendeur' || r === 'grosse vente') return '🏃 vendeurs en masse';
  if (r === 'stagnation') return '😴 ne monte pas';
  if (/fin de (séance|session)/.test(r)) return "🔚 fin d'heure";
  if (/STOP|urgence/i.test(r)) return '✋ STOP manuel';
  return esc(r) || '❓';
}

/** Texte HTML de l'alerte, ou null si l'événement ne mérite pas de message. */
export function liveAlertText(row: Record<string, unknown>): string | null {
  const mode = row.mode === 'reel' ? '💶 RÉEL' : '👻 OMBRE';
  const e = String(row.event ?? '');
  switch (e) {
    case 'demarrage': {
      // Signe de vie horaire (06/12) : pas de message à l'heure pleine = bot arrêté ou Mac éteint.
      const g = (row.guard ?? {}) as { day?: unknown; realizedSol?: unknown; halted?: unknown };
      const day = typeof g.day === 'string' ? `${g.day.slice(8, 10)}/${g.day.slice(5, 7)}` : '?';
      const halted = typeof g.halted === 'string' ? `\n🛑 achats arrêtés : ${esc(g.halted)}` : '';
      return `${mode} — ❤️ en marche : solde ${sol(row.soldeSol)}, résultat du ${day} ${sol(g.realizedSol, true)}, ${row.positionsReprises ?? 0} trade(s) repris, Jito ${row.jito ? 'oui' : 'NON'}${halted}\n(prochain message à l'heure pleine ; s'il ne vient pas, le bot est arrêté)`;
    }
    case 'achat':
    case 'achat-retrouve': {
      const n = num(row.enCours);
      const max = num(row.max);
      return [
        `🟢 <b>ACHAT ${sol(row.solIn)}</b>${e === 'achat-retrouve' ? ' · 🔄 retrouvé au redémarrage' : ''}${tag(row)}`,
        foot(row, n !== undefined ? `🔢 trade ${n}${max !== undefined ? `/${max}` : ''}` : undefined),
      ].join('\n');
    }
    case 'vente-totale': {
      const pnl = num(row.pnlSol);
      const inn = num(row.solIn);
      const pct = pnl !== undefined && inn ? (pnl / inn) * 100 : undefined;
      const pctTxt = pct !== undefined ? ` (${fr(Math.max(-100, pct), 1, true)} %)` : '';
      const crash = pct !== undefined && pct <= -90;
      const d = num(row.dureeMs);
      const head = `${crash ? '💀' : pnl !== undefined && pnl > 0 ? '✅' : '❌'} <b>${sol(pnl, true)}</b>${pctTxt}${crash ? ' · rug suspecté' : ''}${d !== undefined ? ` · ⏱️ ${dur(d)}` : ''}${tag(row)}`;
      return [head, sellReasonText(row.reason), foot(row)].filter(Boolean).join('\n');
    }
    case 'ombre-vente': {
      // 10/12 soir : une notification par vente de l'ombre (rien d'envoyé sur la blockchain ; prix calculé sur le pool réel)
      const pnl = num(row.pnlSol);
      const pct = num(row.pnlPct);
      const crash = pct !== undefined && pct <= -90;
      const d = num(row.dureeMs);
      const j = num(row.ombreJour);
      const n = num(row.ombreTrades);
      const g = num(row.ombreGagnes);
      return [
        `👻 ${crash ? '💀' : pnl !== undefined && pnl > 0 ? '✅' : '❌'} <b>OMBRE ${sol(pnl, true)}</b>${pct !== undefined ? ` (${fr(Math.max(-100, pct), 1, true)} %)` : ''}${crash ? ' · rug suspecté' : ''}${d !== undefined ? ` · ⏱️ ${dur(d)}` : ''}`,
        `${sellReasonText(row.reason)} · mise ${sol(row.solIn)}`,
        [j !== undefined ? `📊 ombre jour ${fr(j, 4, true)} SOL` : undefined, n !== undefined ? `${n} trade${n > 1 ? 's' : ''}${g !== undefined ? `, ${g} gagné${g > 1 ? 's' : ''}` : ''}` : undefined, ...links(row)].filter(Boolean).join(' · '),
      ].join('\n');
    }
    case 'vente-partielle':
      return [`💰 <b>VENTE PARTIELLE ${sol(row.solOut)}</b>${tag(row)}`, foot(row, sellReasonText(row.reason))].join('\n');
    case 'vente-impossible': {
      const n = num(row.echecsDeVente) ?? 0;
      const wait = num(row.reessaiDansMs);
      return problem(n >= 3 ? '🔴' : '🟠', `VENTE BLOQUÉE · essai ${n}`, row, [
        `🔁 nouvel essai auto${wait !== undefined ? ` dans ${dur(wait)}` : ''}`,
        n >= 3 ? '👉 si ça dure > 30 min : regarde 📈' : undefined,
      ]);
    }
    case 'echec-achat':
      return problem('🟠', 'ACHAT RATÉ · frais seuls ≈ 0,0001', row, [num(row.erreursDeSuite) !== undefined ? `🔁 échec ${row.erreursDeSuite}/3 avant pause` : undefined]);
    case 'echec-vente':
      return problem('🟠', 'VENTE RATÉE', row, ['🔁 nouvel essai auto']);
    case 'achats-coupes':
      return problem('🔴', 'PAUSE · erreurs de suite', row, ['⏰ reprise auto dans 30 min', '👉 si ça revient souvent : préviens Claude']);
    case 'achats-repris':
      return problem('🟢', 'REPRISE · achats relancés', row);
    case 'erreur':
      return problem('🟠', 'ERREUR PROGRAMME · le bot continue', row, ['👉 si ça revient souvent : préviens Claude'], row.err);
    case 'jito-indisponible':
      return problem('🟢', 'JITO INDISPONIBLE · envoi normal', row);
    case 'envoi-incertain-achat':
    case 'envoi-incertain-vente':
      return problem('🟢', 'ENVOI INCERTAIN', row, ['🔍 vérification sur la blockchain']);
    case 'achat-en-vol-abandonne':
    case 'achat-en-vol-sans-token':
    case 'achat-en-vol-illisible':
      return problem('🟠', 'ACHAT INCERTAIN · redémarrage', row, ['👉 ouvre 🧾 : si réussi, le token est dans le wallet']);
    case 'arret': {
      // Bilan de l'heure (07/12, texte proposé par Gemini).
      const st = (row.stats ?? {}) as { buys?: number; sells?: number; failed?: number; simulated?: number };
      const r = (row.resume ?? {}) as { compte?: unknown; trades?: unknown; gagnes?: unknown; pnlSol?: unknown };
      const n = (v: unknown) => (typeof v === 'number' ? v : 0);
      const fict = row.resume
        ? `\n${esc(r.compte)} (fictif) : ${n(r.trades)} trade(s), ${n(r.gagnes)} gagné(s), ${typeof r.pnlSol === 'number' ? `${fr(r.pnlSol, 2, true)} SOL` : '?'}`
        : '';
      const exec = row.mode === 'reel' ? `${n(st.buys)} achat(s), ${n(st.sells)} vente(s) réels` : `${Math.ceil(n(st.simulated) / 2)} achat(s)/vente(s) simulés`;
      const why = row.raison && row.raison !== 'fin de séance' ? ` (${esc(row.raison)})` : '';
      return `${mode} — 📊 bilan de l'heure${why}${fict}\nexécution : ${exec}, ${n(st.failed)} échec(s), ${row.positionsRestantes ?? 0} trade(s) restant(s) · réel du jour ${sol(row.perteDuJour, true)}`;
    }
    default:
      return null;
  }
}

/**
 * Refus d'achat qui ARRÊTENT le réel (STOP, perte max du jour, erreurs, solde) : un message court par type, ou null
 * pour les refus ordinaires (déjà en position, pool non coté en SOL…). `key` sert à n'envoyer chaque type qu'une fois.
 */
export function refusalAlert(row: Record<string, unknown>): { key: string; text: string } | null {
  const why = String(row.raison ?? '');
  const r = { mode: row.mode };
  if (/maximum|mayhem|pool sans SOL|non coté en SOL|déjà en position|loyer caché|illisibles|fin de séance/.test(why)) return null;
  if (/STOP|arrêt d'urgence/.test(why)) return { key: 'stop', text: problem('⏸️', 'PAUSE · ✋ STOP manuel', r, ['💰 ventes seulement', '👉 pour reprendre : supprime logs/live/STOP']) };
  if (/perte (du jour|possible)/.test(why)) return { key: 'perte', text: problem('🔴', 'PAUSE · perte max du jour', r, ['💰 ventes seulement · ⏰ reprise auto à 00h']) };
  if (/erreurs? d'exécution|achats arrêtés/.test(why)) return { key: 'erreurs', text: problem('🔴', 'PAUSE · erreurs de suite', r, ['⏰ reprise auto dans 30 min']) };
  if (/solde/.test(why)) return { key: 'solde', text: problem('🔴', 'SOLDE TROP BAS', r, ['👉 recharge le wallet du bot']) };
  return { key: why.slice(0, 40), text: problem('🟠', 'ACHAT REFUSÉ', r, [], why) };
}

/** Alertes du Mac et du flux de données, au même format que les problèmes du réel (08/12). */
export type SystemAlert =
  | { kind: 'seance-sans-bilan'; seance: string }
  | { kind: 'flux-retard'; n: number }
  | { kind: 'flux-coupe'; secondes: number }
  | { kind: 'flux-retabli'; secondes: number }
  | { kind: 'alimentation'; level: 'secteur' | 'batterie' | 'critique'; pct: number | null; criticalPct: number }
  | { kind: 'disque'; libreGo: number };

export function systemAlertText(a: SystemAlert, mode: unknown): string {
  const r = { mode };
  switch (a.kind) {
    case 'seance-sans-bilan':
      return problem('🟠', `SÉANCE COUPÉE · ${esc(a.seance)}`, r, ['👉 si le Mac n’a pas redémarré : préviens Claude']);
    case 'flux-retard':
      return problem('🟠', 'DONNÉES EN RETARD', r, [`🔁 reconnecté (n° ${a.n}) · pas d'achat tant que > 10 s`]);
    case 'flux-coupe':
      return problem('🔴', `PAS DE DONNÉES · ${a.secondes} s`, r, ["⏸️ pas d'achat", '👉 vérifie internet du Mac']);
    case 'flux-retabli':
      return problem('🟢', `DONNÉES OK · coupure de ${a.secondes} s`, r);
    case 'alimentation': {
      const pct = a.pct === null ? '' : ` ${a.pct} %`;
      if (a.level === 'secteur') return problem('🟢', `MAC SUR SECTEUR${pct} · achats relancés`, r);
      if (a.level === 'batterie') return problem('🔴', `MAC SUR BATTERIE${pct}`, r, [`⏸️ pas d'achat · tout vendu à ${a.criticalPct} %`, '👉 rebranche le chargeur']);
      return problem('🔴', `BATTERIE CRITIQUE${pct} · tout vendu`, r, ['👉 rebranche le chargeur vite']);
    }
    case 'disque':
      return problem(a.libreGo < 8 ? '🔴' : '🟠', `DISQUE PRESQUE PLEIN · ${a.libreGo} Go libres`, r, ['👉 préviens Claude (journaux à compresser ou déplacer)']);
  }
}
