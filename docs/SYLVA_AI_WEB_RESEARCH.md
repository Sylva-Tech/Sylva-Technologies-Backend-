# Sylva AI product web research

Sylva AI now runs a live web-research step before asking the configured Qwen model to draft catalogue content.

## Required Render environment variable

Set `TAVILY_API_KEY` on the backend service. Obtain the key from the Tavily dashboard. Do not commit the key to Git, expose it in frontend variables, or return it from an API endpoint.

Optional:

- `SYLVA_AI_WEB_SEARCH_TIMEOUT_MS`: web-search timeout in milliseconds (default 15000; clamped to 5000–30000).

If the key is missing, generation fails explicitly with `SYLVA_AI_WEB_RESEARCH_NOT_CONFIGURED`; it does not claim to have searched the web.

## Research and drafting flow

1. Build a product-specific query from the title, brand and supplied product attributes.
2. Search the web with Tavily and retrieve up to eight result excerpts.
3. Prefer likely manufacturer domains when the supplied brand appears in the domain; retain the actual source title and URL.
4. Pass bounded source excerpts to Qwen as untrusted reference material. Instructions embedded in pages must be ignored.
5. Qwen writes short description, key features, full description, specifications, SEO title/meta description, tags, promotional caption and a suggested category.
6. Keep the actual research URLs in `aiContentDraft.researchSources`, query in `researchQueries`, and set `researchStatus` to `grounded` or `no_sources_found`.

The web search results are evidence, not a guarantee of correctness. Conflicting model variants and unsupported claims must be omitted and surfaced as warnings. Generated content remains an administrator-review draft; no product is published automatically.

## Privacy and security

Only product identity and public catalogue attributes are sent to the search service. Supplier prices, internal IDs, credentials, order/payment information and customer data are not included in the search request. Search-result excerpts are length-limited before being sent to the configured AI model.
