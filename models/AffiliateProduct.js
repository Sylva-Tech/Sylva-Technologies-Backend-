const mongoose = require('mongoose');

const affiliateProductSchema = new mongoose.Schema({
  source: { type: String, enum: ['amazon-us'], default: 'amazon-us', immutable: true },
  asin: { type: String, required: true, trim: true, uppercase: true, match: /^[A-Z0-9]{10}$/ },
  rowCode: { type: String, trim: true, maxlength: 64, default: undefined },
  // Spreadsheet-entered prices are retained for admin reference only. Amazon's
  // rules prohibit public price display unless sourced through an approved API/feed.
  manualPrice: { type: Number, min: 0, default: null },
  manualDiscountPrice: { type: Number, min: 0, default: null },
  manualPriceCurrency: { type: String, trim: true, uppercase: true, default: 'USD', match: /^[A-Z]{3}$/ },
  manualPriceUpdatedAt: { type: Date, default: null },
  title: { type: String, required: true, trim: true, maxlength: 200 },
  description: { type: String, default: '', trim: true, maxlength: 2000 },
  imageUrl: { type: String, default: '', trim: true, maxlength: 2048 },
  pinterestCreativeUrl: { type: String, default: '', trim: true, maxlength: 2048 },
  pinterestCreatives: { type: [{ type: String, trim: true, maxlength: 2048 }], default: [] },
  amazonUrl: { type: String, required: true, trim: true, maxlength: 2048 },
  affiliateLinkSource: { type: String, enum: ['generated', 'manual'], default: 'generated' },
  associateTag: { type: String, default: '', trim: true },
  fulfillmentStatus: { type: String, enum: ['unknown', 'amazon', 'seller'], default: 'unknown' },
  fulfillmentVerifiedAt: { type: Date, default: null },
  sellerName: { type: String, default: '', trim: true, maxlength: 120 },
  status: { type: String, enum: ['draft', 'ready', 'published', 'archived'], default: 'draft' },
  featured: { type: Boolean, default: false },
  dailyOffer: { type: Boolean, default: false },
  pinterest: {
    boardId: { type: String, default: '' },
    destinationUrl: { type: String, default: '' },
    pinId: { type: String, default: '' },
    pinUrl: { type: String, default: '' },
    publishedAt: { type: Date, default: null },
    status: { type: String, enum: ['not_published', 'published', 'failed'], default: 'not_published' },
    lastError: { type: String, default: '' },
  },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

affiliateProductSchema.index({ asin: 1 }, { unique: true });
affiliateProductSchema.index({ rowCode: 1 }, { unique: true, sparse: true });
affiliateProductSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.models.AffiliateProduct || mongoose.model('AffiliateProduct', affiliateProductSchema);
