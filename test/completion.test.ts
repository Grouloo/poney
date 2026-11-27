import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { streamChat } from '../src/agent/llm.ts';
import { rec } from '../src/unknown.ts';
import type { ModelChunk } from '../src/types.ts';

/** A model server that answers /v1/completions (SSE) and /api/generate (lines of JSON), and keeps what it was asked. */
async function fakeServer() {
  const asked: { url: string; body: Record<string, unknown> }[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d: Buffer) => { raw += d.toString(); });
    req.on('end', () => {
      const body = rec(JSON.parse(raw || '{}'));
      asked.push({ url: req.url ?? '', body });
      if (req.url === '/v1/completions') {
        res.setHeader('content-type', 'text/event-stream');
        for (const text of [' la suite', ' du texte.']) res.write(`data: ${JSON.stringify({ choices: [{ text }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ text: '', finish_reason: 'length' }], usage: { prompt_tokens: 4, completion_tokens: 2 } })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else if (req.url === '/api/generate') {
        for (const response of [' la suite', ' du texte.']) res.write(`${JSON.stringify({ response, done: false })}\n`);
        res.end(`${JSON.stringify({ response: '', done: true, done_reason: 'stop', prompt_eval_count: 4, eval_count: 2 })}\n`);
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, asked, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const collect = async (chunks: AsyncIterable<ModelChunk>) => {
  const out: ModelChunk[] = [];
  for await (const c of chunks) out.push(c);
  return out;
};
const textOf = (chunks: ModelChunk[]) => chunks.map((c) => (c.type === 'text' ? c.text : '')).join('');

test('text completion: an OpenAI-compatible server continues the text as it is, on /v1/completions', async () => {
  const s = await fakeServer();
  try {
    const chunks = await collect(streamChat({ provider: 'openai', baseUrl: s.base, model: 'm', prompt: 'Il était une fois', maxTokens: 50, completion: true }));
    assert.equal(textOf(chunks), ' la suite du texte.');
    assert.deepEqual(chunks.at(-1), { type: 'done', reason: 'length' });
    assert.equal(s.asked[0].url, '/v1/completions');
    assert.equal(s.asked[0].body.prompt, 'Il était une fois'); // (no chat template around it)
    assert.equal(s.asked[0].body.max_tokens, 50);
    assert.equal(s.asked[0].body.messages, undefined);
  } finally {
    await s.close();
  }
});

test('text completion: Ollama continues the text in raw mode, on /api/generate', async () => {
  const s = await fakeServer();
  try {
    const chunks = await collect(streamChat({ provider: 'ollama', baseUrl: s.base, model: 'm', prompt: 'Il était une fois', maxTokens: 50, numCtx: 4096, completion: true }));
    assert.equal(textOf(chunks), ' la suite du texte.');
    assert.deepEqual(chunks.at(-1), { type: 'done', reason: 'stop' });
    assert.equal(s.asked[0].url, '/api/generate');
    assert.equal(s.asked[0].body.raw, true);
    assert.equal(s.asked[0].body.prompt, 'Il était une fois');
    assert.deepEqual(s.asked[0].body.options, { num_ctx: 4096, num_predict: 50 });
  } finally {
    await s.close();
  }
});
