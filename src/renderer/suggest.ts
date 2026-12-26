// What the address bar of the side panel suggests while typing: the open tabs, the pages visited, the project's
// files, and the text itself as an address or a search. No DOM here: the panel draws the rows.
import { browserUrl, isAddress } from '../browser-url.ts';

/** A page visited, kept in the history: its project, its last visit and how many there were. */
export interface VisitedPage { url: string; title: string; dir: string; at: number; count: number }

export type Suggestion =
  | { kind: 'go'; url: string; text: string }
  | { kind: 'search'; url: string; text: string }
  | { kind: 'tab'; url: string; title: string; at: number } // (at: its place in the tabs given)
  | { kind: 'page'; url: string; title: string }
  | { kind: 'file'; path: string };

const MAX_HISTORY = 500;
const DAY = 24 * 3600_000;

/** An address as read: without its scheme, www. nor the last slash. */
export const bareUrl = (url: string) => url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');

/** A visit noted in the history (the latest first): the page's own line moves up. */
export function noteVisit(history: VisitedPage[], visit: { url: string; title: string; dir: string; at: number }): VisitedPage[] {
  const old = history.find((p) => p.url === visit.url && p.dir === visit.dir);
  const page = { ...visit, title: visit.title || old?.title || '', count: (old?.count ?? 0) + 1 };
  return [page, ...history.filter((p) => p !== old)].slice(0, MAX_HISTORY);
}

/** The files whose name starts with the query, then contains it, then whose path does; the shortest first. */
export function rankFiles(files: string[], query: string, max = 40): string[] {
  const q = query.toLowerCase();
  const scored: [number, string][] = [];
  for (const f of files) {
    const lower = f.toLowerCase();
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    const score = !q ? 0 : base.startsWith(q) ? 0 : base.includes(q) ? 1 : lower.includes(q) ? 2 : -1;
    if (score >= 0) scored.push([score, f]);
  }
  return scored.sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || a[1].localeCompare(b[1])).slice(0, max).map((x) => x[1]);
}

/** Often and lately visited first, the project's own pages before the others'. */
const weight = (p: VisitedPage, dir: string, now: number) => (p.count / (1 + Math.max(0, now - p.at) / DAY)) * (p.dir === dir ? 4 : 1);

/** How well a page answers the text typed: 0, not at all. */
function match(page: { url: string; title: string }, words: string[], query: string): number {
  const url = bareUrl(page.url).toLowerCase();
  const title = page.title.toLowerCase();
  if (url.startsWith(query)) return 3;
  if (title.startsWith(query)) return 2;
  return words.every((w) => url.includes(w) || title.includes(w)) ? 1 : 0;
}

/**
 * The rows for the text typed, the one Enter takes first; `completion`: the end of the address typed (the site
 * alone while its name is being typed), to be written after the cursor.
 */
export function suggest({ query, tabs, history, files, dir, now }: { query: string; tabs: { url: string; title: string }[]; history: VisitedPage[]; files: string[]; dir: string; now: number }): { rows: Suggestion[]; completion: string } {
  const typed = query.trim();
  const q = bareUrl(typed).toLowerCase() || typed.toLowerCase();
  const seen = new Set<string>();
  const once = (url: string) => !seen.has(url) && Boolean(seen.add(url));
  const sorted = [...history].sort((a, b) => weight(b, dir, now) - weight(a, dir, now));
  if (!typed) return { rows: sorted.filter((p) => p.dir === dir && once(p.url)).slice(0, 6).map(({ url, title }) => ({ kind: 'page', url, title })), completion: '' };

  const rows: Suggestion[] = [];
  let completion = '';
  const known = /\s/.test(typed) ? undefined : sorted.find((p) => bareUrl(p.url).toLowerCase().startsWith(q));
  const matching = rankFiles(files, typed);
  const wanted = typed.toLowerCase().replace(/^\.\//, '');
  // (a name with its extension, or a path: a file rather than a site)
  const file = /[./]/.test(wanted) ? matching.find((f) => f.toLowerCase().startsWith(wanted) || f.toLowerCase().slice(f.lastIndexOf('/') + 1).startsWith(wanted)) : undefined;
  if (known) {
    const bare = bareUrl(known.url);
    const host = bare.split(/[/?#]/)[0];
    const whole = q.length > host.length;
    const url = whole ? known.url : `${new URL(known.url).origin}/`;
    completion = (whole ? bare : host).slice(q.length);
    once(url);
    rows.push({ kind: 'page', url, title: sorted.find((p) => p.url === url)?.title ?? '' });
  } else if (file) rows.push({ kind: 'file', path: file });
  const asTyped = { url: browserUrl(typed), text: typed };
  if (!isAddress(typed)) rows.push({ kind: 'search', ...asTyped });
  else if (once(asTyped.url)) rows.push({ kind: 'go', ...asTyped });

  const words = typed.toLowerCase().split(/\s+/);
  const best = <T extends { url: string; title: string }>(list: T[]) => list.map((p) => ({ p, m: match(p, words, q) })).filter((x) => x.m).sort((a, b) => b.m - a.m).map((x) => x.p);
  for (const t of best(tabs.map((tab, at) => ({ ...tab, at }))).slice(0, 3)) rows.push({ kind: 'tab', ...t });
  for (const t of tabs) seen.add(t.url); // (already there as a tab)
  for (const { url, title } of best(sorted).filter((p) => once(p.url)).slice(0, 5)) rows.push({ kind: 'page', url, title });
  for (const path of matching.filter((f) => f !== file || Boolean(known)).slice(0, 6)) rows.push({ kind: 'file', path });
  return { rows, completion };
}
