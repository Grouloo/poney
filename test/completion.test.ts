import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { streamChat } from '../src/agent/llm.ts';
import { rec } from '../src/unknown.ts';
import type { ModelChunk } from '../src/types.ts';

/** A model server that answers /v1/completions (SSE) and /api/generate (lines of JSON), and keeps what it was asked. */
async function fakeServer({ refuseGaps = false } = {}) {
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
      } else if (req.url === '/infill') {
        if (refuseGaps) { res.statusCode = 501; return res.end('{"error":{"message":"Infill is not supported by this model"}}'); }
        res.setHeader('content-type', 'text/event-stream');
        res.write(`data: ${JSON.stringify({ content: ' rouge', stop: false })}\n\n`);
        res.end(`data: ${JSON.stringify({ content: '', stop: true, stop_type: 'eos', tokens_predicted: 1, tokens_evaluated: 9 })}\n\n`);
      } else if (req.url === '/api/generate' && body.suffix !== undefined) {
        if (refuseGaps) { res.statusCode = 400; return res.end('{"error":"model does not support insert"}'); }
        res.end(`${JSON.stringify({ response: ' rouge', done: true, done_reason: 'stop' })}\n`);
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

const lease = (base: string) => ({ baseUrl: base, apiKey: '', release: () => {} });

test('filling a gap: llama-server gets the text after it, on /infill', async () => {
  const s = await fakeServer();
  try {
    const chunks = await collect(streamChat({ provider: 'poney', lease: lease(s.base), model: 'm', prompt: 'Le ciel était', suffix: ' ce soir-là.', maxTokens: 20, completion: true }));
    assert.equal(textOf(chunks), ' rouge');
    assert.equal(s.asked[0].url, '/infill');
    assert.equal(s.asked[0].body.input_prefix, 'Le ciel était');
    assert.equal(s.asked[0].body.input_suffix, ' ce soir-là.');
  } finally {
    await s.close();
  }
});

test('filling a gap: Ollama gets the suffix, out of raw mode', async () => {
  const s = await fakeServer();
  try {
    const chunks = await collect(streamChat({ provider: 'ollama', baseUrl: s.base, model: 'm', prompt: 'Le ciel était', suffix: ' ce soir-là.', completion: true }));
    assert.equal(textOf(chunks), ' rouge');
    assert.equal(s.asked[0].body.suffix, ' ce soir-là.');
    assert.equal(s.asked[0].body.raw, undefined);
  } finally {
    await s.close();
  }
});

test('filling a gap with a model that cannot: a plain completion, with its stops, and a word of it', async () => {
  for (const provider of ['poney', 'ollama'] as const) {
    const s = await fakeServer({ refuseGaps: true });
    try {
      const chunks = await collect(streamChat({ provider, lease: lease(s.base), baseUrl: s.base, model: 'm', prompt: 'Le ciel était', suffix: ' ce soir-là.', stop: ['\n'], completion: true }));
      assert.equal(textOf(chunks), ' la suite du texte.');
      assert.ok(chunks.some((c) => c.type === 'status' && /remplir un trou/.test(c.text)));
      const plain = s.asked[1];
      assert.equal(plain.url, provider === 'poney' ? '/v1/completions' : '/api/generate');
      assert.deepEqual(provider === 'poney' ? plain.body.stop : rec(plain.body.options).stop, ['\n']);
    } finally {
      await s.close();
    }
  }
});

test('no gap to fill (nothing after, or a blank): a plain completion', async () => {
  const s = await fakeServer();
  try {
    await collect(streamChat({ provider: 'poney', lease: lease(s.base), model: 'm', prompt: 'Le ciel était', suffix: '\n\n', completion: true }));
    assert.equal(s.asked[0].url, '/v1/completions');
  } finally {
    await s.close();
  }
});
