const test = require('node:test');
const assert = require('node:assert/strict');
const { researchProductOnWeb, buildProductResearchQuery } = require('../services/productWebResearch');

test('builds an exact product research query using supplied identity and attributes', () => {
  const query = buildProductResearchQuery({
    title: 'ThinkPad T14 Gen 3',
    supplierBrand: 'Lenovo',
    productAttributes: [{ name: 'Processor', value: 'Core i5' }],
  });
  assert.match(query, /"ThinkPad T14 Gen 3"/);
  assert.match(query, /Lenovo/);
  assert.match(query, /Core i5/);
  assert.match(query, /official specifications/);
});

test('requires a configured web research API key instead of silently pretending to search', async (t) => {
  const previous = process.env.TAVILY_API_KEY;
  const previousFetch = global.fetch;
  t.after(() => {
    if (previous === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = previous;
    global.fetch = previousFetch;
  });
  delete process.env.TAVILY_API_KEY;
  global.fetch = async () => { throw new Error('fetch should not run without an API key'); };
  await assert.rejects(
    researchProductOnWeb({ title: 'ThinkPad T14 Gen 3' }),
    { code: 'SYLVA_AI_WEB_RESEARCH_NOT_CONFIGURED', retryable: false }
  );
});

test('returns real source URLs and bounded excerpts while ignoring malformed search results', async (t) => {
  const previous = process.env.TAVILY_API_KEY;
  const previousFetch = global.fetch;
  t.after(() => {
    if (previous === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = previous;
    global.fetch = previousFetch;
  });
  process.env.TAVILY_API_KEY = 'test-key';
  let request;
  global.fetch = async (url, options) => {
    request = { url: String(url), body: JSON.parse(options.body) };
    return {
      ok: true,
      json: async () => ({
        results: [
          { title: 'Official product page', url: 'https://manufacturer.example/product', score: 0.99, raw_content: 'Verified product specifications and official details. '.repeat(8) },
          { title: 'Unsafe URL', url: 'javascript:alert(1)', score: 1, raw_content: 'This must be ignored because the URL scheme is unsafe. '.repeat(4) },
          { title: 'Independent review', url: 'https://review-site.example/review', score: 0.85, raw_content: 'Independent product review and additional verified specifications. '.repeat(5) },
          { title: 'Duplicate domain', url: 'https://manufacturer.example/another-page', score: 0.8, raw_content: 'Duplicate domain should not crowd out independent sources. '.repeat(5) },
          { title: 'Empty content', url: 'https://example.com/empty', score: 0.8, raw_content: 'Too short' },
        ],
      }),
    };
  };
  const result = await researchProductOnWeb({ title: 'ThinkPad T14 Gen 3', supplierBrand: 'Lenovo' });
  assert.equal(request.url, 'https://api.tavily.com/search');
  assert.equal(request.body.api_key, 'test-key');
  assert.equal(result.researchStatus, 'grounded');
  assert.equal(result.sourceCount, 2);
  assert.equal(result.sources[0].url, 'https://manufacturer.example/product');
  assert.equal(result.sources[1].url, 'https://review-site.example/review');
  assert.match(result.researchText, /Verified product specifications/);
  assert.doesNotMatch(result.researchText, /Unsafe URL/);
});
