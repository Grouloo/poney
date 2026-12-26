// What the address bar suggests: pages, tabs, files, a search.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteVisit, suggest, type VisitedPage } from '../src/renderer/suggest.ts';

const now = 1_800_000_000_000;
const page = (url: string, title = '', over: Partial<VisitedPage> = {}): VisitedPage => ({ url, title, dir: '/p', at: now, count: 1, ...over });
const base = { tabs: [], history: [], files: [], dir: '/p', now };

test('nothing typed: the pages of this project, the most visited first', () => {
  const history = [page('http://a.test/'), page('http://b.test/', 'B', { count: 5 }), page('http://c.test/', '', { dir: '/other', count: 50 })];
  assert.deepEqual(suggest({ ...base, query: '', history }).rows.map((r) => r.kind === 'page' && r.url), ['http://b.test/', 'http://a.test/']);
});

test('the start of a known address is completed: the site first, then the whole address', () => {
  const history = [page('http://localhost:4321/guide/', 'Guide')];
  const site = suggest({ ...base, query: 'loc', history });
  assert.equal(site.completion, 'alhost:4321');
  assert.deepEqual(site.rows[0], { kind: 'page', url: 'http://localhost:4321/', title: '' });
  const whole = suggest({ ...base, query: 'localhost:4321/g', history });
  assert.equal(whole.completion, 'uide');
  assert.deepEqual(whole.rows[0], { kind: 'page', url: 'http://localhost:4321/guide/', title: 'Guide' });
});

test('a scheme or www. typed does not break the completion', () => {
  const history = [page('https://www.example.com/docs')];
  assert.equal(suggest({ ...base, query: 'https://exam', history }).completion, 'ple.com');
});

test('a file named with its extension, or by its path, comes before the site it reads like', () => {
  const files = ['src/app.ts', 'README.md', 'docs/readme-old.md'];
  assert.deepEqual(suggest({ ...base, query: 'readme.md', files }).rows[0], { kind: 'file', path: 'README.md' });
  assert.deepEqual(suggest({ ...base, query: 'src/a', files }).rows[0], { kind: 'file', path: 'src/app.ts' });
  // (a bare word: a search, the files under it)
  const word = suggest({ ...base, query: 'readme', files }).rows;
  assert.equal(word[0].kind, 'search');
  assert.deepEqual(word.slice(1), [{ kind: 'file', path: 'README.md' }, { kind: 'file', path: 'docs/readme-old.md' }]);
});

test('the open tabs are offered once, not again as pages; words may match the title', () => {
  const history = [page('http://a.test/x', 'Mon tableau de bord'), page('http://b.test/y', 'Tableau')];
  const { rows } = suggest({ ...base, query: 'tableau', history, tabs: [{ url: 'http://a.test/x', title: 'Mon tableau de bord' }] });
  assert.deepEqual(rows.map((r) => r.kind), ['search', 'tab', 'page']);
  assert.deepEqual(rows[2], { kind: 'page', url: 'http://b.test/y', title: 'Tableau' });
});

test('a page visited again moves up and counts, per project; its title is kept', () => {
  let h = noteVisit([], { url: 'u', title: 'T', dir: '/p', at: 1 });
  h = noteVisit(h, { url: 'v', title: '', dir: '/p', at: 2 });
  h = noteVisit(h, { url: 'u', title: '', dir: '/p', at: 3 });
  h = noteVisit(h, { url: 'u', title: '', dir: '/q', at: 4 });
  assert.deepEqual(h.map((p) => [p.url, p.dir, p.title, p.count]), [['u', '/q', '', 1], ['u', '/p', 'T', 2], ['v', '/p', '', 1]]);
});
