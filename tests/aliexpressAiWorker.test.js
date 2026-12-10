const test = require('node:test');
const assert = require('node:assert/strict');
const { isRetryableProviderFailure, retryDelayMs } = require('../services/aliexpressAiWorker');

test('permanent provider responses such as Cloudflare Access 403 are not retried', () => {
  assert.equal(isRetryableProviderFailure({ code: 'SYLVA_AI_PROVIDER_ERROR', providerStatus: 403, retryable: false }), false);
});

test('transient provider failures remain retryable', () => {
  assert.equal(isRetryableProviderFailure({ code: 'SYLVA_AI_PROVIDER_ERROR', providerStatus: 503, retryable: true }), true);
});

test('content validation failures are not retried', () => {
  assert.equal(isRetryableProviderFailure({ code: 'AI_CONTENT_QUALITY_FAILED' }), false);
});

test('retry delay starts quickly and uses bounded exponential backoff', () => {
  assert.equal(retryDelayMs(1), 15000);
  assert.equal(retryDelayMs(2), 30000);
  assert.equal(retryDelayMs(3), 60000);
  assert.equal(retryDelayMs(20), 300000);
});
