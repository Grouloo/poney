// Poney's browser, for the harnesses that test in it (Claude, Antigravity): a small MCP server over HTTP on
// 127.0.0.1, one address per conversation (`/mcp/<conversation>`), so each drives its own conversation's browser.
// Stateless "streamable HTTP": every JSON-RPC request gets its answer as JSON; nothing is pushed. A question to a
// notebook can take minutes: its answer comes as a stream kept alive meanwhile, for the clients that take one.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { describeNotebooks, type Knowledge } from './notebooks.ts';
import { errorMessage, isRecord, isString, num, parseJson, rec, str } from './unknown.ts';

/** What a tool gives back, as MCP contents. */
export type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** What the browser of one conversation can do: the window (Electron) implements it, the tests fake it. */
export interface BrowserDriver {
  navigate(key: string, target: string): Promise<string>;
  snapshot(key: string): Promise<string>;
  click(key: string, target: { ref?: number; x?: number; y?: number }): Promise<string>;
  type(key: string, text: string, opts: { ref?: number; submit?: boolean; clear?: boolean }): Promise<string>;
  press(key: string, keys: string): Promise<string>;
  scroll(key: string, opts: { ref?: number; dy: number }): Promise<string>;
  screenshot(key: string): Promise<{ data: string; mimeType: string }>;
  evaluate(key: string, expression: string): Promise<string>;
  console(key: string, clear: boolean): Promise<string>;
  wait(key: string, opts: { text?: string; ms?: number }): Promise<string>;
}

type Schema = { type: 'object'; properties: Record<string, unknown>; required?: string[] };
type Tool = { name: string; description: string; inputSchema: Schema; run: (d: BrowserDriver, key: string, a: Record<string, unknown>) => Promise<ToolContent[]> };

const text = (t: string): ToolContent[] => [{ type: 'text', text: t }];
const ref = { type: 'integer', description: 'The number of an element in the last browser_snapshot.' };
const optRef = (a: Record<string, unknown>) => (typeof a.ref === 'number' ? a.ref : undefined);

/** The tools, kept few and short: their descriptions go into every request of the harness. */
export const TOOLS: Tool[] = [
  {
    name: 'browser_navigate',
    description: 'Open a URL in the browser panel the user sees in Poney (the page stays open for them). Also "back", "forward" or "reload". Returns the title and the address.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    run: async (d, key, a) => text(await d.navigate(key, str(a.url).trim())),
  },
  {
    name: 'browser_snapshot',
    description: 'The page as text: its title, address, visible text, and its interactive elements numbered [n] for the other tools.',
    inputSchema: { type: 'object', properties: {} },
    run: async (d, key) => text(await d.snapshot(key)),
  },
  {
    name: 'browser_click',
    description: 'Click an element by its number from browser_snapshot, or a point (x, y) of the page in CSS pixels.',
    inputSchema: { type: 'object', properties: { ref, x: { type: 'number' }, y: { type: 'number' } } },
    run: async (d, key, a) => text(await d.click(key, { ref: optRef(a), ...(typeof a.x === 'number' && typeof a.y === 'number' ? { x: a.x, y: a.y } : {}) })),
  },
  {
    name: 'browser_type',
    description: 'Type text into an element (by number) or into the focused one. clear empties it first, submit presses Enter after.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, ref, clear: { type: 'boolean' }, submit: { type: 'boolean' } }, required: ['text'] },
    run: async (d, key, a) => text(await d.type(key, str(a.text), { ref: optRef(a), clear: a.clear === true, submit: a.submit === true })),
  },
  {
    name: 'browser_press',
    description: 'Press keys in the page, e.g. "Enter", "Escape", "Tab", "ArrowDown", "Meta+A".',
    inputSchema: { type: 'object', properties: { keys: { type: 'string' } }, required: ['keys'] },
    run: async (d, key, a) => text(await d.press(key, str(a.keys))),
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the page (or an element by number) by dy CSS pixels; negative goes up.',
    inputSchema: { type: 'object', properties: { dy: { type: 'number' }, ref }, required: ['dy'] },
    run: async (d, key, a) => text(await d.scroll(key, { ref: optRef(a), dy: num(a.dy, 600) })),
  },
  {
    name: 'browser_screenshot',
    description: 'A picture of the page as shown.',
    inputSchema: { type: 'object', properties: {} },
    run: async (d, key) => [{ type: 'image', ...(await d.screenshot(key)) }],
  },
  {
    name: 'browser_evaluate',
    description: 'Run JavaScript in the page and return its result as JSON (an awaited promise too).',
    inputSchema: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'] },
    run: async (d, key, a) => text(await d.evaluate(key, str(a.expression))),
  },
  {
    name: 'browser_console',
    description: 'The page\'s console messages and errors since it loaded. clear empties the list after.',
    inputSchema: { type: 'object', properties: { clear: { type: 'boolean' } } },
    run: async (d, key, a) => text(await d.console(key, a.clear === true)),
  },
  {
    name: 'browser_wait',
    description: 'Wait until the page shows a text (up to 30 s), or for ms milliseconds.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, ms: { type: 'number' } } },
    run: async (d, key, a) => text(await d.wait(key, { ...(isString(a.text) && a.text ? { text: a.text } : {}), ...(typeof a.ms === 'number' ? { ms: a.ms } : {}) })),
  },
];

/** A call to the browser panel's tools (any harness), as the arguments of its card: what it does, and to what. */
export function browserArgs(action: string, i: Record<string, unknown>): Record<string, string> {
  const ref = typeof i.ref === 'number' ? `[${i.ref}]` : undefined;
  const detail = action === 'navigate' ? str(i.url)
    : action === 'type' ? [ref, JSON.stringify(str(i.text).slice(0, 80))].filter(Boolean).join(' ')
      : action === 'click' ? ref ?? (typeof i.x === 'number' ? `(${i.x}, ${i.y})` : '')
        : action === 'press' ? str(i.keys)
          : action === 'evaluate' ? str(i.expression).replace(/\s+/g, ' ').slice(0, 120)
            : action === 'wait' ? str(i.text) || (typeof i.ms === 'number' ? `${i.ms} ms` : '')
              : action === 'scroll' ? `${num(i.dy)} px` : '';
  return { action, ...(action === 'navigate' ? { url: str(i.url) } : {}), detail };
}

/** The knowledge base as a tool, when it has notebooks: what each holds is in its description. */
const NOTEBOOK_TOOL = 'notebook_ask';
const notebookTool = (k: Knowledge) => ({
  name: NOTEBOOK_TOOL,
  description: `Ask a question to a notebook of the user's knowledge base (Gemini Notebook) and wait for its answer, which comes from the notebook's own documents, with its sources. It can take a minute. The notebooks:\n${describeNotebooks(k.notebooks())}`,
  inputSchema: {
    type: 'object',
    properties: { name: { type: 'string', description: 'The name of the notebook' }, question: { type: 'string', description: 'A complete question: the notebook does not see this conversation' } },
    required: ['name', 'question'],
  },
});

/** A call to one of Poney's tools by a harness, as the tool and the arguments of its card; null for another name. */
export function poneyTool(name: string, i: Record<string, unknown>): { tool: string; args: Record<string, string> } | null {
  if (name === NOTEBOOK_TOOL) return { tool: 'notebook', args: { name: str(i.name), question: str(i.question) } };
  const action = /^browser_(\w+)$/.exec(name);
  return action ? { tool: 'browser', args: browserArgs(action[1], i) } : null;
}

/** The MCP server's name, as the harnesses prefix its tools (Claude: `mcp__poney__browser_navigate`). */
export const SERVER_NAME = 'poney';
const PROTOCOL = '2025-06-18';
const TOOL_TIMEOUT = 60_000;

type RpcResult = { result: unknown } | { error: { code: number; message: string } };

/** One JSON-RPC message for the conversation `key`; null for a notification (nothing to answer). */
export async function handleRpc(driver: BrowserDriver, key: string, msg: unknown, knowledge: Knowledge | null = null, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  const m = rec(msg);
  const method = str(m.method);
  if (!('id' in m)) return null; // (notifications/initialized and the like)
  const answer = (r: RpcResult) => ({ jsonrpc: '2.0', id: m.id, ...r });
  const params = rec(m.params);
  const notebooks = knowledge?.notebooks().length ? knowledge : null;
  if (method === 'initialize') {
    return answer({ result: {
      protocolVersion: str(params.protocolVersion) || PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: '1.0.0' },
      instructions: 'The browser panel of Poney, beside this conversation: the user sees what you do there, and can select text in it. Use it to test web pages and apps (a local dev server too).'
        + (notebooks ? ' The notebook tool asks the user\'s knowledge base: use it when a question is about what its notebooks hold.' : ''),
    } });
  }
  if (method === 'ping') return answer({ result: {} });
  if (method === 'tools/list') return answer({ result: { tools: [...TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), ...(notebooks ? [notebookTool(notebooks)] : [])] } });
  if (method === 'tools/call') {
    if (notebooks && params.name === NOTEBOOK_TOOL) { // (it has its own time limit, longer)
      const args = rec(params.arguments);
      try {
        return answer({ result: { content: text(await notebooks.ask(key, str(args.name), str(args.question), signal)) } });
      } catch (e) {
        return answer({ result: { content: text(errorMessage(e)), isError: true } });
      }
    }
    const tool = TOOLS.find((t) => t.name === str(params.name));
    if (!tool) return answer({ error: { code: -32602, message: `Unknown tool: ${str(params.name)}` } });
    try {
      // (a page that never answers does not hold the harness: the tool fails, the harness goes on)
      const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${tool.name} : pas de réponse de la page après ${TOOL_TIMEOUT / 1000} s.`)), TOOL_TIMEOUT).unref());
      return answer({ result: { content: await Promise.race([tool.run(driver, key, rec(params.arguments)), late]) } });
    } catch (e) {
      return answer({ result: { content: text(errorMessage(e)), isError: true } });
    }
  }
  return answer({ error: { code: -32601, message: `Method not found: ${method}` } });
}

const MAX_BODY = 4 * 1024 * 1024;

export type BrowserServer = {
  /** The address and headers a harness uses for the conversation `key`. */
  endpoint(key: string): { url: string; headers: Record<string, string> };
  close(): Promise<void>;
};

/** Starts the server on a free port of 127.0.0.1; every request needs its token (other programs of the machine cannot drive it). */
export async function startBrowserServer(driver: BrowserDriver, { port = 0, knowledge = null }: { port?: number; knowledge?: Knowledge | null } = {}): Promise<BrowserServer> {
  const token = randomBytes(24).toString('hex');
  const server = http.createServer((req, res) => {
    const reply = (status: number, body?: unknown) => {
      res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const match = /^\/mcp\/([^/?#]+)/.exec(req.url ?? '');
    if (!match) return reply(404);
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401);
    // (a page of the browser itself cannot reach it: no CORS, and a browser always sends an Origin)
    if (req.headers.origin) return reply(403);
    if (req.method === 'DELETE') return reply(200); // (the end of a session: there are none)
    if (req.method !== 'POST') return reply(405); // (no stream from the server)
    let key: string;
    try { key = decodeURIComponent(match[1]); } catch { return reply(400); }
    const gone = new AbortController(); // (the harness stopped: what it asked stops too)
    res.on('close', () => { if (!res.writableEnded) gone.abort(); });
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on('end', async () => {
      let body: unknown;
      try { body = parseJson(Buffer.concat(chunks).toString('utf8')); } catch { return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      const batch = Array.isArray(body);
      const items: unknown[] = Array.isArray(body) ? body : [body];
      const slow = items.some((m) => rec(m).method === 'tools/call' && rec(rec(m).params).name === NOTEBOOK_TOOL) && (req.headers.accept ?? '').includes('text/event-stream');
      if (slow) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(': waiting\n\n');
      }
      const alive = slow ? setInterval(() => res.write(': waiting\n\n'), 10_000) : undefined;
      const answers = (await Promise.all(items.map((m) => handleRpc(driver, key, m, knowledge, gone.signal)))).filter(isRecord);
      clearInterval(alive);
      if (slow) return res.end(answers.map((a) => `event: message\ndata: ${JSON.stringify(a)}\n\n`).join(''));
      if (!answers.length) return reply(202);
      reply(200, batch ? answers : answers[0]);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const at = typeof address === 'object' && address ? address.port : port;
  return {
    endpoint: (key) => ({ url: `http://127.0.0.1:${at}/mcp/${encodeURIComponent(key)}`, headers: { Authorization: `Bearer ${token}` } }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
