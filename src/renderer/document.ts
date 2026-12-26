// Formatted view of Markdown documents in the file viewer (same engine as the
// answers, raw HTML kept). The HTML is sanitized by the caller (DOMPurify, which
// needs a DOM).
import { esc, renderMarkdown } from './markdown.ts';

// YAML front matter: "---" on the first line, closed by "---" or "..." on a line of its own.
const FRONT_MATTER = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/** One field per top-level key; what is indented under it (a list, a map, a block) goes with it. */
function frontFields(yaml: string): [string, string][] | null {
  const fields: [string, string][] = [];
  for (const line of yaml.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const key = line.match(/^([^\s#:][^:]*?):(?:\s+(.*))?$/);
    if (key) fields.push([key[1].replace(/^(["'])(.*)\1$/, '$2'), key[2] ?? '']);
    else if (/^\s/.test(line) && fields.length) {
      const last = fields[fields.length - 1];
      last[1] += `\n${line}`; // (after an empty value too: the value then starts on its own line)
    } else return null; // (not a simple map: shown as it is)
  }
  return fields;
}

/** A value: a quoted string loses its quotes, a block keeps its lines, as written. */
function fieldValue(value: string): string {
  const v = value.replace(/^(["'])([\s\S]*)\1$/, '$2');
  if (!v.includes('\n')) return esc(v);
  const lines = v.split('\n');
  const first = lines[0].trim();
  const rest = lines.slice(1); // (the first line: what follows the key)
  const indent = Math.min(...rest.filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length));
  const body = rest.map((l) => l.slice(indent)).join('\n');
  const items = body.split('\n').every((l) => /^- /.test(l)) ? body.split('\n').map((l) => l.slice(2)) : null;
  if (items && !first) return `<ul>${items.map((i) => `<li>${esc(i.replace(/^(["'])(.*)\1$/, '$2'))}</li>`).join('')}</ul>`;
  if (/^>[+-]?$/.test(first)) return esc(body.replace(/\n(?!\n)/g, ' ')); // (folded: one paragraph)
  if (/^\|[+-]?$/.test(first)) return `<pre>${esc(body)}</pre>`; // (literal: its lines)
  return `<pre>${esc(first ? `${first}\n${body}` : body)}</pre>`; // (a map, or anything else: as written)
}

/** The front matter as a table of its fields (as GitHub shows it), or its text when it is not a plain map. */
function frontMatterHtml(yaml: string): string {
  const fields = frontFields(yaml);
  if (!fields?.length) return yaml.trim() ? `<pre class="front-matter"><code>${esc(yaml)}</code></pre>` : '';
  const rows = fields.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${fieldValue(v)}</td></tr>`).join('');
  return `<table class="front-matter"><tbody>${rows}</tbody></table>\n`;
}

/** lines: each block says the lines of the source it comes from (data-lines="12-14"), to find those a link points at. */
export function documentHtml(src: string, { lines = false } = {}): string {
  src = src.replace(/\r\n?/g, '\n');
  const front = src.match(FRONT_MATTER);
  if (!front) return renderMarkdown(src, { forAnswer: false, firstLine: lines ? 1 : undefined });
  const height = front[0].trimEnd().split('\n').length;
  const head = frontMatterHtml(front[1]);
  return (lines ? head.replace(/^<\w+/, `$& data-lines="1-${height}"`) : head)
    + renderMarkdown(src.slice(front[0].length), { forAnswer: false, firstLine: lines ? height + 1 : undefined });
}

/** A text file as a page: its paragraphs wrapped, its web addresses as links, each with its lines (as documentHtml). */
export function proseHtml(text: string): string {
  const linked = (s: string) => esc(s).replace(/\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g, (url) => `<a href="${url}">${url}</a>`);
  const out: string[] = [];
  let par: string[] = [];
  const end = (next: number) => { // (next: the line after the paragraph)
    if (par.length) out.push(`<p data-lines="${next - par.length}-${next - 1}">${par.map(linked).join('<br>')}</p>`);
    par = [];
  };
  const rows = text.replace(/\r\n?/g, '\n').split('\n');
  rows.forEach((row, i) => { if (row.trim()) par.push(row); else end(i + 1); });
  end(rows.length + 1);
  return out.join('');
}

/**
 * Among blocks and their lines (in the order of the page), those that lines from–to touch; on a blank line
 * between two blocks, the one before it.
 */
export function blocksAt<T extends { from: number; to: number }>(blocks: T[], { from, to }: { from: number; to: number }): T[] {
  const touched = blocks.filter((b) => b.from <= to && b.to >= from);
  return touched.length ? touched : blocks.filter((b) => b.to < from).slice(-1);
}
