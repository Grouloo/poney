import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { Agent } from '../src/agent/agent.ts';
import { toolView } from '../src/agent/antigravity.ts';
import { NotebookAgent, notebookError } from '../src/agent/notebook.ts';
import { buildSystemPrompt, normalizeToolCalls, parseActions, toolSchemas } from '../src/agent/protocol.ts';
import { handleRpc, poneyTool, startBrowserServer, type BrowserDriver } from '../src/browser-mcp.ts';
import { list, parseJson, rec, str } from '../src/unknown.ts';
import { cfg } from './helpers.ts';
import type { AgentEvent, Config, Notebook } from '../src/types.ts';
import { answerMarkdown, askNotebook, findNotebook, Knowledge, notebookId, notebooksOf, notebookUrl, type NotebookPage } from '../src/notebooks.ts';

const ID = '1e5735b3-7868-44e5-927d-ad7f8d69d5ae';
const NB = { id: ID, name: 'Yellowstone', about: 'The park' };

test('a notebook is read from its link, under both names of the site', () => {
  assert.equal(notebookId(notebookUrl(ID)), ID);
  assert.equal(notebookId(`notebooklm.google.com/notebook/${ID.toUpperCase()}?authuser=1`), ID);
  assert.equal(notebookId(`https://example.com/notebook/${ID}`), null);
  assert.equal(notebookId('https://notebook.google.com/'), null);
  assert.equal(notebookId('nothing'), null);
});

test('the notebooks of the settings are narrowed: malformed and repeated ones left out', () => {
  assert.deepEqual(notebooksOf([{ id: ID, name: ' A\nB ', about: 3 }, { id: ID, name: 'again' }, { id: `${ID}/x` }, null]), [{ id: ID, name: 'A B', about: '' }]);
  assert.deepEqual(notebooksOf('x'), []);
});

test('an agent names a notebook exactly, by a part, or not at all when there is one', () => {
  const two = [NB, { id: 'b', name: 'Cooking', about: '' }];
  assert.equal(findNotebook([NB]), NB);
  assert.equal(findNotebook(two, 'yellowstone'), NB);
  assert.equal(findNotebook(two, 'yellow'), NB);
  assert.throws(() => findNotebook(two), /"Yellowstone", "Cooking"/);
  assert.throws(() => findNotebook(two, 'cars'), /No notebook named "cars"/);
  assert.throws(() => findNotebook([]), /empty/);
});

test('an answer becomes Markdown: table, headings, nested lists, marks and sources', () => {
  const tree = [
    ['table', [['tr', [['th', [['p', ['Zone']]]], ['th', [['p', ['Why']]]]]], ['tr', [['td', [['p', [['b', ['Norris']]]]]], ['td', [['p', ['hot | acid']]]]]]]],
    ['h3', ['Safety']],
    ['ol', [['li', [['b', ['Stay']], ' on paths ', { cite: '1', from: '1: 242: Geology' }]], ['li', ['Animals :', ['ul', [['li', ['Bears']], ['li', [['i', ['Wolves ']], 'too']]]]]]]],
    ['p', ['End', { cite: '1', from: '' }, { cite: '2', from: '2: Fire.pdf' }, '.']],
    ['pre', ['a\n  b']],
    ['p', [['a', ['Book'], 'https://www.google.com/url?sa=E&q=https%3A%2F%2Fexample.com%2Fb%3Fid%3D1']]],
  ];
  assert.equal(answerMarkdown(tree), [
    '| Zone | Why |\n| --- | --- |\n| **Norris** | hot \\| acid |',
    '### Safety',
    '1. **Stay** on paths [1]\n2. Animals :\n   - Bears\n   - *Wolves* too',
    'End[1][2].',
    '```\na\n  b\n```',
    '[Book](https://example.com/b?id=1)',
    'Sources in the notebook:\n[1] 242: Geology\n[2] Fire.pdf',
  ].join('\n\n'));
});

/** A page that answers its scripts as Google's does: each look at the answer is the next of `looks`. */
function fakePage({ state = {}, looks = [], takes = true }: { state?: Record<string, unknown>; looks?: unknown[]; takes?: boolean }) {
  const ran: string[] = [];
  const page: NotebookPage = {
    load: async (url) => { ran.push(`load ${url}`); },
    run: async (code) => {
      if (code.includes('location.host')) return { host: 'notebook.google.com', path: `/notebook/${ID}`, title: 'Park - Gemini Notebook', ready: true, idle: true, pairs: 2, ...state };
      if (code.includes('data-poney-old\', \'\'')) { ran.push(`ask ${/set\("(.*)"\)/.exec(code)?.[1]}`); return takes; }
      if (code.includes('walk')) return looks.length > 1 ? looks.shift() : looks[0];
      throw new Error('unknown script');
    },
  };
  return { page, ran };
}
const quick = { every: 2, loadTimeout: 5000, timeout: 5000 }; // (wide: a busy machine is slow)

test('a question waits for the whole answer, not for its beginning', async () => {
  const { page, ran } = fakePage({ looks: [
    { started: false }, { started: true, idle: false, done: false, tree: [] },
    { started: true, idle: true, done: false, tree: [['p', ['Half']]] }, { started: true, idle: true, done: true, tree: [['p', ['Whole']]] },
  ] });
  assert.equal(await askNotebook(page, ID, 'Why "hot"?', quick), 'Whole');
  assert.deepEqual(ran, ['ask Why \\"hot\\"?']); // (already on the notebook: not loaded again)
});

test('signed out, no access, no source, no end: each says so', async () => {
  await assert.rejects(askNotebook(fakePage({ state: { host: 'accounts.google.com', path: '/v3/signin' } }).page, ID, 'q', quick), /not signed in to Google/);
  await assert.rejects(askNotebook(fakePage({ state: { path: '/' } }).page, ID, 'q', { ...quick, patience: 10 }), /cannot be opened/);
  await assert.rejects(askNotebook(fakePage({ takes: false }).page, ID, 'q', quick), /no source/);
  const slow = fakePage({ looks: [{ started: true, idle: false }] });
  await assert.rejects(askNotebook(slow.page, ID, 'q', { ...quick, timeout: 60 }), /did not finish/);
});

test('the user stops: the agent does not wait for the notebook', async () => {
  const { page } = fakePage({ looks: [{ started: true, idle: false }] });
  const stop = new AbortController();
  const asked = askNotebook(page, ID, 'q', { every: 2, signal: stop.signal });
  setTimeout(() => stop.abort(), 40);
  await assert.rejects(asked, { name: 'AbortError' });
});

test('two questions to one notebook go one after the other, a failed one holding nothing back', async () => {
  let [now, most, n] = [0, 0, 0];
  const k = new Knowledge({ notebooks: () => [NB], page: async () => {
    most = Math.max(most, ++now);
    await new Promise((r) => setTimeout(r, 5));
    now--;
    if (!n++) throw new Error('closed');
    return { ...fakePage({ looks: [{ started: true, idle: true, done: true, tree: ['ok'] }] }).page };
  } });
  const [a, b] = await Promise.allSettled([k.ask('c1', '', 'one'), k.ask('c2', 'yellowstone', 'two')]);
  assert.equal(a.status, 'rejected');
  assert.deepEqual(b, { status: 'fulfilled', value: 'ok' });
  assert.equal(most, 1);
});

test('stopped while it waits for its turn: it does not wait for the question before it', async () => {
  const k = new Knowledge({ notebooks: () => [NB], page: () => new Promise(() => {}) });
  void k.ask('c1', '', 'one');
  const stop = new AbortController();
  const second = k.ask('c2', '', 'two', stop.signal);
  stop.abort();
  await assert.rejects(second, { name: 'AbortError' });
});

// ---------- as the model of a conversation ----------
function talk(ask: NotebookAgent['ask']) {
  const events: AgentEvent[] = [];
  const a = new NotebookAgent({ cwd: '/p', ask }).on('event', (e) => events.push(e));
  a.choice = { engine: 'notebook', model: 'n1' };
  return { a, events, types: () => events.map((e) => e.type) };
}

test('a notebook as the model: the message is asked as is, its answer shown', async () => {
  const asked: string[] = [];
  const { a, events, types } = talk(async (id, question) => { asked.push(`${id} ${question}`); return 'Hot [1]\n\nSources in the notebook:\n[1] Guide'; });
  const turn = a.send('Why?', { turnId: 't1' });
  assert.equal(a.running, true);
  await assert.rejects(a.send('Again?'), /déjà/);
  await turn;
  assert.deepEqual(asked, ['n1 Why?']);
  assert.deepEqual(types(), ['turn_start', 'assistant_start', 'model_status', 'assistant_end', 'final', 'turn_end']);
  const end = events.find((e) => e.type === 'assistant_end');
  assert.equal(end?.type === 'assistant_end' && end.text, 'Hot [1]\n\nSources du notebook :\n[1] Guide');
  await a.send('And then?', { turnId: 't2' });
  a.rewind('t2');
  assert.deepEqual(a.messages.map((m) => m.role), ['user', 'assistant']);
  a.rewind('t1');
  assert.deepEqual([a.messages, a.checkpoints, a.running], [[], [], false]);
});

test('a notebook as the model: stopped or failed, the turn ends and says why, in French', async () => {
  const stopped = talk((_id, _q, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('x')))));
  const turn = stopped.a.send('Why?');
  stopped.a.stop();
  await turn;
  const last = stopped.events.at(-1);
  assert.equal(last?.type === 'turn_end' && last.reason, 'stopped');
  assert.ok(!stopped.types().includes('error'));
  // (with the errors the knowledge base really gives)
  const failed = talk((_id, q) => askNotebook(fakePage({ state: { host: 'accounts.google.com', path: '/v3/signin' } }).page, ID, q, quick));
  await failed.a.send('Why?');
  const error = failed.events.find((e) => e.type === 'error');
  assert.match(error?.type === 'error' ? error.message : '', /connectez-vous dans Réglages/);
  assert.match(notebookError('The notebook stopped before the end of its answer. What it wrote:\nHalf'), /arrêté avant la fin[\s\S]*Half$/);
  assert.equal(failed.a.running, false);
});

// ---------- as a tool of the agents ----------
const two: Notebook[] = [NB, { id: 'b', name: 'Cooking', about: '' }];

test('the local agents are told of the notebooks only when there are some they may ask', () => {
  const base = { cwd: '/p', platform: 'x' };
  assert.doesNotMatch(buildSystemPrompt(base), /notebook/i);
  assert.match(buildSystemPrompt({ ...base, notebooks: two }), /<notebook name="Yellowstone">[\s\S]*- "Yellowstone": The park\n- "Cooking"/);
  const has = (config: Partial<Config>) => toolSchemas(config).some((t) => t.function.name === 'notebook');
  assert.equal(has({ notebooks: two }), true);
  assert.equal(has({ notebooks: [] }), false);
  assert.equal(has({ notebooks: two, webEnabled: false }), false);
  assert.equal(has({ notebooks: two, torEnabled: true }), false);
});

test('a question to a notebook is parsed, as a tag and as a native call', () => {
  const call = (text: string) => parseActions(text).actions.map((a) => [a.tool, a.args.name, a.args.question?.trim()]);
  assert.deepEqual(call('<notebook name="Yellowstone">Why are springs blue?</notebook>'), [['notebook', 'Yellowstone', 'Why are springs blue?']]);
  assert.deepEqual(call(normalizeToolCalls('<tool_call>{"name": "notebook", "arguments": {"name": "Cooking", "question": "How long?"}}</tool_call>')), [['notebook', 'Cooking', 'How long?']]);
});

test('a local agent asks the notebook, and answers from what it said', async () => {
  const asked: (string | undefined)[][] = [];
  const agent = new Agent({ cwd: os.tmpdir(), config: cfg({ baseUrl: 'http://x', model: 'm', notebooks: two, autoSkills: false }) });
  agent.askNotebook = async (name, question) => { asked.push([name, question.trim()]); return 'Because of bacteria [1].'; };
  const seen: string[] = [];
  agent.streamChat = async function* (opts) {
    seen.push(opts.messages!.at(-1)!.content);
    yield { type: 'text', text: seen.length === 1 ? '<notebook name="Yellowstone">Why colors?</notebook>' : 'Bacteria.' };
    yield { type: 'done', reason: 'stop' };
  };
  await agent.send('Why are the springs colored?');
  assert.deepEqual(asked, [['Yellowstone', 'Why colors?']]);
  assert.match(seen[1], /<result tool="notebook"[\s\S]*Because of bacteria \[1\]/);
});

test('the harnesses get the knowledge base as an MCP tool, when it has notebooks', async () => {
  const driver = {} as BrowserDriver; // (no browser tool is called)
  let notebooks: Notebook[] = [];
  const k = new Knowledge({ notebooks: () => notebooks, page: async () => fakePage({ looks: [{ started: true, idle: true, done: true, tree: ['Yes'] }] }).page });
  const names = async () => list(rec((await handleRpc(driver, 'c', { id: 1, method: 'tools/list' }, k))?.result).tools).map((t) => str(rec(t).name));
  const ask = async (args: object) => rec((await handleRpc(driver, 'c', { id: 1, method: 'tools/call', params: { name: 'notebook_ask', arguments: args } }, k))?.result);
  assert.ok(!(await names()).includes('notebook_ask'));
  notebooks = two;
  assert.ok((await names()).includes('notebook_ask'));
  assert.deepEqual((await ask({ name: 'yellowstone', question: 'Hot?' })).content, [{ type: 'text', text: 'Yes' }]);
  assert.equal((await ask({ name: 'cars', question: 'Fast?' })).isError, true);
});

test('a harness\'s question is shown as one, for Claude and for Antigravity', () => {
  const view = { tool: 'notebook', args: { name: 'Yellowstone', question: 'Hot?' } };
  const input = { name: 'Yellowstone', question: 'Hot?' };
  assert.deepEqual(poneyTool('notebook_ask', input), view);
  assert.deepEqual(toolView('call_mcp_tool', { ServerName: 'poney', ToolName: 'notebook_ask', Arguments: input }, '/p'), view);
});

test('over HTTP, a question answers at once with a stream, to a client that takes one; a client that leaves stops it', async (t) => {
  let stopped = false;
  const k = new Knowledge({ notebooks: () => [NB], page: async () => fakePage({ looks: [] }).page });
  k.ask = (_conversation, _name, question, signal) => new Promise((resolve, reject) => {
    if (question === 'quick') setTimeout(() => resolve('Yes'), 50);
    signal?.addEventListener('abort', () => { stopped = true; reject(new Error('left')); });
  });
  const server = await startBrowserServer({} as BrowserDriver, { knowledge: k });
  t.after(() => server.close());
  const { url, headers } = server.endpoint('c');
  const post = (question: string, accept: string, signal?: AbortSignal) => fetch(url, { method: 'POST', signal, headers: { ...headers, Accept: accept }, body: JSON.stringify({ id: 7, method: 'tools/call', params: { name: 'notebook_ask', arguments: { question } } }) });
  const stream = await post('quick', 'application/json, text/event-stream');
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  const data = /^data: (.*)$/m.exec(await stream.text())?.[1] ?? '';
  assert.deepEqual(rec(rec(parseJson(data)).result).content, [{ type: 'text', text: 'Yes' }]);
  assert.deepEqual(rec(rec(await (await post('quick', 'application/json')).json()).result).content, [{ type: 'text', text: 'Yes' }]);
  const leaving = new AbortController();
  const long = await post('long', 'text/event-stream', leaving.signal);
  leaving.abort();
  await long.text().catch(() => '');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stopped, true);
});
