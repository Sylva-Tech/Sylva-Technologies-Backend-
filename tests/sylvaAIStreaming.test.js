const test = require('node:test');
const assert = require('node:assert/strict');
const { generateWithSylvaAI, resetPrimaryCircuitForTests } = require('../services/sylvaAIProvider');

test('Ollama requests stream NDJSON and aggregate content chunks', async () => {
  const previous = {
    base: process.env.OLLAMA_BASE_URL,
    model: process.env.OLLAMA_MODEL,
    fallback: process.env.OLLAMA_FALLBACK_MODEL,
    timeout: process.env.OLLAMA_TIMEOUT_MS,
    keepAlive: process.env.OLLAMA_KEEP_ALIVE,
  };
  const originalFetch = global.fetch;
  process.env.OLLAMA_BASE_URL = 'https://ollama.example.test';
  process.env.OLLAMA_MODEL = 'qwen2.5:3b';
  process.env.OLLAMA_FALLBACK_MODEL = '';
  process.env.OLLAMA_TIMEOUT_MS = '5000';
  process.env.OLLAMA_KEEP_ALIVE = '10m';
  resetPrimaryCircuitForTests();
  let requestBody;
  global.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    const chunks = [
      { message: { content: '{"ok":' }, done: false },
      { message: { content: 'true}' }, done: true },
    ].map((item) => JSON.stringify(item)).join('\n') + '\n';
    return new Response(chunks, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    });
  };
  try {
    const generated = await generateWithSylvaAI({
      messages: [{ role: 'user', content: 'test' }],
      parse: (raw) => JSON.parse(raw),
    });
    assert.deepEqual(generated.result, { ok: true });
    assert.equal(requestBody.stream, true);
    assert.equal(requestBody.keep_alive, '10m');
    assert.equal(requestBody.options.num_ctx, 4096);
    assert.equal(requestBody.options.num_predict, 1400);
  } finally {
    global.fetch = originalFetch;
    if (previous.base === undefined) delete process.env.OLLAMA_BASE_URL; else process.env.OLLAMA_BASE_URL = previous.base;
    if (previous.model === undefined) delete process.env.OLLAMA_MODEL; else process.env.OLLAMA_MODEL = previous.model;
    if (previous.fallback === undefined) delete process.env.OLLAMA_FALLBACK_MODEL; else process.env.OLLAMA_FALLBACK_MODEL = previous.fallback;
    if (previous.timeout === undefined) delete process.env.OLLAMA_TIMEOUT_MS; else process.env.OLLAMA_TIMEOUT_MS = previous.timeout;
    if (previous.keepAlive === undefined) delete process.env.OLLAMA_KEEP_ALIVE; else process.env.OLLAMA_KEEP_ALIVE = previous.keepAlive;
    resetPrimaryCircuitForTests();
  }
});
