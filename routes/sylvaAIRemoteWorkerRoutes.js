const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const AliExpressCatalogProduct = require('../models/AliExpressCatalogProduct');

const router = express.Router();
const MAX_ATTEMPTS = 5;
const LEASE_TIMEOUT_MS = 45 * 60 * 1000;

function safeSecretEqual(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}
function requireWorkerSecret(req, res, next) {
  const expected = String(process.env.SYLVA_AI_REMOTE_WORKER_SECRET || '').trim();
  if (!expected) return res.status(503).json({ success: false, code: 'SYLVA_AI_REMOTE_WORKER_NOT_CONFIGURED' });
  if (!safeSecretEqual(req.get('x-sylva-ai-worker-key'), expected)) return res.status(401).json({ success: false, code: 'SYLVA_AI_WORKER_UNAUTHORIZED' });
  return next();
}
router.use(requireWorkerSecret);

router.post('/claim', async (req, res) => {
  try {
    const now = new Date();
    await AliExpressCatalogProduct.collection.updateMany(
      { 'aiContentDraft.status': 'processing', 'aiContentDraft.processingAt': { $lt: new Date(Date.now() - LEASE_TIMEOUT_MS) } },
      { $set: { 'aiContentDraft.status': 'pending', 'aiContentDraft.processingAt': null, 'aiContentDraft.workerLeaseId': '', 'aiContentDraft.nextAttemptAt': now } },
    );
    const leaseId = crypto.randomUUID();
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
      {
        $set: { 'aiContentDraft.status': 'processing', 'aiContentDraft.processingAt': now, 'aiContentDraft.workerLeaseId': leaseId, 'aiContentDraft.lastError': '' },
        $inc: { 'aiContentDraft.attempts': 1 },
      },
      { sort: { syncedAt: 1 }, returnDocument: 'after' },
    );
    const product = claim?.value || claim;
    if (!product?._id) return res.json({ success: true, job: null });
    return res.json({
      success: true,
      job: {
        productId: String(product._id), leaseId, attempt: Number(product.aiContentDraft?.attempts || 1),
        product: {
          title: product.title || '', supplierBrand: product.supplierBrand || '',
          categoryName: product.categoryName || '',
          productAttributes: Array.isArray(product.productAttributes) ? product.productAttributes : [],
          rawDescription: product.sourcePayload?.rawDescription || '', productUrl: product.productUrl || '',
        },
      },
    });
  } catch (error) {
    console.error('[Sylva AI remote worker] claim failed:', error.message);
    return res.status(500).json({ success: false, code: 'SYLVA_AI_WORKER_CLAIM_FAILED' });
  }
});

router.post('/:productId/complete', async (req, res) => {
  try {
    const productId = req.params.productId;
    const leaseId = String(req.body?.leaseId || '').trim();
    const draft = req.body?.draft;
    if (!mongoose.isValidObjectId(productId) || !leaseId || !draft || typeof draft !== 'object') {
      return res.status(400).json({ success: false, code: 'SYLVA_AI_WORKER_INVALID_COMPLETION' });
    }
    if (typeof draft.shortDescription !== 'string' || typeof (draft.fullDescription || draft.description) !== 'string' ||
        typeof draft.seoTitle !== 'string' || !Array.isArray(draft.keyFeatures)) {
      return res.status(400).json({ success: false, code: 'SYLVA_AI_WORKER_INCOMPLETE_DRAFT' });
    }
    const product = await AliExpressCatalogProduct.findOne({
      _id: productId, 'aiContentDraft.status': 'processing', 'aiContentDraft.workerLeaseId': leaseId,
    });
    if (!product) return res.status(409).json({ success: false, code: 'SYLVA_AI_WORKER_LEASE_EXPIRED' });
    const attempts = Number(product.aiContentDraft?.attempts || 1);
    product.aiContentDraft = {
      ...draft, attempts, status: 'generated', lastError: '', nextAttemptAt: null,
      processingAt: null, workerLeaseId: '', generatedAt: draft.generatedAt || new Date(),
    };
    await product.save();
    console.info('[Sylva AI remote worker] draft saved', { productId, provider: product.aiContentDraft.provider || 'local-ollama', model: product.aiContentDraft.model || '' });
    return res.json({ success: true, status: 'generated', productId });
  } catch (error) {
    console.error('[Sylva AI remote worker] completion failed:', error.message);
    return res.status(500).json({ success: false, code: 'SYLVA_AI_WORKER_SAVE_FAILED' });
  }
});

router.post('/:productId/fail', async (req, res) => {
  try {
    const productId = req.params.productId;
    const leaseId = String(req.body?.leaseId || '').trim();
    if (!mongoose.isValidObjectId(productId) || !leaseId) return res.status(400).json({ success: false, code: 'SYLVA_AI_WORKER_INVALID_FAILURE' });
    const product = await AliExpressCatalogProduct.findOne({
      _id: productId, 'aiContentDraft.status': 'processing', 'aiContentDraft.workerLeaseId': leaseId,
    });
    if (!product) return res.status(409).json({ success: false, code: 'SYLVA_AI_WORKER_LEASE_EXPIRED' });
    const attempts = Number(product.aiContentDraft?.attempts || 1);
    const retryable = req.body?.retryable !== false && attempts < MAX_ATTEMPTS;
    const retryDelay = Math.min(5 * 60 * 1000, 15000 * (2 ** Math.max(0, attempts - 1)));
    product.aiContentDraft.status = retryable ? 'pending' : 'failed';
    product.aiContentDraft.lastError = String(req.body?.code || 'SYLVA_AI_LOCAL_WORKER_FAILED').slice(0, 240);
    product.aiContentDraft.nextAttemptAt = retryable ? new Date(Date.now() + retryDelay) : null;
    product.aiContentDraft.processingAt = null;
    product.aiContentDraft.workerLeaseId = '';
    await product.save();
    console.warn('[Sylva AI remote worker] draft failed', { productId, code: product.aiContentDraft.lastError, retryable, nextAttemptAt: product.aiContentDraft.nextAttemptAt });
    return res.json({ success: true, status: product.aiContentDraft.status, retryable });
  } catch (error) {
    console.error('[Sylva AI remote worker] failure update failed:', error.message);
    return res.status(500).json({ success: false, code: 'SYLVA_AI_WORKER_FAILURE_UPDATE_FAILED' });
  }
});
module.exports = router;
