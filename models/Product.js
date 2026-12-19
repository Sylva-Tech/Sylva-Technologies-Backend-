const mongoose = require('mongoose');

const productSchema = new mongoose.Schema(
  {
    /*
     * Basic product information.
     */
    name: {
      type: String,
      required: [
        true,
        'Product name is required',
      ],
      trim: true,
    },

    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },

    /*
     * NEW PRIMARY PRODUCT IDENTIFIER
     *
     * Google Sheets and the new product workflow use this field.
     * Example: SYLT-001
     */
    code: {
      type: String,
      required: [
        true,
        'Product code is required',
      ],
      unique: true,
      trim: true,
      uppercase: true,
    },

    /*
     * LEGACY SKU
     *
     * Kept temporarily so existing products and the current
     * manual CSV/Excel import continue working during migration.
     *
     * New products should use `code`.
     */
    sku: {
      type: String,
      required: false,
      unique: true,
      sparse: true,
      trim: true,
    },

    /*
     * Track product ownership for safe spreadsheet reconciliation.
     * Existing records remain unmarked until a successful sheet sync
     * identifies them; seller/manual products are never pruned by sync.
     */
    source: {
      type: String,
      enum: ['manual', 'google_sheet', 'seller', 'aliexpress'],
      default: 'manual',
      index: true,
    },

    // Canonical ownership is independent of the ingestion channel.
    origin: {
      type: String,
      enum: ['sylva_owned', 'seller_store', 'aliexpress'],
      default: 'sylva_owned',
      index: true,
    },

    brand: {
      type: String,
      required: [
        true,
        'Brand is required',
      ],
      trim: true,
    },

    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Category',
      required: true,
    },

    subcategory: {
      type: String,
      default: '',
      trim: true,
    },

    description: {
      type: String,
      required: [
        true,
        'Description is required',
      ],
    },

    shortDescription: {
      type: String,
      default: '',
      trim: true,
    },

    // Optional product-specific external / affiliate destination.
    affiliateUrl: {
      type: String,
      default: '',
      trim: true,
      maxlength: 2000,
    },

    // Admin-managed search and promotion copy must persist with product edits.
    seoTitle: {
      type: String,
      default: '',
      trim: true,
      maxlength: 60,
    },

    seoMetaDescription: {
      type: String,
      default: '',
      trim: true,
      maxlength: 155,
    },

    marketingTags: {
      type: [String],
      default: [],
    },

    socialPromoCaption: {
      type: String,
      default: '',
      trim: true,
      maxlength: 1000,
    },

    /*
     * Pricing.
     */
    price: {
      type: Number,
      required: true,
      min: 0,
    },

    oldPrice: {
      type: Number,
      default: 0,
      min: 0,
    },

    discount: {
      type: Number,
      default: 0,
      min: 0,
    },

    /*
     * Product images.
     *
     * Maximum 4 images.
     */
    images: {
      type: [String],
      default: [],
      validate: {
        validator: function (images) {
          return images.length <= 4;
        },
        message:
          'A product can have a maximum of 4 product images.',
      },
    },

    /*
     * Inventory.
     */
    stock: {
      type: Number,
      default: 0,
      min: 0,
    },

    condition: {
      type: String,
      enum: [
        'New',
        'Refurbished',
        'Used',
      ],
      default: 'New',
    },

    /*
     * Warranty.
     */
    warranty: {
      type: String,
      default: '',
      trim: true,
    },

    warrantyDuration: {
      type: String,
      default: '',
      trim: true,
    },

    warrantyTerms: {
      type: String,
      default: '',
      trim: true,
    },

    /*
     * Delivery information.
     */
    deliveryDuration: {
      type: String,
      default: '',
      trim: true,
    },

    deliveryFee: {
      type: Number,
      default: 0,
      min: 0,
    },

    deliveryTerms: {
      type: String,
      default: '',
      trim: true,
    },

    deliveryLocations: {
      type: String,
      default: '',
      trim: true,
    },

    /*
     * Returns.
     */
    returnPeriod: {
      type: String,
      default: '',
      trim: true,
    },

    returnPolicy: {
      type: String,
      default: '',
      trim: true,
    },

    returnConditions: {
      type: String,
      default: '',
      trim: true,
    },

    /*
     * Product page information.
     */
    whatsIncluded: {
      type: String,
      default: '',
      trim: true,
    },

    keyFeatures: {
      type: [String],
      default: [],
    },

    sellerNotes: {
      type: String,
      default: '',
      trim: true,
    },

    // Optional seller-provided spreadsheet reference, shown only in the seller workspace.
    sourceSpreadsheetUrl: {
      type: String,
      default: '',
      trim: true,
      maxlength: 1000,
    },

    /*
     * Technical specifications.
     */
    specifications: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },

    /*
     * Platform merchandising.
     */
    featured: {
      type: Boolean,
      default: false,
    },

    // Seller-sponsored homepage placement is time-limited and only activated
    // after a verified wallet debit or successful Safaricom STK confirmation.
    featuredExpiresAt: {
      type: Date,
      default: null,
      index: true,
    },

    sponsorshipStatus: {
      type: String,
      enum: ['none', 'pending', 'active', 'expired', 'failed'],
      default: 'none',
      index: true,
    },

    isNew: {
      type: Boolean,
      default: false,
    },

    flashSale: {
      type: Boolean,
      default: false,
    },

    offer: {
      type: Boolean,
      default: false,
    },

    offerMessage: {
      type: String,
      default: '',
      trim: true,
    },

    offerStartDate: {
      type: Date,
      default: null,
    },

    offerEndDate: {
      type: Date,
      default: null,
    },

    /*
     * Product visibility.
     */
    isActive: {
      type: Boolean,
      default: true,
    },

    /*
     * Seller ownership.
     */
    seller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },

    /*
     * Seller product approval workflow.
     */
    approvalStatus: {
      type: String,
      enum: [
        'pending',
        'approved',
        'rejected',
      ],
      default: 'approved',
      index: true,
    },

    rejectionReason: {
      type: String,
      default: '',
      trim: true,
    },

    approvedAt: {
      type: Date,
      default: null,
    },

    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
    suppressReservedKeysWarning: true,
  }
);

/*
 * Indexes.
 */
productSchema.index({
  category: 1,
  brand: 1,
});

/*
 * Search both the new Code-era fields and the legacy SKU field.
 */
productSchema.index({
  name: 'text',
  brand: 'text',
  code: 'text',
  sku: 'text',
});

productSchema.index({
  approvalStatus: 1,
  isActive: 1,
  createdAt: -1,
});

module.exports = mongoose.model(
  'Product',
  productSchema
);
