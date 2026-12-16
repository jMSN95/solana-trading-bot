/**
 * Comparaison des flux PumpSwap : flux public (WS_ENDPOINTS) contre Helius, branchés EN MÊME TEMPS, sur la même
 * période. Lecture seule, aucune transaction. Les données brutes des deux sources sont GARDÉES.
 *
 *   FC_SECONDS=120 npx tsx src/feed-compare.ts
 *
 * Mesures : swaps et signatures reçus par chaque source, part des swaps Helius vus par le flux public, retard
 * (réception − heure du bloc) médian et p90, avance d'une source sur l'autre pour les mêmes signatures, trous
 * > 5 s par source, couverture par pool (20 pools les plus actifs). Crédits Helius comptés dans le même fichier
 * que le secours (logs/helius-usage-AAAAMMJJ.jsonl) ; refus si le plafond du jour serait dépassé.
 * Les adresses des flux ne sont jamais affichées (la clé Helius est dans l'URL).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { heliusGovernor } from './1-data/logs-feed';
import { decodeSwap, PUMPSWAP_PROGRAM } from './2-parser/pumpswap';
import { wsBackupEndpoints, wsEndpoints } from './shared/endpoints';
import { env } from './shared/env';

env.load();
const SECONDS = env.num('FC_SECONDS', 120);
const OUT = env.str('FC_DIR', 'logs/feed-compare');
/** Débit Helius mesuré le 25/11 : ~3,9 Mo/s ≈ 78 crédits/s. */
const EST_CREDITS = Math.round(SECONDS * 78);
const CAP = env.num('HELIUS_DAILY_CREDITS', 33_000);

interface Rec {
  sig: string;
  slot: number;
  recv: number;
  chainTs: number;
  pool: string;
}

const pct = (x: number[], q: number) => {
  const s = [...x].sort((a, b) => a - b);
  return s.length ? (s[Math.min(s.length - 1, Math.floor(q * s.length))] as number) : Number.NaN;
};

async function main(): Promise<void> {
  const pub = wsEndpoints().filter((u) => !u.includes('helius'));
  const hel = wsBackupEndpoints()[0] ?? wsEndpoints().find((u) => u.includes('helius'));
  if (!pub.length || !hel) {
    console.error('Il faut au moins un flux public (WS_ENDPOINTS) et une clé Helius (HELIUS_API_KEY) dans .env.');
    process.exit(1);
  }
  const gov = heliusGovernor('feed-compare');
  const used = gov.creditsToday();
  const hit = gov.limitHit(EST_CREDITS);
  if (hit && !env.bool('FC_FORCE', false)) {
    console.error(`Refusé : ${Math.round(used)} crédits Helius déjà utilisés aujourd'hui, ~${EST_CREDITS} de plus dépasseraient le ${hit}. Réduire FC_SECONDS ou attendre demain.`);
    process.exit(1);
  }
  console.log(`Comparaison des flux pendant ${SECONDS} s (≈ ${EST_CREDITS} crédits Helius, ${used} déjà utilisés aujourd'hui sur ${CAP})…`);
  const data: Record<'public' | 'helius', Rec[]> = { public: [], helius: [] };
  const msgs = { public: 0, helius: 0 };
  const bytes = { public: 0, helius: 0 };
  const reconnects = { public: 0, helius: 0 };
  const sockets: WebSocket[] = [];
  let done = false;
  const connect = (url: string, src: 'public' | 'helius'): void => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'logsSubscribe', params: [{ mentions: [PUMPSWAP_PROGRAM] }, { commitment: 'processed' }] }));
    ws.onmessage = (m) => {
      const recv = Date.now();
      const raw = String(m.data);
      bytes[src] += raw.length;
      if (src === 'helius') gov.backupBytes(raw.length);
      let r: { context?: { slot?: number }; value?: { err?: unknown; logs?: string[]; signature?: string } } | undefined;
      try {
        r = JSON.parse(raw)?.params?.result;
      } catch {
        return;
      }
      const v = r?.value;
      if (!v?.logs || !v.signature || v.err) return;
      msgs[src]++;
      for (const l of v.logs) {
        if (!l.startsWith('Program data: ')) continue;
        const s = decodeSwap(l.slice(14), recv, r?.context?.slot ?? 0, v.signature);
        if (s) data[src].push({ sig: v.signature, slot: s.slot, recv, chainTs: s.chainTs, pool: s.pool });
      }
    };
    ws.onclose = () => {
      if (done) return;
      reconnects[src]++;
      setTimeout(() => connect(url, src), 2000);
    };
    ws.onerror = () => ws.close();
  };
  connect(pub[0] as string, 'public');
  connect(hel, 'helius');
  await new Promise((r) => setTimeout(r, SECONDS * 1000));
  done = true;
  for (const ws of sockets) ws.close();
  gov.close();

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  mkdirSync(OUT, { recursive: true });
  for (const src of ['public', 'helius'] as const) writeFileSync(join(OUT, `${stamp}-${src}.jsonl`), data[src].map((x) => JSON.stringify(x)).join('\n') + '\n');

  const sigs = { public: new Set(data.public.map((x) => x.sig)), helius: new Set(data.helius.map((x) => x.sig)) };
  const both = [...sigs.helius].filter((s) => sigs.public.has(s));
  const lag = (x: Rec[]) => x.filter((r) => r.chainTs > 0).map((r) => Math.max(0, r.recv - r.chainTs - 500));
  const firstRecv = (x: Rec[]) => {
    const m = new Map<string, number>();
    for (const r of x) if (!m.has(r.sig)) m.set(r.sig, r.recv);
    return m;
  };
  const fp = firstRecv(data.public);
  const fh = firstRecv(data.helius);
  const lead = both.map((s) => (fp.get(s) ?? 0) - (fh.get(s) ?? 0));
  const gaps = (x: Rec[]) => {
    const t = x.map((r) => r.recv).sort((a, b) => a - b);
    let n = 0;
    let ms = 0;
    for (let i = 1; i < t.length; i++) {
      const d = (t[i] as number) - (t[i - 1] as number);
      if (d > 5000) {
        n++;
        ms += d;
      }
    }
    return { n, s: ms / 1000 };
  };
  const byPool = (x: Rec[]) => {
    const m = new Map<string, number>();
    for (const r of x) m.set(r.pool, (m.get(r.pool) ?? 0) + 1);
    return m;
  };
  const ph = byPool(data.helius);
  const pp = byPool(data.public);
  const top = [...ph].sort((a, b) => b[1] - a[1]).slice(0, 20);
  const credits = Math.round((bytes.helius / 1e6) * 20);
  const L = [
    `# Comparaison des flux PumpSwap — ${new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })} — ${SECONDS} s, mêmes instants`,
    '',
    '| Source | Swaps | Signatures | Swaps/s | Retard médian | Retard p90 | Trous > 5 s | Reconnexions | Mo reçus |',
    '|---|---|---|---|---|---|---|---|---|',
    ...(['public', 'helius'] as const).map((src) => {
      const l = lag(data[src]);
      const g = gaps(data[src]);
      return `| ${src === 'public' ? 'flux public' : 'Helius'} | ${data[src].length} | ${sigs[src].size} | ${(data[src].length / SECONDS).toFixed(1)} | ${(pct(l, 0.5) / 1000).toFixed(2)} s | ${(pct(l, 0.9) / 1000).toFixed(2)} s | ${g.n} (${g.s.toFixed(0)} s) | ${reconnects[src]} | ${(bytes[src] / 1e6).toFixed(1)} |`;
    }),
    '',
    `- Signatures vues par Helius : ${sigs.helius.size} ; vues AUSSI par le flux public : ${both.length} (**${sigs.helius.size ? ((100 * both.length) / sigs.helius.size).toFixed(1) : 'n/a'} %**) ; **manquées par le flux public : ${sigs.helius.size ? (100 - (100 * both.length) / sigs.helius.size).toFixed(1) : 'n/a'} %**.`,
    `- Signatures vues seulement par le flux public : ${[...sigs.public].filter((s) => !sigs.helius.has(s)).length}.`,
    `- Pour les mêmes signatures, le flux public arrive en moyenne ${(pct(lead, 0.5) / 1000).toFixed(2)} s après Helius (médiane ; p90 ${(pct(lead, 0.9) / 1000).toFixed(2)} s).`,
    `- Crédits Helius consommés : ~${credits}.`,
    '',
    '**Couverture par pool** (20 pools les plus actifs vus par Helius) :',
    '',
    '| Pool | Swaps Helius | Swaps flux public | Couverture |',
    '|---|---|---|---|',
    ...top.map(([p, n]) => `| \`${p.slice(0, 8)}…\` | ${n} | ${pp.get(p) ?? 0} | ${(((pp.get(p) ?? 0) / n) * 100).toFixed(0)} % |`),
    '',
    `Données brutes : ${join(OUT, `${stamp}-public.jsonl`)} et ${join(OUT, `${stamp}-helius.jsonl`)} (signature, slot, réception, heure du bloc, pool).`,
    '',
  ];
  const text = L.join('\n');
  writeFileSync(join(OUT, `${stamp}-rapport.md`), text);
  console.log(text);
  process.exit(0);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : 'erreur');
  process.exit(1);
});
