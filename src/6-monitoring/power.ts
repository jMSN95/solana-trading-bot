/**
 * Garde d'alimentation (04/12) : le 04/12 à 06h10, le Mac (débranché) s'est éteint batterie vide, bot arrêté 6 h sans
 * alerte. Lit `pmset -g batt` (macOS) : sur batterie ⇒ alerte et nouveaux achats réels refusés ; batterie ≤ seuil
 * critique ⇒ positions réelles vendues avant l'extinction ; retour sur secteur ⇒ achats réautorisés.
 */
import { execFile } from 'node:child_process';

export type PowerLevel = 'secteur' | 'batterie' | 'critique';
export interface PowerState {
  onBattery: boolean;
  pct: number | null;
}

/** Sortie de `pmset -g batt` → état, ou null si illisible. */
export function parsePmset(out: string): PowerState | null {
  const src = /Now drawing from '([^']+)'/.exec(out)?.[1];
  if (!src) return null;
  const pct = /(\d{1,3})%/.exec(out)?.[1];
  return { onBattery: /battery/i.test(src), pct: pct === undefined ? null : Number(pct) };
}

export function powerLevel(s: PowerState, criticalPct: number): PowerLevel {
  if (!s.onBattery) return 'secteur';
  return s.pct !== null && s.pct <= criticalPct ? 'critique' : 'batterie';
}

/** État actuel (macOS seulement ; null ailleurs ou en cas d'échec). */
export function readPower(): Promise<PowerState | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('/usr/bin/pmset', ['-g', 'batt'], { timeout: 5000 }, (err, stdout) => resolve(err ? null : parsePmset(String(stdout))));
  });
}

export function powerText(level: PowerLevel, s: PowerState, criticalPct: number): string {
  const pct = s.pct === null ? '' : ` (${s.pct} %)`;
  if (level === 'secteur') return `🔌 Mac de nouveau sur secteur${pct} : achats réautorisés`;
  if (level === 'batterie') return `🔋 MAC SUR BATTERIE${pct} : nouveaux achats réels refusés, ventes maintenues. Rebranche le chargeur (vente de tout à ${criticalPct} %).`;
  return `🪫 BATTERIE CRITIQUE${pct} : positions réelles vendues, plus aucun achat. Rebranche le chargeur tout de suite.`;
}
