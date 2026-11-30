const crypto = require('crypto');
const mongoose = require('mongoose');

const Product = require('../models/Product');
const Category = require('../models/Category');
const User = require('../models/User');

async function getGoogleAccessToken() {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY;

  if (!email) throw new Error('GOOGLE_SERVICE_ACCOUNT_EMAIL is missing.');
  if (!privateKey) throw new Error('GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY is missing.');

  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsignedToken = [
    encode({ alg: 'RS256', typ: 'JWT' }),
    encode({
      iss: email,
      scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    }),
  ].join('.');
  const signingKey = privateKey.replace(/\\n/g, '\n');
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(unsignedToken), signingKey)
    .toString('base64url');
  const assertion = unsignedToken + '.' + signature;

  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const tokenPayload = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || !tokenPayload.access_token) {
    const error = new Error(tokenPayload.error_description || tokenPayload.error || 'Google service-account authentication failed.');
    error.code = 'GOOGLE_SHEETS_AUTH_FAILED';
    error.status = tokenResponse.status || 502;
    throw error;
  }
  return tokenPayload.access_token;
}

async function getGoogleSheetRows() {
  const spreadsheetId = process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
  const sheetName = process.env.GOOGLE_SHEETS_SHEET_NAME || 'Sylva Auto';

  if (!spreadsheetId) throw new Error('GOOGLE_SHEETS_SPREADSHEET_ID is missing.');

  const accessToken = await getGoogleAccessToken();
  const range = `${sheetName}!A:AL`;
  const sheetsUrl = 'https://sheets.googleapis.com/v4/spreadsheets/' +
    encodeURIComponent(spreadsheetId) + '/values/' + encodeURIComponent(range);
  const response = await fetch(sheetsUrl, {
    headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error?.message || 'Google Sheets API request failed.');
    error.code = 'GOOGLE_SHEETS_API_FAILED';
    error.status = response.status || 502;
    throw error;
  }

  const values = payload.values || [];

  if (values.length === 0) {
    return [];
  }

  const headers = values[0].map((header) =>
    String(header || '')
      .trim()
      .toLowerCase()
  );

  const rows = [];

  for (let index = 1; index < values.length; index++) {
    const valuesRow = values[index] || [];

    const row = {};

    headers.forEach((header, columnIndex) => {
      row[header] =
        valuesRow[columnIndex] !== undefined
          ? valuesRow[columnIndex]
          : '';
    });

    // The sheet header row is normalized to lowercase above. Restore the
    // canonical camelCase keys expected by the shared product model so fields
    // such as oldPrice, shortDescription and deliveryFee do not disappear.
    const headerAliases = {
      oldprice: 'oldPrice',
      shortdescription: 'shortDescription',
      keyfeatures: 'keyFeatures',
      warrantyduration: 'warrantyDuration',
      warrantyterms: 'warrantyTerms',
      deliveryduration: 'deliveryDuration',
      deliveryfee: 'deliveryFee',
      deliveryterms: 'deliveryTerms',
      deliverylocations: 'deliveryLocations',
      returnperiod: 'returnPeriod',
      returnpolicy: 'returnPolicy',
      returnconditions: 'returnConditions',
      whatsincluded: 'whatsIncluded',
      offermessage: 'offerMessage',
      offerstartdate: 'offerStartDate',
      offerenddate: 'offerEndDate',
      isnew: 'isNew',
      isactive: 'isActive',
      flashsale: 'flashSale',
      shortdescription: 'shortDescription',
      specifications: 'specifications',
      condition: 'condition',
    };
    for (const [lowercaseKey, canonicalKey] of Object.entries(headerAliases)) {
      if (Object.prototype.hasOwnProperty.call(row, lowercaseKey)) {
        row[canonicalKey] = row[lowercaseKey];
      }
    }

    // Older sheet templates may use SKU instead of Code. Keep both identifiers
    // in sync so imports update the same product rather than creating duplicates.
    row.code = String(row.code || row.sku || '').trim();
    row.sku = String(row.sku || row.code || '').trim();

    row.__sheetRowNumber = index + 1;

    /*
     * Completely blank spreadsheet rows are ignored.
     *
     * This is important because Google Sheets may contain
     * formatting or an automatically generated code in
     * column A even when the actual product fields are empty.
     */
    const hasProductData = headers.some((header) => {
      if (header === 'id' || header === 'code') {
        return false;
      }

      return String(row[header] || '').trim() !== '';
    });

    if (!hasProductData) {
      continue;
    }

    rows.push(row);
  }

  return rows;
}

function buildSlug(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

function toNumber(value, defaultValue = 0) {
  if (
    value === null ||
    value === undefined ||
    String(value).trim() === ''
  ) {
    return defaultValue;
  }

  const cleaned = String(value)
    .replace(/,/g, '')
    .replace(/ksh/gi, '')
    .replace(/kes/gi, '')
    .trim();

  const number = Number(cleaned);

  return Number.isFinite(number)
    ? number
    : defaultValue;
}

function parseBoolean(value, defaultValue = false) {
  if (
    value === null ||
    value === undefined ||
    String(value).trim() === ''
  ) {
    return defaultValue;
  }

  const normalized = String(value)
    .trim()
    .toLowerCase();

  if (
    ['true', '1', 'yes', 'y'].includes(normalized)
  ) {
    return true;
  }

  if (
    ['false', '0', 'no', 'n'].includes(normalized)
  ) {
    return false;
  }

  return defaultValue;
}

function parseDate(value) {
  if (
    value === null ||
    value === undefined ||
    String(value).trim() === ''
  ) {
    return null;
  }

  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? null
    : date;
}

function parseKeyFeatures(value) {
  if (
    value === null ||
    value === undefined ||
    String(value).trim() === ''
  ) {
    return [];
  }

  return String(value)
    .split('|')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseSpecifications(value) {
  if (
    value === null ||
    value === undefined ||
    String(value).trim() === ''
  ) {
    return {};
  }

  if (
    typeof value === 'object' &&
    value !== null
  ) {
    return value;
  }

  const text = String(value).trim();

  try {
    return JSON.parse(text);
  } catch {
    return {
      details: text,
    };
  }
}

function cleanImageUrl(value) {
  if (
    value === null ||
    value === undefined
  ) {
    return '';
  }

  return String(value).trim();
}

function calculateDiscount(price, oldPrice, suppliedDiscount) {
  if (
    suppliedDiscount !== null &&
    suppliedDiscount !== undefined &&
    String(suppliedDiscount).trim() !== ''
  ) {
    return Math.max(
      0,
      toNumber(suppliedDiscount)
    );
  }

  if (
    oldPrice > 0 &&
    price >= 0 &&
    oldPrice > price
  ) {
    return Math.round(
      ((oldPrice - price) / oldPrice) * 100
    );
  }

  return 0;
}

function normalizeCategoryKey(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\\u0300-\\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\\s+/g, ' ');
}

// Google Sheets templates have historically used broader display labels than
// the canonical catalogue categories. Resolve those labels to existing
// categories; never create categories implicitly during a product import.
const CATEGORY_ALIASES = {
  'computers and laptops': ['Laptops'],
  'computer and laptops': ['Laptops'],
  'computer laptops': ['Laptops'],
  'laptop': ['Laptops'],
  'notebooks': ['Laptops'],
  'desktop computers': ['Desktops'],
  'computer desktops': ['Desktops'],
  'computer accessories': ['Accessories'],
  'pc accessories': ['Accessories'],
  'pc components': ['Components'],
  'computer components': ['Components'],
  'speakers and audio': ['Audio', 'Speakers & Audio'],
  'speakers': ['Audio', 'Speakers & Audio'],
  'audio equipment': ['Audio', 'Speakers & Audio'],
  'routers and networking': ['Networking'],
  'network equipment': ['Networking'],
};

function getCategoryLookupCandidates(value) {
  const original = String(value || '').trim();
  if (!original) return [];

  const aliases = CATEGORY_ALIASES[normalizeCategoryKey(original)] || [];
  return [...new Set([original, ...aliases])];
}

async function findCategory(categoryValue) {
  const categoryName = String(categoryValue || '').trim();

  if (!categoryName) {
    throw new Error('Category is required.');
  }

  // Accept a category ObjectId as well as the human-readable name/slug used
  // by the spreadsheet. This supports sheets populated from admin exports.
  if (mongoose.Types.ObjectId.isValid(categoryName)) {
    const byId = await Category.findById(categoryName);
    if (byId) return byId;
  }

  const candidates = getCategoryLookupCandidates(categoryName);
  for (const candidate of candidates) {
    const escapedName = candidate.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\async function findCategory(categoryValue) {
  const categoryName =
    String(categoryValue || '').trim();

  if (!categoryName) {
    throw new Error(
      'Category is required.'
    );
  }

  const categorySlug =
    buildSlug(categoryName);

  let category =
    await Category.findOne({
      $or: [
        {
          slug: categorySlug,
        },
        {
          name: new RegExp(
            `^${categoryName}$`,
            'i'
          ),
        },
      ],
    });

  if (!category) {
    throw new Error(
      `Category "${categoryName}" was not found.`
    );
  }

  return category;
}');
    const category = await Category.findOne({
      $or: [
        { slug: buildSlug(candidate) },
        { name: new RegExp('^' + escapedName + '

async function findSeller(sellerValue) {
  const value =
    String(sellerValue || '').trim();

  if (!value) {
    return null;
  }

  if (
    mongoose.Types.ObjectId.isValid(value)
  ) {
    const seller =
      await User.findOne({
        _id: value,
        role: 'seller',
        sellerStatus: 'approved',
      });

    if (seller) {
      return seller;
    }
  }

  const sellerByEmail =
    await User.findOne({
      email: value.toLowerCase(),
      role: 'seller',
      sellerStatus: 'approved',
    });

  if (sellerByEmail) {
    return sellerByEmail;
  }

  const sellerByStore =
    await User.findOne({
      'sellerProfile.storeName':
        new RegExp(
          `^${value}$`,
          'i'
        ),
      role: 'seller',
      sellerStatus: 'approved',
    });

  if (sellerByStore) {
    return sellerByStore;
  }

  throw new Error(
    `Approved seller "${value}" was not found.`
  );
}

async function generateUniqueSlug(
  name,
  existingProductId = null
) {
  const baseSlug = buildSlug(name);

  if (!baseSlug) {
    throw new Error(
      'Product name cannot produce a valid slug.'
    );
  }

  let slug = baseSlug;
  let counter = 2;

  while (true) {
    const query = {
      slug,
    };

    if (existingProductId) {
      query._id = {
        $ne: existingProductId,
      };
    }

    const existing =
      await Product.findOne(query)
        .select('_id')
        .lean();

    if (!existing) {
      return slug;
    }

    slug = `${baseSlug}-${counter}`;
    counter++;
  }
}

async function syncProductRow(
  row,
  rowNumber
) {
  const code =
    String(row.code || '')
      .trim()
      .toUpperCase();

  const name =
    String(row.name || '').trim();

  const brand =
    String(row.brand || '').trim();

  const categoryValue =
    String(row.category || '').trim();

  /*
   * Ignore completely blank rows.
   */
  if (
    !code &&
    !name &&
    !brand &&
    !categoryValue
  ) {
    return {
      action: 'skipped',
      rowNumber,
      reason: 'Blank spreadsheet row.',
    };
  }

  /*
   * A row containing product information must have
   * the required identifying fields.
   */
  if (!code) {
    throw new Error(
      `Row ${rowNumber}: Product code is required.`
    );
  }

  if (!name) {
    throw new Error(
      `Row ${rowNumber}: Product name is required.`
    );
  }

  if (!brand) {
    throw new Error(
      `Row ${rowNumber}: Brand is required.`
    );
  }

  if (!categoryValue) {
    throw new Error(
      `Row ${rowNumber}: Category is required.`
    );
  }

  const category =
    await findCategory(categoryValue);

  const price =
    toNumber(row.price);

  const oldPrice =
    toNumber(row.oldPrice);

  const discount =
    calculateDiscount(
      price,
      oldPrice,
      row.discount
    );

  const images = [
    row.image1,
    row.image2,
    row.image3,
    row.image4,
  ]
    .map(cleanImageUrl)
    .filter(Boolean)
    .slice(0, 4);

  const seller =
    await findSeller(row.seller);

  const productData = {
    // Keep the sheet as the ingestion source, while recording who owns the listing.
    source: 'google_sheet',
    origin: seller ? 'seller_store' : 'sylva_owned',
    name,
    brand,
    category: category._id,
    subcategory:
      String(row.subcategory || '').trim(),

    description:
      String(row.description || '').trim(),

    // Sheet headers are normalized to lowercase in getGoogleSheetRows().
    // Accept both spellings so the short description survives every sync.
    shortDescription:
      String(row.shortdescription || row.shortDescription || '').trim(),

    price,
    oldPrice,
    discount,

    images,

    stock:
      Math.max(
        0,
        Math.floor(
          toNumber(row.stock)
        )
      ),

    condition:
      ['New', 'Refurbished', 'Used'].includes(
        String(row.condition || '').trim()
      )
        ? String(row.condition).trim()
        : 'New',

    warranty:
      String(row.warranty || '').trim(),

    warrantyDuration:
      String(
        row.warrantyDuration || ''
      ).trim(),

    warrantyTerms:
      String(
        row.warrantyTerms || ''
      ).trim(),

    deliveryDuration:
      String(
        row.deliveryDuration || ''
      ).trim(),

    deliveryFee:
      Math.max(
        0,
        toNumber(row.deliveryFee)
      ),

    deliveryTerms:
      String(
        row.deliveryTerms || ''
      ).trim(),

    deliveryLocations:
      String(
        row.deliveryLocations || ''
      ).trim(),

    returnPeriod:
      String(
        row.returnPeriod || ''
      ).trim(),

    returnPolicy:
      String(
        row.returnPolicy || ''
      ).trim(),

    returnConditions:
      String(
        row.returnConditions || ''
      ).trim(),

    whatsIncluded:
      String(
        row.whatsIncluded || ''
      ).trim(),

    keyFeatures:
      parseKeyFeatures(
        row.keyFeatures
      ),

    specifications:
      parseSpecifications(
        row.specifications
      ),

    featured:
      parseBoolean(
        row.featured
      ),

    isNew:
      parseBoolean(
        row.isNew
      ),

    flashSale:
      parseBoolean(
        row.flashSale
      ),

    offer:
      parseBoolean(
        row.offer
      ),

    offerMessage:
      String(
        row.offerMessage || ''
      ).trim(),

    offerStartDate:
      parseDate(
        row.offerStartDate
      ),

    offerEndDate:
      parseDate(
        row.offerEndDate
      ),

    isActive:
      parseBoolean(
        row.isActive,
        true
      ),

    seller:
      seller ? seller._id : null,

    approvalStatus: 'approved',

    rejectionReason: '',

    approvedAt: new Date(),
  };

  /*
   * Code is now the primary product identifier.
   */
  let product =
    await Product.findOne({
      code,
    });

  /*
   * Legacy fallback:
   *
   * If a product still has an old SKU matching the
   * Sheet code, update it rather than creating a duplicate.
   */
  if (!product) {
    product =
      await Product.findOne({
        sku: code,
      });
  }

  if (product) {
    /*
     * Keep the existing product ID.
     * Keep the existing legacy SKU for now.
     */
    const existingSlug =
      product.slug;

    Object.assign(
      product,
      productData
    );

    product.code = code;

    /*
     * Do not unnecessarily change an existing slug.
     */
    if (existingSlug) {
      product.slug = existingSlug;
    }

    await product.save();

    return {
      action: 'updated',
      rowNumber,
      code,
      productId: product._id,
      name: product.name,
    };
  }

  const slug =
    await generateUniqueSlug(
      name
    );

  const newProduct =
    await Product.create({
      ...productData,

      code,

      /*
       * Keep SKU populated for backward compatibility
       * while the rest of the application is migrated
       * from SKU to Code.
       */
      sku: code,

      slug,
    });

  return {
    action: 'created',
    rowNumber,
    code,
    productId: newProduct._id,
    name: newProduct.name,
  };
}

async function syncGoogleSheetProducts() {
  const rows =
    await getGoogleSheetRows();

  const result = {
    success: true,
    totalRows: rows.length,
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    deactivated: 0,
    products: [],
    errors: [],
  };

  /*
   * An empty/blank sheet must never be interpreted as an instruction
   * to remove the entire catalogue.
   */
  if (rows.length === 0) {
    return {
      ...result,
      success: false,
      message: 'Google Sheet contains no product rows. No products were changed; add valid rows before syncing.',
    };
  }

  const processedCodes =
    new Set();

  for (const row of rows) {
    const rowNumber =
      row.__sheetRowNumber;

    const code =
      String(row.code || '')
        .trim()
        .toUpperCase();

    /*
     * Ignore completely blank rows.
     */
    const hasProductData =
      Object.entries(row).some(
        ([key, value]) => {
          if (
            key === '__sheetRowNumber' ||
            key === 'id' ||
            key === 'code'
          ) {
            return false;
          }

          return (
            String(value || '').trim() !== ''
          );
        }
      );

    if (!hasProductData) {
      result.skipped++;

      result.products.push({
        action: 'skipped',
        rowNumber,
        reason: 'Blank spreadsheet row.',
      });

      continue;
    }

    if (!code) {
      result.failed++;

      result.errors.push({
        rowNumber,
        error:
          'Product code is required.',
      });

      continue;
    }

    if (processedCodes.has(code)) {
      result.failed++;

      result.errors.push({
        rowNumber,
        code,
        error:
          `Duplicate product code "${code}" found in the same Google Sheet.`,
      });

      continue;
    }

    processedCodes.add(code);

    try {
      const syncResult =
        await syncProductRow(
          row,
          rowNumber
        );

      if (
        syncResult.action ===
        'created'
      ) {
        result.created++;
      } else if (
        syncResult.action ===
        'updated'
      ) {
        result.updated++;
      } else if (
        syncResult.action ===
        'skipped'
      ) {
        result.skipped++;
      }

      result.products.push(
        syncResult
      );
    } catch (error) {
      result.failed++;

      result.errors.push({
        rowNumber,
        code,
        error:
          error.message ||
          'Unable to sync product.',
      });
    }
  }

  result.success =
    result.failed === 0;

  /*
   * Reconcile deletions only after every spreadsheet row succeeds.
   * If even one row fails (for example, because its category is missing),
   * do not infer that absent products were intentionally deleted.
   *
   * The first condition covers products already marked as sheet-managed.
   * The second is a cautious legacy migration for old sheet imports:
   * seller-less SYLT-### records whose SKU exactly matches their code.
   * Products are deactivated, not hard-deleted, so they can be restored.
   */
  if (result.success && rows.length > 0) {
    const managedCandidates = await Product.find(
      mongoose.trusted({
        $or: [
          { source: 'google_sheet' },
          {
            // Matches both missing and explicitly null source fields,
            // without passing a nested $exists object to Mongoose casting.
            source: null,
            seller: null,
            code: /^SYLT-\d+$/i,
          },
        ],
      })
    )
      .select('_id code sku source seller isActive name')
      .lean();

    const activeSheetCodes = new Set(
      [...processedCodes].map((code) =>
        String(code).trim().toUpperCase()
      )
    );

    const staleIds = managedCandidates
      .filter((product) => {
        const code = String(product.code || '')
          .trim()
          .toUpperCase();

        if (!code || activeSheetCodes.has(code)) {
          return false;
        }

        if (product.source === 'google_sheet') {
          return true;
        }

        // Only classify a legacy record as sheet-owned when its old SKU
        // exactly matches the SYLT product code used by this importer.
        return (
          !product.source &&
          !product.seller &&
          String(product.sku || '').trim().toUpperCase() === code
        );
      })
      .map((product) => product._id);

    if (staleIds.length > 0) {
      const deactivation = await Product.updateMany(
        mongoose.trusted({
          _id: mongoose.trusted({ $in: staleIds }),
        }),
        {
          $set: {
            isActive: false,
            source: 'google_sheet',
          },
        }
      );

      result.deactivated =
        deactivation.modifiedCount ??
        deactivation.nModified ??
        0;

      result.products.push({
        action: 'deactivated',
        count: result.deactivated,
        reason: 'Products previously managed by Google Sheets are missing from the latest successful sheet import.',
      });
    }
  } else if (result.failed > 0) {
    result.message =
      'Some spreadsheet rows failed. No missing products were deactivated; fix the listed errors and run the sync again.';
  }

  return result;
}

module.exports = {
  getGoogleSheetRows,
  syncGoogleSheetProducts,
  normalizeCategoryKey,
  getCategoryLookupCandidates,
};, 'i') },
      ],
    });
    if (category) return category;
  }

  throw new Error(
    `Category "${categoryName}" was not found. Tried matching: ${candidates.join(', ')}. Use an existing Sylva catalogue category or its category ID.`
  );
}

async function findSeller(sellerValue) {
  const value =
    String(sellerValue || '').trim();

  if (!value) {
    return null;
  }

  if (
    mongoose.Types.ObjectId.isValid(value)
  ) {
    const seller =
      await User.findOne({
        _id: value,
        role: 'seller',
        sellerStatus: 'approved',
      });

    if (seller) {
      return seller;
    }
  }

  const sellerByEmail =
    await User.findOne({
      email: value.toLowerCase(),
      role: 'seller',
      sellerStatus: 'approved',
    });

  if (sellerByEmail) {
    return sellerByEmail;
  }

  const sellerByStore =
    await User.findOne({
      'sellerProfile.storeName':
        new RegExp(
          `^${value}$`,
          'i'
        ),
      role: 'seller',
      sellerStatus: 'approved',
    });

  if (sellerByStore) {
    return sellerByStore;
  }

  throw new Error(
    `Approved seller "${value}" was not found.`
  );
}

async function generateUniqueSlug(
  name,
  existingProductId = null
) {
  const baseSlug = buildSlug(name);

  if (!baseSlug) {
    throw new Error(
      'Product name cannot produce a valid slug.'
    );
  }

  let slug = baseSlug;
  let counter = 2;

  while (true) {
    const query = {
      slug,
    };

    if (existingProductId) {
      query._id = {
        $ne: existingProductId,
      };
    }

    const existing =
      await Product.findOne(query)
        .select('_id')
        .lean();

    if (!existing) {
      return slug;
    }

    slug = `${baseSlug}-${counter}`;
    counter++;
  }
}

async function syncProductRow(
  row,
  rowNumber
) {
  const code =
    String(row.code || '')
      .trim()
      .toUpperCase();

  const name =
    String(row.name || '').trim();

  const brand =
    String(row.brand || '').trim();

  const categoryValue =
    String(row.category || '').trim();

  /*
   * Ignore completely blank rows.
   */
  if (
    !code &&
    !name &&
    !brand &&
    !categoryValue
  ) {
    return {
      action: 'skipped',
      rowNumber,
      reason: 'Blank spreadsheet row.',
    };
  }

  /*
   * A row containing product information must have
   * the required identifying fields.
   */
  if (!code) {
    throw new Error(
      `Row ${rowNumber}: Product code is required.`
    );
  }

  if (!name) {
    throw new Error(
      `Row ${rowNumber}: Product name is required.`
    );
  }

  if (!brand) {
    throw new Error(
      `Row ${rowNumber}: Brand is required.`
    );
  }

  if (!categoryValue) {
    throw new Error(
      `Row ${rowNumber}: Category is required.`
    );
  }

  const category =
    await findCategory(categoryValue);

  const price =
    toNumber(row.price);

  const oldPrice =
    toNumber(row.oldPrice);

  const discount =
    calculateDiscount(
      price,
      oldPrice,
      row.discount
    );

  const images = [
    row.image1,
    row.image2,
    row.image3,
    row.image4,
  ]
    .map(cleanImageUrl)
    .filter(Boolean)
    .slice(0, 4);

  const seller =
    await findSeller(row.seller);

  const productData = {
    // Keep the sheet as the ingestion source, while recording who owns the listing.
    source: 'google_sheet',
    origin: seller ? 'seller_store' : 'sylva_owned',
    name,
    brand,
    category: category._id,
    subcategory:
      String(row.subcategory || '').trim(),

    description:
      String(row.description || '').trim(),

    // Sheet headers are normalized to lowercase in getGoogleSheetRows().
    // Accept both spellings so the short description survives every sync.
    shortDescription:
      String(row.shortdescription || row.shortDescription || '').trim(),

    price,
    oldPrice,
    discount,

    images,

    stock:
      Math.max(
        0,
        Math.floor(
          toNumber(row.stock)
        )
      ),

    condition:
      ['New', 'Refurbished', 'Used'].includes(
        String(row.condition || '').trim()
      )
        ? String(row.condition).trim()
        : 'New',

    warranty:
      String(row.warranty || '').trim(),

    warrantyDuration:
      String(
        row.warrantyDuration || ''
      ).trim(),

    warrantyTerms:
      String(
        row.warrantyTerms || ''
      ).trim(),

    deliveryDuration:
      String(
        row.deliveryDuration || ''
      ).trim(),

    deliveryFee:
      Math.max(
        0,
        toNumber(row.deliveryFee)
      ),

    deliveryTerms:
      String(
        row.deliveryTerms || ''
      ).trim(),

    deliveryLocations:
      String(
        row.deliveryLocations || ''
      ).trim(),

    returnPeriod:
      String(
        row.returnPeriod || ''
      ).trim(),

    returnPolicy:
      String(
        row.returnPolicy || ''
      ).trim(),

    returnConditions:
      String(
        row.returnConditions || ''
      ).trim(),

    whatsIncluded:
      String(
        row.whatsIncluded || ''
      ).trim(),

    keyFeatures:
      parseKeyFeatures(
        row.keyFeatures
      ),

    specifications:
      parseSpecifications(
        row.specifications
      ),

    featured:
      parseBoolean(
        row.featured
      ),

    isNew:
      parseBoolean(
        row.isNew
      ),

    flashSale:
      parseBoolean(
        row.flashSale
      ),

    offer:
      parseBoolean(
        row.offer
      ),

    offerMessage:
      String(
        row.offerMessage || ''
      ).trim(),

    offerStartDate:
      parseDate(
        row.offerStartDate
      ),

    offerEndDate:
      parseDate(
        row.offerEndDate
      ),

    isActive:
      parseBoolean(
        row.isActive,
        true
      ),

    seller:
      seller ? seller._id : null,

    approvalStatus: 'approved',

    rejectionReason: '',

    approvedAt: new Date(),
  };

  /*
   * Code is now the primary product identifier.
   */
  let product =
    await Product.findOne({
      code,
    });

  /*
   * Legacy fallback:
   *
   * If a product still has an old SKU matching the
   * Sheet code, update it rather than creating a duplicate.
   */
  if (!product) {
    product =
      await Product.findOne({
        sku: code,
      });
  }

  if (product) {
    /*
     * Keep the existing product ID.
     * Keep the existing legacy SKU for now.
     */
    const existingSlug =
      product.slug;

    Object.assign(
      product,
      productData
    );

    product.code = code;

    /*
     * Do not unnecessarily change an existing slug.
     */
    if (existingSlug) {
      product.slug = existingSlug;
    }

    await product.save();

    return {
      action: 'updated',
      rowNumber,
      code,
      productId: product._id,
      name: product.name,
    };
  }

  const slug =
    await generateUniqueSlug(
      name
    );

  const newProduct =
    await Product.create({
      ...productData,

      code,

      /*
       * Keep SKU populated for backward compatibility
       * while the rest of the application is migrated
       * from SKU to Code.
       */
      sku: code,

      slug,
    });

  return {
    action: 'created',
    rowNumber,
    code,
    productId: newProduct._id,
    name: newProduct.name,
  };
}

async function syncGoogleSheetProducts() {
  const rows =
    await getGoogleSheetRows();

  const result = {
    success: true,
    totalRows: rows.length,
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    deactivated: 0,
    products: [],
    errors: [],
  };

  /*
   * An empty/blank sheet must never be interpreted as an instruction
   * to remove the entire catalogue.
   */
  if (rows.length === 0) {
    return {
      ...result,
      success: false,
      message: 'Google Sheet contains no product rows. No products were changed; add valid rows before syncing.',
    };
  }

  const processedCodes =
    new Set();

  for (const row of rows) {
    const rowNumber =
      row.__sheetRowNumber;

    const code =
      String(row.code || '')
        .trim()
        .toUpperCase();

    /*
     * Ignore completely blank rows.
     */
    const hasProductData =
      Object.entries(row).some(
        ([key, value]) => {
          if (
            key === '__sheetRowNumber' ||
            key === 'id' ||
            key === 'code'
          ) {
            return false;
          }

          return (
            String(value || '').trim() !== ''
          );
        }
      );

    if (!hasProductData) {
      result.skipped++;

      result.products.push({
        action: 'skipped',
        rowNumber,
        reason: 'Blank spreadsheet row.',
      });

      continue;
    }

    if (!code) {
      result.failed++;

      result.errors.push({
        rowNumber,
        error:
          'Product code is required.',
      });

      continue;
    }

    if (processedCodes.has(code)) {
      result.failed++;

      result.errors.push({
        rowNumber,
        code,
        error:
          `Duplicate product code "${code}" found in the same Google Sheet.`,
      });

      continue;
    }

    processedCodes.add(code);

    try {
      const syncResult =
        await syncProductRow(
          row,
          rowNumber
        );

      if (
        syncResult.action ===
        'created'
      ) {
        result.created++;
      } else if (
        syncResult.action ===
        'updated'
      ) {
        result.updated++;
      } else if (
        syncResult.action ===
        'skipped'
      ) {
        result.skipped++;
      }

      result.products.push(
        syncResult
      );
    } catch (error) {
      result.failed++;

      result.errors.push({
        rowNumber,
        code,
        error:
          error.message ||
          'Unable to sync product.',
      });
    }
  }

  result.success =
    result.failed === 0;

  /*
   * Reconcile deletions only after every spreadsheet row succeeds.
   * If even one row fails (for example, because its category is missing),
   * do not infer that absent products were intentionally deleted.
   *
   * The first condition covers products already marked as sheet-managed.
   * The second is a cautious legacy migration for old sheet imports:
   * seller-less SYLT-### records whose SKU exactly matches their code.
   * Products are deactivated, not hard-deleted, so they can be restored.
   */
  if (result.success && rows.length > 0) {
    const managedCandidates = await Product.find(
      mongoose.trusted({
        $or: [
          { source: 'google_sheet' },
          {
            // Matches both missing and explicitly null source fields,
            // without passing a nested $exists object to Mongoose casting.
            source: null,
            seller: null,
            code: /^SYLT-\d+$/i,
          },
        ],
      })
    )
      .select('_id code sku source seller isActive name')
      .lean();

    const activeSheetCodes = new Set(
      [...processedCodes].map((code) =>
        String(code).trim().toUpperCase()
      )
    );

    const staleIds = managedCandidates
      .filter((product) => {
        const code = String(product.code || '')
          .trim()
          .toUpperCase();

        if (!code || activeSheetCodes.has(code)) {
          return false;
        }

        if (product.source === 'google_sheet') {
          return true;
        }

        // Only classify a legacy record as sheet-owned when its old SKU
        // exactly matches the SYLT product code used by this importer.
        return (
          !product.source &&
          !product.seller &&
          String(product.sku || '').trim().toUpperCase() === code
        );
      })
      .map((product) => product._id);

    if (staleIds.length > 0) {
      const deactivation = await Product.updateMany(
        mongoose.trusted({
          _id: mongoose.trusted({ $in: staleIds }),
        }),
        {
          $set: {
            isActive: false,
            source: 'google_sheet',
          },
        }
      );

      result.deactivated =
        deactivation.modifiedCount ??
        deactivation.nModified ??
        0;

      result.products.push({
        action: 'deactivated',
        count: result.deactivated,
        reason: 'Products previously managed by Google Sheets are missing from the latest successful sheet import.',
      });
    }
  } else if (result.failed > 0) {
    result.message =
      'Some spreadsheet rows failed. No missing products were deactivated; fix the listed errors and run the sync again.';
  }

  return result;
}

module.exports = {
  getGoogleSheetRows,
  syncGoogleSheetProducts,
};