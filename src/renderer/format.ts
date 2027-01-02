// Display formatting shared by the UI (no DOM: also usable from Node tests).

export const fmtNum = (n: number, digits = 1) =>
  n.toLocaleString('fr-FR', { maximumFractionDigits: digits, minimumFractionDigits: digits });

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Human-friendly duration: "3,2 s", "42 s", "2 min 05 s", "1 h 03 min 12 s".
 * Tenths of a second only under 10 s, where they matter.
 */
export function fmtDuration(ms: number | null | undefined): string {
  const safe = Math.max(0, ms || 0);
  if (safe < 10_000) return `${fmtNum(Math.floor(safe / 100) / 10)} s`;
  const total = Math.floor(safe / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h} h ${pad(m)} min ${pad(s)} s`;
  if (m) return `${m} min ${pad(s)} s`;
  return `${s} s`;
}

/** How many tool calls a run had. */
export const runCount = (n: number) => `${n} appel${n > 1 ? 's' : ''} d’outils`;
const RUN_KINDS: [tools: string[], one: string, many: string][] = [
  [['read'], 'lecture', 'lectures'], [['list'], 'dossier listé', 'dossiers listés'], [['search'], 'recherche', 'recherches'],
  [['write', 'edit'], 'modification', 'modifications'], [['run'], 'commande', 'commandes'],
  [['web_search', 'fetch'], 'accès au web', 'accès au web'], [['browser'], 'action du navigateur', 'actions du navigateur'],
  [['notebook'], 'question à un notebook', 'questions à un notebook'],
];
/** What they were: "5 lectures, 2 commandes, 1 autre", the most frequent first. */
export function runKinds(tools: string[]): string {
  const counts = RUN_KINDS.map(([names, one, many]) => ({ n: tools.filter((t) => names.includes(t)).length, one, many }));
  const others = tools.length - counts.reduce((sum, c) => sum + c.n, 0);
  return [...counts.sort((a, b) => b.n - a.n), { n: others, one: 'autre', many: 'autres' }].filter((c) => c.n).map((c) => `${c.n} ${c.n > 1 ? c.many : c.one}`).join(', ');
}
