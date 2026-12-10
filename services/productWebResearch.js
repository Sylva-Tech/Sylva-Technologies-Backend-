const SEARCH_ENDPOINT = 'https://api.tavily.com/search';
const MAX_RESULTS = 8;
const MAX_CONTENT_PER_SOURCE = 2200;
const timeoutMs = () => Math.max(5000, Math.min(30000, Number(process.env.SYLVA_AI_WEB_SEARCH_TIMEOUT_MS) || 15000));
const clean = (value, max = 500) => String(value || '').replace(/<[^>]*>/g, ' ').replace(/https?:\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function buildProductResearchQuery(product = {}) {
  const title = clean(product.title || product.name, 300);
  const brand = clean(product.supplierBrand || product.brand, 100);
  const attributes = (Array.isArray(product.productAttributes) ? product.productAttributes : [])
    .slice(0, 8)
    .map((item) => clean(item?.value, 80))
    .filter(Boolean)
    .join(' ');
  if (title.length < 3) throw Object.assign(new Error('A product title is required for web research.'), { code: 'SYLVA_AI_RESEARCH_MISSING_PRODUCT', retryable: false });
  return '"' + title + '"' + (brand ? ' ' + brand : '') + ' official specifications manufacturer product details ' + attributes;
}

async function researchProductOnWeb(product = {}) {
  const apiKey = String(process.env.TAVILY_API_KEY || '').trim();
  if (!apiKey) {
    throw Object.assign(new Error('Web research is not configured. Add TAVILY_API_KEY to the backend environment before generating product content.'), {
      code: 'SYLVA_AI_WEB_RESEARCH_NOT_CONFIGURED', status: 503, retryable: false,
    });
  }
  const query = buildProductResearchQuery(product);
  let response;
  try {
    response = await fetch(SEARCH_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        query,
        search_depth: 'basic',
        topic: 'general',
        max_results: MAX_RESULTS,
        include_answer: false,
        include_raw_content: true,
      }),
      signal: AbortSignal.timeout(timeoutMs()),
    });
  } catch (cause) {
    throw Object.assign(new Error(cause?.name === 'TimeoutError' ? 'Product web research timed out.' : 'Product web research service could not be reached.'), {
      code: cause?.name === 'TimeoutError' ? 'SYLVA_AI_RESEARCH_TIMEOUT' : 'SYLVA_AI_RESEARCH_UNAVAILABLE',
      status: 503, retryable: true,
    });
  }
  if (!response.ok) {
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw Object.assign(new Error('Product web research returned HTTP ' + response.status + '.'), {
      code: 'SYLVA_AI_RESEARCH_PROVIDER_ERROR', status: 503, providerStatus: response.status, retryable,
    });
  }
  let payload;
  try { payload = await response.json(); } catch {
    throw Object.assign(new Error('Product web research returned an invalid response.'), { code: 'SYLVA_AI_RESEARCH_INVALID_RESPONSE', status: 502, retryable: true });
  }
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const brand = clean(product.supplierBrand || product.brand, 100);
  const brandToken = brand.toLowerCase().replace(/[^a-z0-9]/g, '');
  const seenDomains = new Set();
  const sources = results.map((item) => {
    let url;
    try {
      url = new URL(String(item?.url || ''));
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    } catch { return null; }
    const title = clean(item?.title, 240);
    const content = clean(item?.raw_content || item?.content, MAX_CONTENT_PER_SOURCE);
    if (!title || content.length < 60) return null;
    return {
      title,
      url: url.toString().slice(0, 2000),
      domain: url.hostname.toLowerCase(),
      score: Number.isFinite(Number(item?.score)) ? Number(item.score) : 0,
      officialBrandDomain: Boolean(brandToken && url.hostname.toLowerCase().replace(/[^a-z0-9]/g, '').includes(brandToken)),
      content,
    };
  }).filter(Boolean)
    .sort((a, b) => (Number(b.officialBrandDomain) * 2 + b.score) - (Number(a.officialBrandDomain) * 2 + a.score))
    .filter((source) => {
      // Prefer independent websites so one retailer or scraper cannot dominate the evidence.
      if (seenDomains.has(source.domain)) return false;
      seenDomains.add(source.domain);
      return true;
    })
    .slice(0, MAX_RESULTS);
  const researchText = sources.map((source, index) =>
    '[' + (index + 1) + '] ' + source.title + ' (' + source.domain + ')\\n' + source.content
  ).join('\\n\\n').slice(0, 12000);
  return {
    query,
    researchStatus: sources.length ? 'grounded' : 'no_sources_found',
    sources: sources.map(({ title, url }) => ({ title, url })),
    researchText,
    sourceCount: sources.length,
  };
}

module.exports = { researchProductOnWeb, buildProductResearchQuery };
