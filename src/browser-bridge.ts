// Poney's browser for Antigravity: agy reads MCP servers only from its global configuration, which cannot name a
// conversation (nor the port and token, new at each launch). So the configuration names this bridge, a stdio MCP
// server that agy starts; Poney runs agy with PONEY_BROWSER_URL and PONEY_BROWSER_TOKEN for the conversation, and
// the bridge passes each message to that address. Run by agy outside Poney, it has no tools.
// (run by Electron as Node: ELECTRON_RUN_AS_NODE=1 <electron> dist/browser-bridge.js)
import { createInterface } from 'node:readline';
import { errorMessage, isRecord, parseJson, rec, str } from './unknown.ts';

const url = process.env.PONEY_BROWSER_URL ?? '';
const token = process.env.PONEY_BROWSER_TOKEN ?? '';

const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);

/** Without Poney: a server with no tools (agy lists it, and nothing else happens). */
function alone(msg: Record<string, unknown>) {
  if (!('id' in msg)) return;
  const version = str(rec(msg.params).protocolVersion) || '2025-06-18';
  if (msg.method === 'initialize') write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'poney', version: '1.0.0' } } });
  else if (msg.method === 'tools/list') write({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
  else if (msg.method === 'ping') write({ jsonrpc: '2.0', id: msg.id, result: {} });
  else write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Poney is not running this agent: no browser.' } });
}

async function forward(msg: Record<string, unknown>) {
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` }, body: JSON.stringify(msg) });
    if (res.status === 200) write(await res.json());
    else if ('id' in msg && res.status !== 202) write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: `Poney's browser answered ${res.status}.` } });
  } catch (e) {
    if ('id' in msg) write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: `Poney's browser cannot be reached: ${errorMessage(e)}` } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg: unknown;
  try { msg = parseJson(line); } catch { return; }
  if (!isRecord(msg)) return;
  if (url && token) void forward(msg);
  else alone(msg);
});
