import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowserServer, TOOLS, type BrowserDriver } from '../src/browser-mcp.ts';
import { browserUrl } from '../src/browser-url.ts';
import { list, rec, str } from '../src/unknown.ts';

/** A browser that records what it is asked, per conversation. */
function fakeDriver() {
  const calls: [string, string, unknown][] = [];
  const note = (name: string) => async (key: string, arg: unknown = null) => {
    calls.push([key, name, arg]);
    return `${name} ok`;
  };
  const d: BrowserDriver = {
    navigate: note('navigate'), snapshot: note('snapshot'), click: note('click'), type: async (key, text, opts) => { calls.push([key, 'type', { text, ...opts }]); return 'typed'; },
    press: note('press'), scroll: note('scroll'), evaluate: note('evaluate'), console: note('console'), wait: note('wait'),
    screenshot: async () => ({ data: 'AAAA', mimeType: 'image/jpeg' }),
  };
  return { d, calls };
}

async function rpc(url: string, headers: Record<string, string>, body: unknown, extra: Record<string, string> = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers, ...extra }, body: JSON.stringify(body) });
  return { status: res.status, body: res.status === 200 ? rec(await res.json()) : null };
}

test('the browser server speaks MCP: initialize, the tools, a call to the conversation of its address', async (t) => {
  const { d, calls } = fakeDriver();
  const server = await startBrowserServer(d);
  t.after(() => server.close());
  const { url, headers } = server.endpoint('conv/1');
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/conv%2F1$/);

  const init = await rpc(url, headers, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } } });
  assert.equal(init.status, 200);
  const r = rec(init.body?.result);
  assert.equal(r.protocolVersion, '2025-03-26'); // (the client's version, echoed)
  assert.deepEqual(rec(r.serverInfo).name, 'poney');
  assert.equal((await rpc(url, headers, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);

  const tools = list(rec((await rpc(url, headers, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).body?.result).tools).map((x) => str(rec(x).name));
  assert.deepEqual(tools, TOOLS.map((x) => x.name));

  const nav = await rpc(url, headers, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: ' example.com ' } } });
  assert.deepEqual(rec(nav.body?.result).content, [{ type: 'text', text: 'navigate ok' }]);
  assert.deepEqual(calls.at(-1), ['conv/1', 'navigate', 'example.com']);

  await rpc(url, headers, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_type', arguments: { text: 'bonjour', ref: 2, submit: true } } });
  assert.deepEqual(calls.at(-1), ['conv/1', 'type', { text: 'bonjour', ref: 2, clear: false, submit: true }]);

  const shot = await rpc(url, headers, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } });
  assert.deepEqual(rec(shot.body?.result).content, [{ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }]);
});

test('the browser server: a failing tool is a tool error, not a protocol one; strangers are refused', async (t) => {
  const { d } = fakeDriver();
  d.click = async () => { throw new Error('Pas d’élément [9]'); };
  const server = await startBrowserServer(d);
  t.after(() => server.close());
  const { url, headers } = server.endpoint('c');
  const failed = await rpc(url, headers, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_click', arguments: { ref: 9 } } });
  assert.equal(rec(failed.body?.result).isError, true);
  assert.match(JSON.stringify(rec(failed.body?.result).content), /Pas d’élément/);
  const unknown = await rpc(url, headers, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'rm_rf' } });
  assert.equal(rec(unknown.body?.error).code, -32602);
  // (no token, a page of a browser, a GET for a stream: refused)
  assert.equal((await rpc(url, {}, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).status, 401);
  assert.equal((await rpc(url, headers, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(url, { headers })).status, 405);
});

test('an address typed in the browser bar', () => {
  assert.equal(browserUrl('localhost:5173/app'), 'http://localhost:5173/app');
  assert.equal(browserUrl('127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(browserUrl('example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(browserUrl('https://x.dev'), 'https://x.dev');
  assert.equal(browserUrl('poney navigateur'), 'https://www.google.com/search?q=poney%20navigateur');
  assert.equal(browserUrl('file:///etc/passwd'), 'https://www.google.com/search?q=file%3A%2F%2F%2Fetc%2Fpasswd');
  assert.equal(browserUrl(''), 'about:blank');
});

/** The bridge agy starts, with this environment: the answers to these lines. */
async function bridge(env: Record<string, string>, lines: unknown[]) {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [new URL('../src/browser-bridge.ts', import.meta.url).pathname], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const out: unknown[] = [];
  let buf = '';
  const done = new Promise<void>((resolve) => child.stdout.on('data', (d: Buffer) => {
    buf += String(d);
    const parts = buf.split('\n');
    buf = parts.pop() ?? '';
    for (const l of parts) if (l.trim()) out.push(JSON.parse(l));
    if (out.length >= lines.filter((m) => 'id' in rec(m)).length) resolve();
  }));
  for (const m of lines) child.stdin.write(`${JSON.stringify(m)}\n`);
  await done;
  child.kill();
  return out.map(rec).sort((a, b) => Number(a.id) - Number(b.id)); // (by id: the answers come as they are ready)
}

test('the bridge for Antigravity: with Poney\'s address, the conversation\'s browser; without, no tools', async (t) => {
  const { d, calls } = fakeDriver();
  const server = await startBrowserServer(d);
  t.after(() => server.close());
  const { url, headers } = server.endpoint('conv-agy');
  const env = { PONEY_BROWSER_URL: url, PONEY_BROWSER_TOKEN: headers.Authorization.replace('Bearer ', '') };
  const [init, call] = await bridge(env, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'a.dev' } } },
  ]);
  assert.equal(rec(rec(init.result).serverInfo).name, 'poney');
  assert.deepEqual(rec(call.result).content, [{ type: 'text', text: 'navigate ok' }]);
  assert.deepEqual(calls.at(-1), ['conv-agy', 'navigate', 'a.dev']);
  const [, listed] = await bridge({ PONEY_BROWSER_URL: '', PONEY_BROWSER_TOKEN: '' }, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  assert.deepEqual(rec(listed.result).tools, []);
});
