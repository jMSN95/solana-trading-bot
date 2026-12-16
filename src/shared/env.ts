/** Variables d'environnement typées : une valeur invalide arrête le bot au démarrage. */

function raw(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v === undefined || v === '' ? undefined : v;
}

export const env = {
  load(path = '.env'): void {
    try {
      process.loadEnvFile(path);
    } catch {
      /* pas de .env : valeurs par défaut */
    }
  },

  str(name: string, def = ''): string {
    return raw(name) ?? def;
  },

  num(name: string, def: number): number {
    const v = raw(name);
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${name} invalide : "${v}" n'est pas un nombre`);
    return n;
  },

  bool(name: string, def: boolean): boolean {
    const v = raw(name)?.toLowerCase();
    if (v === undefined) return def;
    if (['1', 'true', 'yes', 'oui', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'non', 'off'].includes(v)) return false;
    throw new Error(`${name} invalide : "${v}" n'est pas un booléen`);
  },

  list(name: string): string[] {
    return (raw(name) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  },

  oneOf<T extends string>(name: string, allowed: readonly T[], def: T): T {
    const v = (raw(name) ?? def) as T;
    if (!allowed.includes(v)) throw new Error(`${name} invalide : "${v}" (attendu : ${allowed.join(' | ')})`);
    return v;
  },
};
