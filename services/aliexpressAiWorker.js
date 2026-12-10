const AliExpressCatalogProduct = require('../models/AliExpressCatalogProduct');
const { generateAliExpressProductContent } = require('./aiProductContentService');

let timer = null;
let running = false;

const intervalMs = () => Math.max(5000, Math.min(60000, Number.parseInt(process.env.SYLVA_AI_WORKER_INTERVAL_MS, 10) || 10000));
const isRetryableProviderFailure = (error) => error?.retryable !== false && !['AI_CONTENT_UNSUPPORTED_CLAIM', 'AI_CONTENT_INVALID', 'AI_CONTENT_QUALITY_FAILED', 'AI_CONTENT_PRIVATE_CONTENT'].includes(error?.code);
const retryDelayMs = (attempt) => Math.min(5 * 60 * 1000, 15000 * (2 ** Math.max(0, Number(attempt) - 1)));

async function processOneDraft() {
  const now = new Date();
  // Recover a worker interrupted by a deploy/restart; never leave a product in
  // "processing" forever.
  await AliExpressCatalogProduct.collection.updateMany(
    { 'aiContentDraft.status': 'processing', 'aiContentDraft.processingAt': { $lt: new Date(Date.now() - 10 * 60 * 1000) } },
    { $set: { 'aiContentDraft.status': 'pending', 'aiContentDraft.processingAt': null, 'aiContentDraft.nextAttemptAt': now } }
  );

  // Use the native collection for this atomic claim: Mongoose's global
  // sanitizeFilter setting must not rewrite the worker's MongoDB operators.
  const claim = await AliExpressCatalogProduct.collection.findOneAndUpdate(
    {
      status: 'pending',
      'aiContentDraft.status': { $in: ['pending', 'not_generated'] },
      $or: [
        { 'aiContentDraft.nextAttemptAt': null },
        { 'aiContentDraft.nextAttemptAt': { $exists: false } },
        { 'aiContentDraft.nextAttemptAt': { $lte: now } },
      ],
    },
    { $set: { 'aiContentDraft.status': 'processing', 'aiContentDraft.processingAt': now, 'aiContentDraft.lastError': '' } },
    { sort: { syncedAt: 1 }, returnDocument: 'after' }
  );
  const claimed = claim?.value || claim;
  if (!claimed?._id) return false;
  const product = await AliExpressCatalogProduct.findById(claimed._id);
  if (!product) return false;

  console.info('[Sylva AI worker] generating catalogue draft', { productId: String(product._id), attempt: Number(product.aiContentDraft?.attempts || 0) + 1 });
  try {
    const generated = await generateAliExpressProductContent({
      title: product.title,
      supplierBrand: product.supplierBrand,
      categoryName: product.categoryName,
      productAttributes: product.productAttributes,
      rawDescription: product.sourcePayload?.rawDescription || '',
      productUrl: product.productUrl || '',
      targetField: 'all',
    });
    product.aiContentDraft = {
      ...generated,
      attempts: Number(product.aiContentDraft?.attempts || 0) + 1,
      lastError: '',
      nextAttemptAt: null,
      processingAt: null,
    };
    await product.save();
    console.info('[Sylva AI worker] generated catalogue draft', { productId: String(product._id), provider: generated.provider, model: generated.model, researchStatus: generated.researchStatus, researchSourceCount: Array.isArray(generated.researchSources) ? generated.researchSources.length : 0 });
  } catch (error) {
    const attempts = Number(product.aiContentDraft?.attempts || 0) + 1;
    const retryable = attempts < 5 && isRetryableProviderFailure(error);
    product.aiContentDraft.status = retryable ? 'pending' : 'failed';
    product.aiContentDraft.attempts = attempts;
    product.aiContentDraft.processingAt = null;
    product.aiContentDraft.lastError = String(error.code || error.message || 'AI_CONTENT_FAILED').slice(0, 240);
    product.aiContentDraft.nextAttemptAt = retryable ? new Date(Date.now() + retryDelayMs(attempts)) : null;
    await product.save();
    console.warn('[Sylva AI worker] draft generation failed', { productId: String(product._id), code: error.code || 'AI_CONTENT_FAILED', errorName: error.name || 'Error', errorMessage: String(error.message || '').replace(/https?:\\/\\/\\S+/g, '[url]').slice(0, 180), providerStatus: Number(error.providerStatus || error.primaryStatus || 0) || null, localFallbackStatus: Number(error.localFallbackStatus || 0) || null, fallbackStatus: Number(error.fallbackStatus || 0) || null, retryable, nextAttemptAt: product.aiContentDraft.nextAttemptAt });
  }
  return true;
}

async function tick() {
  if (running || mongooseReady() !== 1) return;
  running = true;
  try {
    // Process one item per tick to keep Ollama responsive and avoid request bursts.
    await processOneDraft();
  } catch (error) {
    console.error('[Sylva AI worker] tick failed:', error.message);
  } finally {
    running = false;
  }
}
function mongooseReady() {
  return require('mongoose').connection.readyState;
}

function startAliExpressAIWorker() {
  if (timer) return;
  console.info('[Sylva AI worker] started; interval seconds:', Math.round(intervalMs() / 1000));
  timer = setInterval(tick, intervalMs());
  if (typeof timer.unref === 'function') timer.unref();
  tick();
}
module.exports = { startAliExpressAIWorker, processOneDraft, isRetryableProviderFailure, retryDelayMs };
