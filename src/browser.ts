// The browser panel's pages, driven from the main process: each conversation has the tab it drives (a <webview>
// of the window, among its project's), which the harnesses drive through src/browser-mcp.ts. Clicks and keys are real input events
// (sendInputEvent), not page scripts: a page sees them as a user's.
import { session, webContents, type WebContents } from 'electron';
import type { BrowserDriver } from './browser-mcp.ts';
import { browserUrl } from './browser-url.ts';
import { errorMessage, rec, str } from './unknown.ts';

/** The pages' partition: their cookies and logins, kept across launches, apart from the window's. */
export const BROWSER_PARTITION = 'persist:browser';

/** The knowledge base's pages have a partition of their own: signed in to Google, out of reach of the harnesses. */
export const NOTEBOOK_PARTITION = 'persist:notebooks';
/** The key of a notebook's page, in place of a conversation's: `notebook:<its id>:<the conversation that asks>`. */
export const notebookKey = (id: string, conversation: string) => `notebook:${id}:${conversation}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_TEXT = 20_000;
const cut = (s: string, max = MAX_TEXT) => (s.length > max ? `${s.slice(0, max)}\n… (${s.length - max} caractères de plus)` : s);

// The page's interactive elements, numbered (data-poney-ref) for the other tools, then its visible text.
const SNAPSHOT = `(() => {
  const seen = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const sel = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=tab], [role=menuitem], [role=option], [contenteditable=""], [contenteditable=true], [onclick], [tabindex]:not([tabindex="-1"])';
  document.querySelectorAll('[data-poney-ref]').forEach((el) => el.removeAttribute('data-poney-ref'));
  const lines = [];
  let n = 0;
  for (const el of document.querySelectorAll(sel)) {
    if (!seen(el) || n >= 300) continue;
    el.setAttribute('data-poney-ref', String(++n));
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? (el.type || 'text') : tag);
    const name = (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('alt') || el.name || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    const extra = [];
    if ('value' in el && el.value && tag !== 'button') extra.push('valeur: ' + JSON.stringify(String(el.value).slice(0, 60)));
    if (el.checked) extra.push('coché');
    if (el.disabled) extra.push('désactivé');
    if (tag === 'a') extra.push(el.getAttribute('href').slice(0, 80));
    lines.push('[' + n + '] ' + role + ' ' + JSON.stringify(name) + (extra.length ? ' (' + extra.join(', ') + ')' : ''));
  }
  const text = (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
  return 'Titre : ' + document.title + '\\nAdresse : ' + location.href + '\\nDéfilement : ' + Math.round(scrollY) + ' / ' + Math.max(0, document.documentElement.scrollHeight - innerHeight) + ' px\\n\\nÉléments :\\n' + (lines.join('\\n') || '(aucun)') + '\\n\\nTexte :\\n' + text;
})()`;

/** The element numbered `ref` brought into view: its center, in the page's CSS pixels. */
const centerOf = (ref: number) => `(() => {
  const el = document.querySelector('[data-poney-ref="${ref}"]');
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`;

// Key names as written by the harnesses, as Electron's input events name them.
const KEY_NAMES: Record<string, string> = {
  enter: 'Enter', return: 'Enter', escape: 'Escape', esc: 'Escape', tab: 'Tab', backspace: 'Backspace', delete: 'Delete',
  arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', space: 'Space', ' ': 'Space',
};
const MODIFIERS: Record<string, 'shift' | 'control' | 'alt' | 'meta'> = {
  shift: 'shift', control: 'control', ctrl: 'control', alt: 'alt', option: 'alt', meta: 'meta', cmd: 'meta', command: 'meta',
};
type Modifier = 'shift' | 'control' | 'alt' | 'meta';

export class ElectronBrowsers implements BrowserDriver {
  guests: Map<string, number>; // conversation -> its page's webContents id
  logs: Map<number, string[]>; // webContents id -> its console since it loaded
  waiters: Map<string, ((id: number) => void)[]>;
  drivenAt: Map<number, number>; // webContents id -> when a harness last asked something of it
  ensure: (key: string) => void; // asks the window for the conversation's page
  used: (key: string, url: string) => void; // tells the window a harness moved it

  constructor({ ensure, used }: { ensure: (key: string) => void; used: (key: string, url: string) => void }) {
    this.guests = new Map();
    this.logs = new Map();
    this.waiters = new Map();
    this.drivenAt = new Map();
    this.ensure = ensure;
    this.used = used;
  }

  /** A harness is at work in this page: what it opens is of its doing. */
  driven(id: number) {
    return Date.now() - (this.drivenAt.get(id) ?? 0) < 3000;
  }

  /** The tab a conversation drives: its page made (or made again), or another tab. */
  attach(key: string, id: number) {
    const wc = webContents.fromId(id);
    if (!wc || wc.getType() !== 'webview') return;
    // (a harness never drives a page signed in to Google, whatever the window says)
    if ((wc.session === session.fromPartition(NOTEBOOK_PARTITION)) !== key.startsWith('notebook:')) return;
    for (const [k, v] of this.guests) if (v === id && k !== key) this.guests.delete(k); // (one conversation drives a tab)
    this.guests.set(key, id);
    if (!this.logs.has(id)) {
      this.logs.set(id, []);
      wc.on('console-message', (_, level, message, line, source) => {
        const log = this.logs.get(id);
        if (!log) return;
        log.push(`[${['debug', 'log', 'warning', 'error'][level] ?? 'log'}] ${message}${source ? ` (${source}:${line})` : ''}`);
        if (log.length > 200) log.shift();
      });
      wc.on('did-start-navigation', (_e, _url, inPage, mainFrame) => { if (mainFrame && !inPage) this.logs.set(id, []); });
      wc.on('destroyed', () => {
        this.logs.delete(id);
        this.drivenAt.delete(id);
        for (const [k, v] of this.guests) if (v === id) this.guests.delete(k);
      });
    }
    for (const fn of this.waiters.get(key) ?? []) fn(id);
    this.waiters.delete(key);
  }

  /** The conversation's page, asked of the window if it has none yet. */
  async page(key: string): Promise<WebContents> {
    const id = this.guests.get(key);
    const wc = id === undefined ? undefined : webContents.fromId(id);
    if (wc && !wc.isDestroyed()) {
      this.drivenAt.set(wc.id, Date.now());
      return wc;
    }
    const got = new Promise<number>((resolve, reject) => {
      const list = this.waiters.get(key) ?? [];
      list.push(resolve);
      this.waiters.set(key, list);
      setTimeout(() => reject(new Error('Le navigateur de Poney n’a pas pu s’ouvrir (la fenêtre est-elle fermée ?).')), 15_000);
    });
    this.ensure(key);
    const page = webContents.fromId(await got);
    if (!page) throw new Error('Le navigateur de Poney a été fermé.');
    this.drivenAt.set(page.id, Date.now());
    return page;
  }

  /** A script in the page (its result awaited), as user code: no CSP stops it. */
  async run(wc: WebContents, code: string): Promise<unknown> {
    const value: unknown = await wc.executeJavaScript(code, true);
    return value;
  }

  async where(wc: WebContents) {
    return `Titre : ${wc.getTitle()}\nAdresse : ${wc.getURL()}`;
  }

  /** After an input: the page's own work (a navigation it started) has a moment to begin, and to end. */
  async settle(wc: WebContents) {
    await sleep(250);
    for (let t = 0; wc.isLoading() && t < 10_000; t += 100) await sleep(100);
  }

  async navigate(key: string, target: string) {
    const wc = await this.page(key);
    const h = wc.navigationHistory;
    if (target === 'back' || target === 'forward') {
      if (target === 'back' ? !h.canGoBack() : !h.canGoForward()) return `Pas de page ${target === 'back' ? 'précédente' : 'suivante'}.\n${await this.where(wc)}`;
      if (target === 'back') h.goBack(); else h.goForward();
      await this.settle(wc);
    } else if (target === 'reload') {
      wc.reload();
      await this.settle(wc);
    } else {
      const url = browserUrl(target);
      try {
        await Promise.race([wc.loadURL(url), sleep(30_000).then(() => { throw new Error('La page met plus de 30 s à charger (elle continue).'); })]);
      } catch (e) {
        const msg = errorMessage(e);
        if (!/ERR_ABORTED/.test(msg)) { // (a redirection: not an error)
          this.used(key, wc.getURL());
          return `${msg}\n${await this.where(wc)}`;
        }
      }
    }
    this.used(key, wc.getURL());
    return this.where(wc);
  }

  async snapshot(key: string) {
    const wc = await this.page(key);
    return cut(str(await this.run(wc, SNAPSHOT)));
  }

  async click(key: string, { ref, x, y }: { ref?: number; x?: number; y?: number }) {
    const wc = await this.page(key);
    let at = x !== undefined && y !== undefined ? { x, y } : null;
    if (ref !== undefined) {
      const c = rec(await this.run(wc, centerOf(ref)));
      at = typeof c.x === 'number' && typeof c.y === 'number' ? { x: c.x, y: c.y } : null;
      if (!at) throw new Error(`Pas d’élément [${ref}] : refaites un browser_snapshot.`);
    }
    if (!at) throw new Error('Donnez ref, ou x et y.');
    const point = { x: Math.round(at.x), y: Math.round(at.y) };
    wc.sendInputEvent({ type: 'mouseMove', ...point });
    wc.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 });
    await this.settle(wc);
    return `Cliqué en (${point.x}, ${point.y}).\n${await this.where(wc)}`;
  }

  async type(key: string, text: string, { ref, submit, clear }: { ref?: number; submit?: boolean; clear?: boolean }) {
    const wc = await this.page(key);
    if (ref !== undefined) await this.click(key, { ref });
    if (clear) {
      await this.run(wc, `(() => { const el = document.activeElement; if (el && 'select' in el) el.select(); else document.execCommand('selectAll'); })()`);
      if (!text) wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
    }
    // (as typed keys: the page sees its input events; insertText waited forever for a page without focus)
    for (const ch of text) {
      if (ch === '\n') {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: ['shift'] });
        wc.sendInputEvent({ type: 'char', keyCode: '\r', modifiers: ['shift'] });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers: ['shift'] });
      } else wc.sendInputEvent({ type: 'char', keyCode: ch });
    }
    if (submit) await this.press(key, 'Enter');
    else await sleep(100);
    const value = str(await this.run(wc, `(() => { const el = document.activeElement; return el ? (el.value ?? el.innerText ?? '').slice(0, 200) : ''; })()`));
    return `Saisi.${value ? ` Valeur du champ : ${JSON.stringify(value)}` : ''}\n${await this.where(wc)}`;
  }

  async press(key: string, keys: string) {
    const wc = await this.page(key);
    for (const combo of keys.split(/\s+/).filter(Boolean)) {
      const parts = combo.split('+');
      const last = parts.pop() ?? '';
      const modifiers = parts.map((p) => MODIFIERS[p.toLowerCase()]).filter((m): m is Modifier => Boolean(m));
      const code = KEY_NAMES[last.toLowerCase()] ?? (last.length === 1 ? last : last);
      wc.sendInputEvent({ type: 'keyDown', keyCode: code, modifiers });
      // (the character itself, for a key that types one: Enter submits a form through it)
      const char = code === 'Enter' ? '\r' : code === 'Space' ? ' ' : last.length === 1 ? last : '';
      if (char && !modifiers.some((m) => m !== 'shift')) wc.sendInputEvent({ type: 'char', keyCode: char, modifiers });
      wc.sendInputEvent({ type: 'keyUp', keyCode: code, modifiers });
    }
    await this.settle(wc);
    return `Touches envoyées : ${keys}.\n${await this.where(wc)}`;
  }

  async scroll(key: string, { ref, dy }: { ref?: number; dy: number }) {
    const wc = await this.page(key);
    const target = ref === undefined ? 'document.scrollingElement || document.documentElement' : `document.querySelector('[data-poney-ref="${ref}"]')`;
    const y = await this.run(wc, `(() => { const el = ${target}; if (!el) return null; el.scrollBy({ top: ${Number(dy) || 0}, behavior: 'instant' }); return Math.round(el.scrollTop); })()`);
    if (typeof y !== 'number') throw new Error(`Pas d’élément [${ref}] : refaites un browser_snapshot.`);
    return `Défilé à ${y} px.`;
  }

  async screenshot(key: string) {
    const wc = await this.page(key);
    // (a panel opening has no width yet: a few tries; a page that draws nothing does not hang the harness)
    let img: Electron.NativeImage | null = null;
    for (let t = 0; t < 4 && (!img || img.isEmpty()); t++) {
      if (t) await sleep(300);
      img = await Promise.race([wc.capturePage(undefined, { stayHidden: false, stayAwake: true }), sleep(5000).then(() => null)]);
    }
    if (!img || img.isEmpty()) throw new Error('La page n’a rien affiché à capturer.');
    if (img.getSize().width > 1280) img = img.resize({ width: 1280, quality: 'good' });
    return { data: img.toJPEG(80).toString('base64'), mimeType: 'image/jpeg' };
  }

  async evaluate(key: string, expression: string) {
    const wc = await this.page(key);
    const value: unknown = await wc.executeJavaScript(expression, true);
    let out: string;
    try { out = value === undefined ? 'undefined' : JSON.stringify(value, null, 2) ?? String(value); } catch { out = String(value); }
    return cut(out);
  }

  async console(key: string, clear: boolean) {
    const wc = await this.page(key);
    const log = this.logs.get(wc.id) ?? [];
    const out = log.length ? log.join('\n') : '(rien)';
    if (clear) this.logs.set(wc.id, []);
    return cut(out);
  }

  async wait(key: string, { text, ms }: { text?: string; ms?: number }) {
    const wc = await this.page(key);
    if (!text) {
      await sleep(Math.min(Math.max(ms ?? 1000, 0), 30_000));
      return this.where(wc);
    }
    const deadline = Date.now() + Math.min(ms ?? 30_000, 30_000);
    while (Date.now() < deadline) {
      if (!wc.isLoading() && (await this.run(wc, `(document.body?.innerText || '').includes(${JSON.stringify(text)})`).catch(() => false)) === true) return `Texte trouvé.\n${await this.where(wc)}`;
      await sleep(250);
    }
    return `Texte toujours absent après ${Math.round(Math.min(ms ?? 30_000, 30_000) / 1000)} s.\n${await this.where(wc)}`;
  }
}
