// The knowledge base: Gemini Notebook (formerly NotebookLM) notebooks the agents can question. Google's API can fill
// a notebook but not ask it anything (January 2027), so the question is typed in the notebook's own page (a tab of
// the browser panel, with its own login: see src/browser.ts) and the answer read back from it.
// Everything that depends on Google's page is in this file: when the page changes, only the scripts below do.
import { isRecord, isString, list, num, rec, str } from './unknown.ts';
import type { Notebook } from './types.ts';

export const NOTEBOOK_HOME = 'https://notebook.google.com/';
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
export const notebookUrl = (id: string) => `${NOTEBOOK_HOME}notebook/${id}`;

/** The notebook of a link (its address in the browser, or a shared one); null if it is not one. */
export function notebookId(link: string): string | null {
  const text = link.trim();
  let url: URL;
  try { url = new URL(/^https?:/i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (!/^(notebook|notebooklm)\.google\.com$/.test(url.hostname)) return null;
  const at = /\/notebook\/([^/]+)/.exec(url.pathname);
  return (at && ID.exec(at[1])?.[0].toLowerCase()) ?? null;
}

/** An address of the notebooks' site: its tab has the knowledge base's login. */
export const isNotebookSite = (url: string) => /^https:\/\/(notebook|notebooklm)\.google\.com(\/|$)/i.test(url);

/** The notebooks of the settings, as the window or the file gives them: the malformed ones left out. */
export function notebooksOf(v: unknown): Notebook[] {
  const seen = new Set<string>();
  return list(v).map(rec).flatMap((n) => {
    const id = str(n.id);
    if (ID.exec(id)?.[0] !== id || seen.has(id)) return [];
    seen.add(id);
    const line = (s: unknown, max: number) => str(s).replace(/\s+/g, ' ').trim().slice(0, max);
    return [{ id, name: line(n.name, 80) || 'Notebook', about: line(n.about, 300) }];
  });
}

/** The notebook an agent names: exactly, else by a part of its name; the only one if it names none. */
export function findNotebook(notebooks: Notebook[], name = ''): Notebook {
  const wanted = name.trim().toLowerCase();
  const names = notebooks.map((n) => `"${n.name}"`).join(', ');
  if (!notebooks.length) throw new Error('The knowledge base is empty.');
  if (!wanted) {
    if (notebooks.length === 1) return notebooks[0];
    throw new Error(`Say which notebook to ask: ${names}.`);
  }
  const exact = notebooks.find((n) => n.name.toLowerCase() === wanted || n.id === wanted);
  const near = notebooks.filter((n) => n.name.toLowerCase().includes(wanted) || wanted.includes(n.name.toLowerCase()));
  const found = exact ?? (near.length === 1 ? near[0] : undefined);
  if (!found) throw new Error(`No notebook named "${name.trim()}". The notebooks: ${names}.`);
  return found;
}

/** One line per notebook, for the agents: its name and what it holds. */
export const describeNotebooks = (notebooks: Notebook[]) => notebooks.map((n) => `- "${n.name}"${n.about ? `: ${n.about}` : ''}`).join('\n');

// ---------- the page ----------

/** A notebook's page, as this file drives it. */
export interface NotebookPage {
  run(code: string): Promise<unknown>;
  load(url: string): Promise<void>;
}

const STATE = `(() => ({
  host: location.host,
  path: location.pathname,
  title: document.title,
  ready: Boolean(document.querySelector('textarea.query-box-input')),
  idle: Boolean(document.querySelector('[data-testid="chat-submit-button"]')),
  pairs: document.querySelectorAll('.chat-message-pair').length,
}))()`;

// The turns already there are marked: the answer is in the one that comes. What the user was typing is put back.
const submit = (question: string) => `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const box = document.querySelector('textarea.query-box-input');
  const set = (text) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  };
  document.querySelectorAll('.chat-message-pair').forEach((el) => el.setAttribute('data-poney-old', ''));
  const draft = box.value;
  set(${JSON.stringify(question)});
  for (let i = 0; i < 20; i++) {
    await wait(100);
    const send = document.querySelector('[data-testid="chat-submit-button"] button');
    if (!send || send.disabled) continue;
    send.click();
    await wait(300);
    if (draft) set(draft);
    return true;
  }
  set(draft);
  return false;
})()`;

// The answer as a tree of what matters in it: [tag, children], strings, { cite, from } for a reference to a source.
const ANSWER = `(() => {
  const pairs = document.querySelectorAll('.chat-message-pair');
  const pair = pairs[pairs.length - 1];
  if (!pair || pair.hasAttribute('data-poney-old')) return { started: false };
  const idle = Boolean(document.querySelector('[data-testid="chat-submit-button"]'));
  const answer = pair.querySelector('[data-testid="chat-answer"]');
  const text = answer && answer.querySelector('[data-testid="chat-message-text"]');
  const done = idle && Boolean(answer && answer.querySelector('chat-actions'));
  const walk = (node) => {
    if (node.nodeType === 3) return node.data ? [node.data] : [];
    if (node.nodeType !== 1) return [];
    const tag = node.tagName.toLowerCase();
    if (/^(thinking-chain-view|mat-icon|style|script)$/.test(tag) || node.getAttribute('aria-hidden') === 'true') return [];
    if (tag === 'button' || /citation/.test(String(node.className))) {
      const n = /\\d+/.exec(node.innerText || '');
      if (n) return [{ cite: n[0], from: (node.getAttribute('aria-label') ? node : node.querySelector('[aria-label]'))?.getAttribute('aria-label') || '' }];
      if (tag === 'button') return [];
    }
    const inside = [...node.childNodes].flatMap(walk);
    const level = node.getAttribute('role') === 'heading' ? 'h' + (node.getAttribute('aria-level') || 3) : '';
    const kept = level || (tag === 'div' && node.classList.contains('paragraph') ? 'p' : /^(p|h[1-6]|ul|ol|li|table|tr|td|th|b|strong|i|em|code|pre|a|br|blockquote)$/.test(tag) ? tag : '');
    return kept ? [[kept, inside, tag === 'a' ? node.href : '']] : inside;
  };
  return { started: true, idle, done, tree: text && idle ? walk(text) : [] };
})()`;

// ---------- its answer, in Markdown ----------

export const SOURCES_TITLE = 'Sources in the notebook:';
/** The answer's tree (see ANSWER) in Markdown, the sources it refers to listed at the end. */
export function answerMarkdown(tree: unknown): string {
  const sources = new Map<string, string>();
  const inline = (nodes: unknown[]): string => nodes.map((node) => {
    if (isString(node)) return node.replace(/\s+/g, ' ');
    if (isRecord(node)) {
      const n = str(node.cite);
      const from = str(node.from).replace(/^\s*(citation|source)?\s*\d+\s*[:.–-]?\s*/i, '').trim();
      if (!sources.get(n)) sources.set(n, from);
      return `[${n}]`;
    }
    const [tag, children, href] = list(node);
    const text = inline(list(children));
    const around = (mark: string) => (text.trim() ? text.replace(/^(\s*)([\s\S]*?)(\s*)$/, `$1${mark}$2${mark}$3`) : text);
    if (tag === 'b' || tag === 'strong') return around('**');
    if (tag === 'i' || tag === 'em') return around('*');
    if (tag === 'code') return around('`');
    if (tag === 'br') return '\n';
    if (tag === 'a' && str(href)) return `[${text}](${target(str(href))})`;
    return text;
  }).join('');
  /** A link's own address: Google's pages send the links through google.com/url. */
  const target = (href: string) => {
    try {
      const url = new URL(href);
      return (/(^|\.)google\.com$/.test(url.hostname) && url.pathname === '/url' && (url.searchParams.get('q') ?? url.searchParams.get('url'))) || href;
    } catch { return href; }
  };
  const raw = (nodes: unknown[]): string => nodes.map((n) => (isString(n) ? n : isRecord(n) ? '' : list(n)[0] === 'br' ? '\n' : raw(list(list(n)[1])))).join('');
  const isBlock = (node: unknown) => Array.isArray(node) && /^(p|h\d|ul|ol|table|pre|blockquote)$/.test(str(node[0]));

  const blocks = (nodes: unknown[]): string[] => {
    const out: string[] = [];
    let line: unknown[] = [];
    const flush = () => {
      const text = inline(line).trim();
      if (text) out.push(text);
      line = [];
    };
    for (const node of nodes) {
      if (!isBlock(node)) { line.push(node); continue; }
      flush();
      const [tag, children] = list(node);
      const inside = list(children);
      if (tag === 'ul' || tag === 'ol') {
        const items = inside.filter((x) => list(x)[0] === 'li');
        out.push(items.map((item, i) => {
          const mark = tag === 'ol' ? `${i + 1}. ` : '- ';
          return mark + blocks(list(list(item)[1])).join('\n').replace(/\n/g, `\n${' '.repeat(mark.length)}`);
        }).join('\n'));
      } else if (tag === 'table') {
        const cells = (row: unknown) => list(list(row)[1]).filter((c) => /^t[dh]$/.test(str(list(c)[0]))).map((c) => blocks(list(list(c)[1])).join(' ').replace(/\n/g, ' ').replace(/\|/g, '\\|'));
        const [head, ...rows] = inside.filter((x) => list(x)[0] === 'tr').map(cells);
        if (head) out.push([head, head.map(() => '---'), ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n'));
      } else if (tag === 'pre') out.push(`\`\`\`\n${raw(inside).replace(/\n$/, '')}\n\`\`\``);
      else if (tag === 'blockquote') out.push(blocks(inside).join('\n\n').replace(/^/gm, '> '));
      else if (/^h\d$/.test(str(tag))) {
        const text = inline(inside).trim();
        if (text) out.push(`${'#'.repeat(Number(str(tag)[1]))} ${text}`);
      } else out.push(...blocks(inside));
    }
    flush();
    return out;
  };
  const text = blocks(list(tree)).join('\n\n');
  const named = [...sources].filter(([, from]) => from);
  return named.length ? `${text}\n\n${SOURCES_TITLE}\n${named.map(([n, from]) => `[${n}] ${from}`).join('\n')}` : text;
}

// ---------- asking ----------

const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(aborted());
  const stop = () => { clearTimeout(timer); reject(aborted()); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

export interface AskOptions {
  signal?: AbortSignal;
  every?: number; // ms between two looks at the page
  loadTimeout?: number;
  timeout?: number;
  patience?: number; // ms given to a page that looks wrong, before saying so
}

/** The notebook's page, loaded and its conversation drawn: its title. */
export async function openNotebook(page: NotebookPage, id: string, { signal, every = 400, loadTimeout = 45_000, patience = 8000 }: AskOptions = {}): Promise<string> {
  // (a script fails while the page changes: looked at again)
  const look = async () => rec(await page.run(STATE).catch(() => null));
  const here = (s: Record<string, unknown>) => /^notebook(lm)?\.google\.com$/.test(str(s.host)) && str(s.path).toLowerCase().includes(id);
  if (!here(await look())) await page.load(notebookUrl(id));
  const end = Date.now() + loadTimeout;
  let [pairs, steady, astray] = [-1, 0, 0];
  while (Date.now() < end) {
    const s = await look();
    if (s.host === 'accounts.google.com' || /^\/(login|trynow)/.test(str(s.path))) {
      throw new Error('Poney is not signed in to Google for the knowledge base. Tell the user to sign in, in Settings > "Base de connaissances".');
    }
    if (here(s)) {
      // (its past turns come after the input: their number must settle, and an answer under way end)
      steady = s.ready === true && s.idle === true && num(s.pairs) === pairs ? steady + 1 : 0;
      pairs = num(s.pairs);
      if (steady >= 3) return str(s.title).replace(/\s+-\s+(Gemini Notebook|NotebookLM)$/, '').trim();
    } else if (s.host && ++astray * every > patience) throw new Error('This notebook cannot be opened: it was deleted, or the signed-in Google account has no access to it.');
    await pause(every, signal);
  }
  throw new Error('The notebook\'s page did not get ready. Google may have changed it, or an answer is still being written there.');
}

/** Asks the notebook a question and waits for its whole answer, in Markdown. */
export async function askNotebook(page: NotebookPage, id: string, question: string, options: AskOptions = {}): Promise<string> {
  const { signal, every = 400, timeout = 180_000, patience = 8000 } = options;
  await openNotebook(page, id, options);
  if (signal?.aborted) throw aborted();
  if (await page.run(submit(question)) !== true) throw new Error('The notebook did not take the question: it may have no source yet.');
  const end = Date.now() + timeout;
  let halted = 0;
  // (stopped by the user, the agent goes at once; the notebook ends its answer alone: its own stop button does not cut it)
  while (Date.now() < end) {
    await pause(every, signal);
    const a = rec(await page.run(ANSWER));
    const text = a.idle === true ? answerMarkdown(a.tree) : '';
    if (a.done === true && text) return text;
    // (it stopped without the buttons of a finished answer: an error of the notebook, or the user stopped it)
    halted = a.started === true && a.idle === true ? halted + 1 : 0;
    if (halted * every > patience) throw new Error(`The notebook stopped before the end of its answer.${text ? ` What it wrote:\n${text}` : ''}`);
  }
  throw new Error(`The notebook did not finish its answer in ${Math.round(timeout / 1000)} s.`);
}

/** The agents' way to the notebooks: one question at a time in each. */
export class Knowledge {
  notebooks: () => Notebook[];
  page: (notebook: Notebook, conversation: string) => Promise<NotebookPage>;
  private turns: Map<string, Promise<unknown>>;

  constructor({ notebooks, page }: { notebooks: () => Notebook[]; page: (notebook: Notebook, conversation: string) => Promise<NotebookPage> }) {
    this.notebooks = notebooks;
    this.page = page;
    this.turns = new Map();
  }

  async ask(conversation: string, name: string | undefined, question: string, signal?: AbortSignal): Promise<string> {
    const notebook = findNotebook(this.notebooks(), name);
    const text = question.trim();
    if (!text) throw new Error('Empty question.');
    const answer = this.inTurn(notebook, async () => {
      if (signal?.aborted) throw aborted();
      return askNotebook(await this.page(notebook, conversation), notebook.id, text, { signal });
    });
    if (!signal) return answer;
    // (stopped while another question to this notebook is being answered: it does not wait for its turn)
    let stop = () => {};
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(aborted());
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    });
    return Promise.race([answer, stopped]).finally(() => signal.removeEventListener('abort', stop));
  }

  /** Opens it, to check that the login gives access to it: its title. */
  check(notebook: Notebook, conversation: string): Promise<string> {
    return this.inTurn(notebook, async () => openNotebook(await this.page(notebook, conversation), notebook.id));
  }

  private inTurn<T>(notebook: Notebook, fn: () => Promise<T>): Promise<T> {
    const run = (this.turns.get(notebook.id) ?? Promise.resolve()).then(fn, fn);
    this.turns.set(notebook.id, run.catch(() => {}));
    return run;
  }
}
