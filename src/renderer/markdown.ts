// Markdown of the agent's answers and of documents: GitHub Markdown (marked:
// emphasis, quotes, numbered and nested lists, tables, links…) plus LaTeX
// formulas (KaTeX). In answers, raw HTML is shown as text (the model's words,
// not a page); documents keep theirs, sanitized by the viewer (DOMPurify).
import katex from '../../node_modules/katex/dist/katex.mjs';
import type { Token, Tokens } from 'marked';
import { Marked } from '../../node_modules/marked/lib/marked.esm.js';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ENTITIES[c]);

export function tex(src: string, displayMode: boolean): string {
  try {
    return katex.renderToString(src.trim(), { displayMode, throwOnError: false, output: 'htmlAndMathml' });
  } catch {
    return `<code>${esc(src)}</code>`;
  }
}

// Answers: a single line break is a line break (models write that way).
const answers = new Marked({ gfm: true, breaks: true });
// (a quote carries what it is written from, without its ">", to be copied)
answers.use({
  extensions: [{
    name: 'blockquote',
    renderer({ text, tokens }) {
      return `<blockquote data-md="${esc(String(text).replace(/&lt;/g, '<').trim())}">\n${this.parser.parse(tokens ?? [])}</blockquote>\n`;
    },
  }],
});
const documents = new Marked({ gfm: true, breaks: false });

/**
 * A document's HTML with, on each block (paragraph, heading, list item, table row…), the lines of the source
 * it comes from: data-lines="12-14". lineOf gives the source's first line of each line of s (its formulas are
 * already taken out, some with their line breaks), and of the one after the last.
 */
function withLines(s: string, lineOf: number[]): string {
  s = s.replace(/^( *)(\t+)/gm, (_, spaces: string, tabs: string) => spaces + '    '.repeat(tabs.length)); // (as marked does: a token's raw text is then found in s)
  const rows = s.split('\n');
  const attr = (from: number, to: number) => ` data-lines="${lineOf[from]}-${Math.max(lineOf[from], lineOf[to + 1] - 1)}"`;
  const height = (raw: string) => raw.trimEnd().split('\n').length;
  /** The items of a list, in the order of their <li>, each without the lists inside it: null when one is not found. */
  const items = (list: Tokens.List, start: number): string[] | null => {
    const out: string[] = [];
    let row = start;
    const find = (raw: string) => {
      const first = raw.split('\n')[0].trim();
      while (row < rows.length && rows[row].trim() !== first) row++;
      return row < rows.length;
    };
    for (const item of list.items) {
      if (!find(item.raw)) return null;
      const from = row;
      let to = from + height(item.raw) - 1;
      const inside: string[] = [];
      row++;
      for (const t of item.tokens) {
        if (t.type !== 'list') continue;
        if (!find(t.raw)) return null;
        const nested = items(t as Tokens.List, row);
        if (!nested) return null;
        if (!inside.length) to = Math.max(from, row - 1);
        inside.push(...nested);
        row += height(t.raw);
      }
      out.push(attr(from, to), ...inside);
      row = Math.max(row, from + height(item.raw));
    }
    return out;
  };
  let pos = 0;
  return documents.lexer(s).filter((t) => t.type !== 'space').map((token: Token) => {
    const html = documents.parser([token]);
    const at = s.indexOf(token.raw, pos);
    if (at < 0) return html; // (not found as it is written: without its lines)
    pos = at + token.raw.length;
    const from = s.slice(0, at + token.raw.search(/\S|$/)).split('\n').length - 1;
    const whole = attr(from, from + height(token.raw.trimStart()) - 1);
    if (token.type === 'list') {
      const lines = items(token as Tokens.List, from);
      if (lines && html.match(/<li>/g)?.length === lines.length) {
        let i = 0;
        return html.replace(/<li>/g, () => `<li${lines[i++]}>`);
      }
    }
    if (token.type === 'table') {
      let i = 0; // (the header, the line of dashes, then a line per row)
      return html.replace(/<tr>/g, () => { const row = from + (i ? i + 1 : 0); i++; return `<tr${attr(row, row)}>`; });
    }
    return html.replace(/^(\s*<[a-z][a-z0-9]*)(?=[\s>])/i, `$1${whole}`);
  }).join('');
}

/**
 * Markdown with formulas: code is kept out of the math (a "$" in code is not math).
 * firstLine: the source's lines are marked on its blocks, counted from it (see withLines).
 */
export function renderMarkdown(src: unknown, { forAnswer = true, firstLine }: { forAnswer?: boolean; firstLine?: number } = {}): string {
  const code: string[] = [];
  const math: string[] = [];
  const keepCode = (m: string) => `\u0000C${code.push(m) - 1}\u0000`;
  const mathSource: string[] = []; // (each formula as written)
  const keepMath = (html: string, written: string) => {
    mathSource.push(written.replace(/\u0000C(\d+)\u0000/g, (_, i: string) => code[+i]));
    return `MATHPH${math.push(html) - 1}X`;
  };
  const s = String(src ?? '')
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:^\1[^\n]*$|(?![\s\S]))/gm, keepCode)
    .replace(/`[^`\n]+`/g, keepCode)
    // (a span shown as a block: a formula may sit inside a quote or a list item)
    .replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g, (all: string, a: string | undefined, b: string) => keepMath(`<span class="math">${tex(a ?? b, true)}</span>`, all))
    .replace(/\\\(([\s\S]+?)\\\)/g, (all: string, m: string) => keepMath(tex(m, false), all))
    // Inline $…$: no space just inside the dollars, no digit right after (so "$5 and $10" stays text).
    .replace(/(^|[^\\$\w])\$(?=\S)([^$\n]*?\S)\$(?![\d$])/g, (_, pre: string, m: string) => pre + keepMath(tex(m, false), `$${m}$`))
    // In an answer, no raw HTML at all (outside code): "<div>" is text, and never opens an HTML block.
    .replace(/</g, (lt) => (forAnswer ? '&lt;' : lt))
    .replace(/\u0000C(\d+)\u0000/g, (_, i: string) => code[+i]);
  let html: string;
  if (firstLine === undefined) html = (forAnswer ? answers : documents).parse(s) as string;
  else {
    const lineOf = [firstLine];
    for (const row of s.split('\n')) {
      const taken = [...row.matchAll(/MATHPH(\d+)X/g)].reduce((n, m) => n + (mathSource[+m[1]] ?? '').split('\n').length - 1, 0);
      lineOf.push(lineOf[lineOf.length - 1] + 1 + taken);
    }
    html = withLines(s, lineOf);
  }
  return html
    .replace(/ data-md="[^"]*"/g, (attr) => attr.replace(/MATHPH(\d+)X/g, (_, i: string) => esc(mathSource[+i])))
    .replace(/<p( data-lines="[^"]*")?>MATHPH(\d+)X<\/p>/g, (_, lines: string | undefined, i: string) => (lines ? math[+i].replace(/^<\w+/, `$&${lines}`) : math[+i])) // a formula alone (block)
    .replace(/MATHPH(\d+)X/g, (_, i: string) => math[+i]);
}

/**
 * An answer of the agent: tables in a scrolling frame (wide tables do not stretch the column).
 * Its images are not loaded by the page: their address waits in data-src, for the app to read
 * them (local files only, see showImages).
 */
export function markdown(src: unknown): string {
  return renderMarkdown(src, { forAnswer: true })
    .replace(/<table>/g, '<div class="table-wrap"><table>')
    .replace(/<\/table>/g, '</table></div>')
    .replace(/<img src="/g, '<img class="answer-img" data-src="');
}

/**
 * An answer being written: a link not finished yet ("[text", "[text]", "[text](addr") is held back
 * until it is whole, so the text does not jump when it becomes a link. Not in code, and not
 * a bracket that goes on too long to be a link.
 */
export function holdUnfinishedLink(text: string): string {
  const fences = text.match(/^(```|~~~)/gm)?.length ?? 0;
  if (fences % 2) return text; // (inside a code block)
  const m = /!?\[[^\[\]\n]{0,200}(?:\](?:\([^()\s]{0,500})?)?$/.exec(text);
  if (!m) return text;
  const before = text.slice(0, m.index);
  if ((before.match(/`/g)?.length ?? 0) % 2) return text; // (inside inline code)
  return before;
}
