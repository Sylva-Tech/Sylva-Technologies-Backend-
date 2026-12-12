require('dotenv').config({ path: process.env.SYLVA_AI_WORKER_ENV_FILE || '.env.sylva-ai-worker' });
const { generateAliExpressProductContent } = require('../services/aiProductContentService');

const apiBase = String(process.env.SYLVA_AI_REMOTE_API_URL || 'https://api.sylvatechnologies.co.ke').trim().replace(/\/+$/, '');
const workerSecret = String(process.env.SYLVA_AI_REMOTE_WORKER_SECRET || '').trim();
const pollMs = Math.max(3000, Math.min(30000, Number(process.env.SYLVA_AI_REMOTE_WORKER_POLL_MS) || 5000));

function assertLocalOllama() {
  const raw = String(process.env.OLLAMA_BASE_URL || '').trim();
  if (!raw) throw new Error('Set OLLAMA_BASE_URL=http://127.0.0.1:11434 in .env.sylva-ai-worker.');
  const url = new URL(raw);
  if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname)) {
    throw new Error('The local worker must connect directly to localhost Ollama, not a Cloudflare Tunnel or remote endpoint.');
  }
}
async function apiRequest(path, body) {
  const response = await fetch(apiBase + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sylva-AI-Worker-Key': workerSecret },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(30000),
  });
  let payload = {};
  try { payload = await response.json(); } catch {}
  if (!response.ok || payload.success === false) {
    const error = new Error(payload.code || 'SYLVA_AI_REMOTE_API_ERROR');
    error.code = payload.code || 'SYLVA_AI_REMOTE_API_ERROR';
    error.status = response.status;
    throw error;
  }
  return payload;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let stopping = false;
async function processJob(job) {
  console.info('[Sylva AI local worker] generating draft', { productId: job.productId, attempt: job.attempt });
  try {
    const draft = await generateAliExpressProductContent({
      ...job.product,
      targetField: job.targetField || 'all',
      skipWebResearch: job.jobType === 'product-edit' || undefined,
      fastEdit: job.jobType === 'product-edit' || undefined,
    });
    await apiRequest('/api/internal/sylva-ai-worker/' + encodeURIComponent(job.productId) + '/complete', {
      leaseId: job.leaseId, draft, jobType: job.jobType, editJobId: job.editJobId,
    });
    console.info('[Sylva AI local worker] draft saved for admin review', { productId: job.productId, provider: draft.provider, model: draft.model });
  } catch (error) {
    console.error('[Sylva AI local worker] generation failed', { productId: job.productId, code: error.code || 'SYLVA_AI_LOCAL_WORKER_FAILED', message: String(error.message || '').slice(0, 180) });
    try {
      await apiRequest('/api/internal/sylva-ai-worker/' + encodeURIComponent(job.productId) + '/fail', {
        leaseId: job.leaseId, code: error.code || 'SYLVA_AI_LOCAL_WORKER_FAILED', retryable: error.retryable !== false, jobType: job.jobType, editJobId: job.editJobId,
      });
    } catch (reportError) {
      console.error('[Sylva AI local worker] could not report failure:', reportError.message);
    }
  }
}
async function main() {
  if (!workerSecret) throw new Error('Set SYLVA_AI_REMOTE_WORKER_SECRET in .env.sylva-ai-worker and Render.');
  if (!apiBase.startsWith('https://')) throw new Error('SYLVA_AI_REMOTE_API_URL must use HTTPS.');
  assertLocalOllama();
  // TAVILY_API_KEY is optional; local Qwen can draft from supplied catalogue facts without live research.
  console.info('[Sylva AI local worker] connected to Sylva API; Ollama endpoint is local.', {
    apiBase, model: process.env.OLLAMA_MODEL || 'qwen2.5:3b', pollSeconds: pollMs / 1000,
  });
  while (!stopping) {
    try {
      const result = await apiRequest('/api/internal/sylva-ai-worker/claim', {});
      if (result.job) await processJob(result.job);
      else await sleep(pollMs);
    } catch (error) {
      console.error('[Sylva AI local worker] polling failed:', error.message);
      await sleep(Math.max(pollMs, 10000));
    }
  }
}
process.on('SIGINT', () => { stopping = true; console.info('\n[Sylva AI local worker] stopping...'); });
process.on('SIGTERM', () => { stopping = true; });
main().catch((error) => { console.error('[Sylva AI local worker] startup failed:', error.message); process.exitCode = 1; });
