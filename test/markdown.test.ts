import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markdown, holdUnfinishedLink } from '../src/renderer/markdown.ts';

test('markdown: GitHub tables with alignment and inline formatting, in a scrolling frame', () => {
  const html = markdown('Résultats :\n\n| Nom | Score |\n|:-|---:|\n| **a** | `1\\|2` |\n| b | 3 |\n\nFin.');
  assert.match(html, /<div class="table-wrap"><table>\n<thead>\n<tr>\n<th align="left">Nom<\/th>\n<th align="right">Score<\/th>/);
  assert.match(html, /<td align="left"><strong>a<\/strong><\/td>\n<td align="right"><code>1\|2<\/code><\/td>/);
  assert.match(html, /<\/table><\/div>\n<p>Fin\.<\/p>/);
});

test('markdown: a pipe without separator row is not a table', () => {
  assert.doesNotMatch(markdown('a | b\nc | d'), /<table>/);
});

test('markdown: italics, quotes, numbered and nested lists, line breaks, links', () => {
  const html = markdown('Un *italique* et _aussi_, du **gras**.\n\n> une citation\n> sur deux lignes\n\n1. premier\n2. second\n   - imbriqué\n3. troisième\n\nLigne une\nligne deux, [lien](https://ex.org)');
  assert.match(html, /<em>italique<\/em> et <em>aussi<\/em>, du <strong>gras<\/strong>/);
  assert.match(html, /<blockquote data-md="une citation\nsur deux lignes">\n<p>une citation<br>sur deux lignes<\/p>\n<\/blockquote>/);
  assert.match(html, /<ol>\n<li>premier<\/li>\n<li>second<ul>\n<li>imbriqué<\/li>\n<\/ul>\n<\/li>\n<li>troisième<\/li>\n<\/ol>/);
  assert.match(html, /<p>Ligne une<br>ligne deux, <a href="https:\/\/ex\.org">lien<\/a><\/p>/);
});

test('markdown: a quote carries its own Markdown, to be copied', () => {
  const copied = (src: string) => /<blockquote data-md="([^"]*)"/.exec(markdown(src))?.[1];
  assert.equal(copied('Avant\n\n> Bonjour **Léa**,\n>\n> - un\n> - deux\n\nAprès'), 'Bonjour **Léa**,\n\n- un\n- deux');
  assert.equal(copied('> dehors\n>\n> > dedans'), 'dehors\n\n&gt; dedans');
  assert.equal(copied('> $x < y$ et \\(z\\), "a" <b> `<i>`'), '$x &lt; y$ et \\(z\\), &quot;a&quot; &lt;b&gt; `&lt;i&gt;`');
  assert.match(markdown('> $$x^2$$'), /<blockquote data-md="\$\$x\^2\$\$">\n<span class="math">/);
});

test('markdown: inline and display LaTeX', () => {
  const html = markdown('Soit $E = mc^2$ et \\(x_1\\).\n\n$$\\int_0^1 x\\,dx = \\frac12$$');
  assert.equal((html.match(/class="katex"/g) || []).length, 3);
  assert.match(html, /<span class="math"><span class="katex-display">/);
  assert.doesNotMatch(html, /\$/);
});

test('markdown: prices and code are not math', () => {
  const html = markdown('Ça coûte $5 et $10. Code : `echo $HOME $PATH`');
  assert.doesNotMatch(html, /katex/);
  assert.match(html, /<code>echo \$HOME \$PATH<\/code>/);
});

test('markdown: no raw HTML in an answer; an unclosed formula stays text; bad LaTeX does not throw', () => {
  assert.doesNotMatch(markdown('On a $$x^2'), /katex/);
  assert.match(markdown('$\\frac{$'), /./);
  const html = markdown('<script>alert(1)</script> puis `<b>x</b>` et **gras**');
  assert.match(html, /^<p>&lt;script&gt;alert\(1\)&lt;\/script&gt; puis <code>&lt;b&gt;x&lt;\/b&gt;<\/code> et <strong>gras<\/strong><\/p>/);
  assert.doesNotMatch(html, /<script|<b>/);
});

test('documents: full Markdown with formulas; "$" in code stays code', async () => {
  const { documentHtml } = await import('../src/renderer/document.ts');
  const html = documentHtml('# T\n\n*it* $x^2$ `$HOME`\n\n> quote $$\\sum i$$\n\n```sh\necho $PATH $HOME\n```\n\n1. one\n- [x] done');
  assert.match(html, /<h1>T<\/h1>/);
  assert.match(html, /<em>it<\/em> <span class="katex">/);
  assert.match(html, /<code>\$HOME<\/code>/);
  assert.match(html, /<blockquote>\s*<p>quote <span class="math"><span class="katex-display">/);
  assert.match(html, /<code class="language-sh">echo \$PATH \$HOME/);
  assert.match(html, /<ol>\s*<li>one<\/li>/);
  assert.match(html, /<input checked="" disabled="" type="checkbox"> done/);
});

test('markdown: a link being written is held back until it is whole', () => {
  assert.equal(holdUnfinishedLink('Voir [le fich'), 'Voir ');
  assert.equal(holdUnfinishedLink('Voir [le fichier]'), 'Voir ');
  assert.equal(holdUnfinishedLink('Voir [le fichier](src/a'), 'Voir ');
  assert.equal(holdUnfinishedLink('Voir ![image](a.p'), 'Voir ');
  assert.equal(holdUnfinishedLink('Voir [le fichier](src/a.ts) ici'), 'Voir [le fichier](src/a.ts) ici');
  assert.equal(holdUnfinishedLink('Voir [le fichier](src/a.ts)'), 'Voir [le fichier](src/a.ts)');
  assert.equal(holdUnfinishedLink('- [x] fait'), '- [x] fait');
  assert.equal(holdUnfinishedLink('a[0\nsuite'), 'a[0\nsuite'); // (a line ends it: not a link)
  assert.equal(holdUnfinishedLink('```js\nconst a = b['), '```js\nconst a = b['); // (in code)
  assert.equal(holdUnfinishedLink('le code `a[0'), 'le code `a[0');
});

test('document: the front matter is a table of its fields, not a rule and a heading', async () => {
  const { documentHtml } = await import('../src/renderer/document.ts');
  const html = documentHtml('---\nname: "revue"\ndescription: Relit le code\ntags:\n  - a\n  - "b"\nnote: >\n  sur deux\n  lignes\n---\n# Titre\n');
  assert.match(html, /^<table class="front-matter"><tbody><tr><th>name<\/th><td>revue<\/td><\/tr><tr><th>description<\/th><td>Relit le code<\/td><\/tr>/);
  assert.match(html, /<th>tags<\/th><td><ul><li>a<\/li><li>b<\/li><\/ul><\/td>/);
  assert.match(html, /<th>note<\/th><td>sur deux lignes<\/td>/);
  assert.match(html, /<h1>Titre<\/h1>/);
  assert.doesNotMatch(html, /<hr>|<h2>/);
});

test('document: front matter that is not a plain map is shown as it is; a rule later is still a rule', async () => {
  const { documentHtml } = await import('../src/renderer/document.ts');
  assert.match(documentHtml('---\n- un\n- deux\n---\ntexte'), /^<pre class="front-matter"><code>- un\n- deux<\/code><\/pre><p>texte<\/p>/);
  const plain = documentHtml('# T\n\n---\n\nfin');
  assert.match(plain, /<hr>/);
  assert.doesNotMatch(plain, /front-matter/);
});

const DOC = [
  '---', 'a: 1', '---', // 1-3
  '# T', '', 'para', 'suite', '', // 4, 6-7
  '$$', 'x', 'y', '$$', '', '[x]: http://a', '', // 9-12
  '- un', '  encore', '  - dedans', '  - aussi', '- deux', '', // 16-17, 18, 19, 20
  '| a |', '|---|', '| 1 |', '| 2 |', '', // 22, 24, 25
  '```js', 'let a', '```', '', '> cite', '', 'fin \\(a', '+ b\\) [x]', '', 'dernier', // 27-29, 31, 33-34, 36
].join('\n');

test('document: each block says the lines of the source it comes from, and is otherwise the same', async () => {
  const { documentHtml } = await import('../src/renderer/document.ts');
  const html = documentHtml(DOC, { lines: true });
  assert.deepEqual([...html.matchAll(/data-lines="([^"]*)"/g)].map((m) => m[1]),
    ['1-3', '4-4', '6-7', '9-12', '16-17', '18-18', '19-19', '20-20', '22-22', '24-24', '25-25', '27-29', '31-31', '33-34', '36-36']);
  assert.match(html, /<li data-lines="18-18">dedans/);
  assert.match(html, /<tr data-lines="25-25">\n<td>2/);
  assert.match(html, /<p data-lines="36-36">dernier/);
  assert.equal(html.replace(/ data-lines="[^"]*"/g, ''), documentHtml(DOC));
  assert.deepEqual([...documentHtml(DOC.replace(/\n/g, '\r\n'), { lines: true }).matchAll(/data-lines="([^"]*)"/g)].at(-1)?.[1], '36-36');
});

test('text page: its paragraphs with their lines, addresses as links', async () => {
  const { proseHtml } = await import('../src/renderer/document.ts');
  assert.equal(proseHtml('\nun\ndeux\n\n \ntrois <b> https://a.fr/x.\n'),
    '<p data-lines="2-3">un<br>deux</p><p data-lines="6-6">trois &lt;b&gt; <a href="https://a.fr/x">https://a.fr/x</a>.</p>');
});

test('the blocks lines are in: all those they touch, or the one before a blank line', async () => {
  const { blocksAt } = await import('../src/renderer/document.ts');
  const blocks = [{ from: 1, to: 1 }, { from: 3, to: 5 }, { from: 7, to: 7 }];
  assert.deepEqual(blocksAt(blocks, { from: 4, to: 4 }), [blocks[1]]);
  assert.deepEqual(blocksAt(blocks, { from: 5, to: 9 }), [blocks[1], blocks[2]]);
  assert.deepEqual(blocksAt(blocks, { from: 6, to: 6 }), [blocks[1]]);
  assert.deepEqual(blocksAt([], { from: 6, to: 6 }), []);
});
