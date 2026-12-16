/**
 * Suivi par tranche de 4 heures (heure de Paris), PARAMETRES section 39 (11/12, pré-enregistré). LECTURE SEULE.
 *
 * Origine : rejeu corrigé 03-10/12, PN-30-A : 20h-24h seule tranche négative dans les deux moitiés (−10,7 / −1,0 %/SOL,
 * 57 trades) ; heure par heure, rien ne dépasse le hasard. Règle fixée avant les nouvelles données : à partir du 11/12,
 * la tranche 20h-24h de PN-30-A est coupée seulement si, après ≥ 28 jours ET ≥ 150 trades dans la tranche, elle est
 * négative ET le reste de la journée positif. Sinon elle est gardée. Aucune coupure automatique : la décision est
 * proposée à l'utilisateur.
 */
export const TRANCHE_RULE = { from: '2026-12-11', account: 'PN-30-A', watched: 5, minDays: 28, minTrades: 150 } as const;

export interface TradeRow {
  account: string;
  session: string;
  pnlSol: number;
  solIn: number;
}

export interface TrancheStat {
  label: string;
  n: number;
  pnlSol: number;
  pct: number;
}

/** Heure de Paris de la séance (« 2026-12-10 session 23h00 » → 23), jour (« 2026-12-10 »). Pure. */
export function sessionSlot(session: string): { day: string; hour: number } | undefined {
  const m = /^(\d{4}-\d{2}-\d{2}) session (\d{2})h/.exec(session);
  return m ? { day: m[1]!, hour: Number(m[2]) } : undefined;
}

const stat = (label: string, rs: TradeRow[]): TrancheStat => {
  const pnl = rs.reduce((a, r) => a + r.pnlSol, 0);
  const sol = rs.reduce((a, r) => a + r.solIn, 0);
  return { label, n: rs.length, pnlSol: pnl, pct: sol > 0 ? (100 * pnl) / sol : 0 };
};

/** Statistiques par tranche (6 × 4 h) d'un compte, depuis `from`, et état de la règle. Pure. */
export function tranches(rows: readonly TradeRow[], account: string, from: string, today: string) {
  const rs = rows.filter((r) => r.account === account && (sessionSlot(r.session)?.day ?? '') >= from);
  const by = Array.from({ length: 6 }, (_, b) => stat(`${String(4 * b).padStart(2, '0')}h-${String(4 * b + 4).padStart(2, '0')}h`, rs.filter((r) => Math.floor(sessionSlot(r.session)!.hour / 4) === b)));
  const days = Math.max(0, Math.round((Date.parse(today) - Date.parse(from)) / 86_400_000));
  const w = by[TRANCHE_RULE.watched]!;
  const rest = stat('reste', rs.filter((r) => Math.floor(sessionSlot(r.session)!.hour / 4) !== TRANCHE_RULE.watched));
  const ready = days >= TRANCHE_RULE.minDays && w.n >= TRANCHE_RULE.minTrades;
  const verdict: 'en cours' | 'couper 20h-24h' | 'garder 20h-24h' = !ready ? 'en cours' : w.pct < 0 && rest.pct > 0 ? 'couper 20h-24h' : 'garder 20h-24h';
  return { by, watched: w, rest, days, verdict };
}
