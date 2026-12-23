const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const cloudinary = require('../config/cloudinary');
const { protect, adminOnly } = require('../middleware/authMiddleware');
const AffiliateProduct = require('../models/AffiliateProduct');
const AmazonAffiliateSettings = require('../models/AmazonAffiliateSettings');
const PinterestConnection = require('../models/PinterestConnection');
const PinterestOAuthState = require('../models/PinterestOAuthState');

const router = express.Router();
const pinterestCreativeUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, callback) => {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype)) {
      return callback(new Error('Pinterest designs must be PNG, JPG or WEBP images.'));
    }
    callback(null, true);
  },
});
const uploadPinterestCreative = (buffer) => new Promise((resolve, reject) => {
  const stream = cloudinary.uploader.upload_stream({
    folder: 'sylva/affiliate-pinterest',
    resource_type: 'image',
    type: 'upload',
    format: 'png',
    transformation: [{ width: 1000, height: 1500, crop: 'limit' }],
    use_filename: false,
    unique_filename: true,
  }, (error, result) => error ? reject(error) : resolve(result));
  stream.end(buffer);
});
const pinterestScopes = ['boards:read', 'boards:write', 'pins:read', 'pins:write', 'user_accounts:read'];
const connectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, message: 'Too many affiliate integration requests. Try again later.' },
});

const encrypt = (value) => {
  const key = Buffer.from(String(process.env.PINTEREST_TOKEN_ENCRYPTION_KEY || ''), 'hex');
  if (key.length !== 32) throw new Error('PINTEREST_TOKEN_ENCRYPTION_KEY must be a 64-character hex value.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted.toString('hex')].join('.');
};
const decrypt = (value) => {
  const [ivHex, tagHex, encryptedHex] = String(value || '').split('.');
  const key = Buffer.from(String(process.env.PINTEREST_TOKEN_ENCRYPTION_KEY || ''), 'hex');
  if (key.length !== 32 || !ivHex || !tagHex || !encryptedHex) throw new Error('Pinterest token encryption is unavailable.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(encryptedHex, 'hex')), decipher.final()]).toString('utf8');
};

async function getPinterestAccessToken(connection) {
  if (connection.accessTokenExpiresAt && connection.accessTokenExpiresAt.getTime() > Date.now() + 60000) {
    return decrypt(connection.accessTokenEncrypted);
  }
  if (!connection.refreshTokenEncrypted) throw new Error('Pinterest access token expired. Reconnect the Pinterest account.');
  const credentials = Buffer.from(pinterestClientId() + ':' + pinterestClientSecret()).toString('base64');
  const response = await fetch(pinterestApiBaseUrl() + '/v5/oauth/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + credentials, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: decrypt(connection.refreshTokenEncrypted) }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw new Error('Pinterest token refresh failed. Reconnect Pinterest in Sylva Admin.');
  connection.accessTokenEncrypted = encrypt(data.access_token);
  if (data.refresh_token) connection.refreshTokenEncrypted = encrypt(data.refresh_token);
  connection.accessTokenExpiresAt = data.expires_in ? new Date(Date.now() + Number(data.expires_in) * 1000) : null;
  if (data.refresh_token_expires_in) connection.refreshTokenExpiresAt = new Date(Date.now() + Number(data.refresh_token_expires_in) * 1000);
  await connection.save();
  return data.access_token;
}

const pinterestApiBaseUrl = () => {
  const configured = String(process.env.PINTEREST_API_BASE_URL || 'https://api-sandbox.pinterest.com').trim().replace(/\/+$/, '');
  if (!['https://api-sandbox.pinterest.com', 'https://api.pinterest.com'].includes(configured)) {
    throw new Error('PINTEREST_API_BASE_URL must be https://api-sandbox.pinterest.com or https://api.pinterest.com.');
  }
  return configured;
};
const pinterestClientId = () => process.env.PINTEREST_CLIENT_ID || process.env.PINTEREST_APP_ID || '';
const pinterestClientSecret = () => process.env.PINTEREST_CLIENT_SECRET || process.env.PINTEREST_APP_SECRET || '';
const pinterestConfigured = () => Boolean(
  pinterestClientId() &&
  pinterestClientSecret() &&
  process.env.PINTEREST_REDIRECT_URI &&
  /^[a-f0-9]{64}$/i.test(process.env.PINTEREST_TOKEN_ENCRYPTION_KEY || '')
);
const amazonTag = async () => {
  const settings = await AmazonAffiliateSettings.findOne({ key: 'primary' }).lean();
  return String(settings?.associateTag || process.env.AMAZON_ASSOCIATE_TAG || '').trim();
};
let creatorsToken = '';
let creatorsTokenExpiresAt = 0;
const creatorsConfigured = async () => Boolean(process.env.AMAZON_CREATORS_CREDENTIAL_ID && process.env.AMAZON_CREATORS_CREDENTIAL_SECRET && process.env.AMAZON_CREATORS_CREDENTIAL_VERSION && await amazonTag());
async function getCreatorsToken() {
  if (creatorsToken && Date.now() < creatorsTokenExpiresAt - 60000) return creatorsToken;
  const response = await fetch('https://api.amazon.com/auth/o2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: process.env.AMAZON_CREATORS_CREDENTIAL_ID,
      client_secret: process.env.AMAZON_CREATORS_CREDENTIAL_SECRET,
      scope: 'creatorsapi::default',
    }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw new Error('Amazon Creators API authentication failed (HTTP ' + response.status + '). Confirm credential version 3.1 and API entitlement.');
  creatorsToken = data.access_token;
  creatorsTokenExpiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
  return creatorsToken;
}
async function creatorsRequest(path, payload) {
  const token = await getCreatorsToken();
  const response = await fetch('https://creatorsapi.amazon/catalog/v1/' + path, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'x-marketplace': 'www.amazon.com',
    },
    body: JSON.stringify({ ...payload, marketplace: 'www.amazon.com', partnerTag: await amazonTag() }),
    signal: AbortSignal.timeout(25000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error('Amazon Creators API request failed (HTTP ' + response.status + '). Check API entitlement, credentials and partner tag.');
  return data;
}

const parseAffiliateUrl = (value) => {
  try {
    const url = new URL(String(value || '').trim());
    const host = url.hostname.toLowerCase();
    const isShortLink = host === 'amzn.to' || host === 'link.amazon';
    const isAmazonProductHost = host === 'amazon.com' || host === 'www.amazon.com';
    if (url.protocol !== 'https:' || (!isShortLink && !isAmazonProductHost) || url.username || url.password || url.port) return null;
    const hasTag = [...url.searchParams.entries()].some(([key, value]) => key.toLowerCase() === 'tag' && Boolean(value.trim()));
    return { url, isShortLink, hasTag, ready: isShortLink || hasTag };
  } catch { return null; }
};
const validAmazonUrl = (value) => Boolean(parseAffiliateUrl(value));
function prepareAffiliateUrl(value, associateTag) {
  const parsed = parseAffiliateUrl(value);
  if (!parsed) return { valid: false, reason: 'Use an HTTPS Amazon.com, amzn.to or link.amazon URL.' };
  if (parsed.ready) return { valid: true, url: String(value).trim() };
  if (!associateTag) return { valid: false, reason: 'This Amazon.com link has no tag=. Paste the exact SiteStripe link or configure the Associates tracking ID.' };
  const original = String(value).trim();
  const hashIndex = original.indexOf('#');
  const base = hashIndex >= 0 ? original.slice(0, hashIndex) : original;
  const fragment = hashIndex >= 0 ? original.slice(hashIndex) : '';
  const separator = base.includes('?') ? (/[?&]$/.test(base) ? '' : '&') : '?';
  return { valid: true, url: base + separator + 'tag=' + encodeURIComponent(associateTag) + fragment, appendedTag: true };
}

const extractAmazonAsin = (value) => {
  const input = String(value || '').trim();
  if (/^[A-Z0-9]{10}$/i.test(input)) return input.toUpperCase();
  try {
    const url = new URL(input);
    if (!parseAffiliateUrl(input)) return '';
    const match = url.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:[/?]|$)/i);
    return match ? match[1].toUpperCase() : '';
  } catch { return ''; }
};

router.get('/public/products', async (req, res) => {
  try {
    const products = await AffiliateProduct.find({ status: mongoose.trusted({ $in: ['ready', 'published'] }) })
      .select('asin title description imageUrl amazonUrl status fulfillmentStatus sellerName featured dailyOffer updatedAt')
      .sort({ featured: -1, dailyOffer: -1, updatedAt: -1 }).limit(200).lean();
    return res.json({ success: true, products });
  } catch (error) {
    console.error('[Affiliate] Public recommendations query failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to load affiliate recommendations.' });
  }
});

router.get('/status', protect, adminOnly, async (req, res) => {
  try {
    const connection = await PinterestConnection.findOne({ provider: 'pinterest' }).lean();
    const associateTag = await amazonTag();
    const hasCreatorsCredentials = await creatorsConfigured();
    return res.json({
      success: true,
      data: {
        amazon: {
          marketplace: 'amazon.com',
          associateTagConfigured: Boolean(associateTag),
          associateTag,
          creatorsApiConfigured: hasCreatorsCredentials,
          productSearchAvailable: hasCreatorsCredentials && process.env.AMAZON_MOBILE_CONTENT_APPROVED === 'true',
          note: !hasCreatorsCredentials ? 'Creators API credentials are not configured. Use the compliant ASIN workflow with original product copy.' : process.env.AMAZON_MOBILE_CONTENT_APPROVED === 'true' ? 'Creators API credentials and mobile-content approval are configured. Verify written approval covers this exact site.' : 'Creators API credentials are configured, but API product content remains disabled until written approval for this mobile-optimized site is documented.',
        },
        pinterest: {
          configured: pinterestConfigured(),
          connected: connection?.status === 'connected',
          status: connection?.status || 'disconnected',
          username: connection?.username || '',
          accountId: connection?.accountId || '',
          accessTokenExpiresAt: connection?.accessTokenExpiresAt || null,
          lastError: connection?.lastError || '',
        },
      },
    });
  } catch {
    return res.status(500).json({ success: false, message: 'Unable to load affiliate integration status.' });
  }
});

router.post('/pinterest/connect', protect, adminOnly, connectLimiter, async (req, res) => {
  try {
    if (!pinterestConfigured()) return res.status(503).json({ success: false, code: 'PINTEREST_NOT_CONFIGURED', message: 'Configure Pinterest app credentials, callback URL and a 32-byte token encryption key in the backend environment.' });
    const state = crypto.randomBytes(32).toString('hex');
    await PinterestOAuthState.deleteMany({ createdBy: req.user._id });
    await PinterestOAuthState.create({
      stateHash: crypto.createHash('sha256').update(state).digest('hex'),
      createdBy: req.user._id,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });
    const url = new URL('https://www.pinterest.com/oauth/');
    url.searchParams.set('client_id', pinterestClientId());
    url.searchParams.set('redirect_uri', process.env.PINTEREST_REDIRECT_URI);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', pinterestScopes.join(','));
    url.searchParams.set('state', state);
    return res.json({ success: true, authorizationUrl: url.toString() });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Unable to start Pinterest authorization.' });
  }
});

router.get('/pinterest/callback', async (req, res) => {
  const code = String(req.query.code || '').trim();
  const state = String(req.query.state || '').trim();
  if (req.query.error || !code || !state) return res.status(400).send('Pinterest authorization was not completed. Return to Sylva Admin and try again.');
  try {
    const stateHash = crypto.createHash('sha256').update(state).digest('hex');
    const record = await PinterestOAuthState.findOneAndDelete({ stateHash });
    if (!record || record.expiresAt <= new Date()) return res.status(400).send('Pinterest authorization session expired. Return to Sylva Admin and reconnect.');
    const credentials = Buffer.from(pinterestClientId() + ':' + pinterestClientSecret()).toString('base64');
    const tokenResponse = await fetch(pinterestApiBaseUrl() + '/v5/oauth/token', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + credentials, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: process.env.PINTEREST_REDIRECT_URI }),
      signal: AbortSignal.timeout(20000),
    });
    const token = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !token.access_token) throw new Error('Pinterest token exchange failed with status ' + tokenResponse.status);
    const profileResponse = await fetch(pinterestApiBaseUrl() + '/v5/user_account', { headers: { Authorization: 'Bearer ' + token.access_token }, signal: AbortSignal.timeout(15000) });
    const profile = await profileResponse.json().catch(() => ({}));
    if (!profileResponse.ok || !profile.id || !profile.username) {
      const apiError = profile.error || profile;
      const detail = String(apiError.message || apiError.error_description || 'Pinterest did not return a valid account profile.').replace(/[\\r\\n\\t]+/g, ' ').slice(0, 300);
      throw new Error('Pinterest account verification failed (HTTP ' + profileResponse.status + '): ' + detail);
    }
    await PinterestConnection.findOneAndUpdate({ provider: 'pinterest' }, { $set: {
      status: 'connected',
      accountId: String(profile.id || ''),
      username: String(profile.username || ''),
      accessTokenEncrypted: encrypt(token.access_token),
      refreshTokenEncrypted: token.refresh_token ? encrypt(token.refresh_token) : '',
      accessTokenExpiresAt: token.expires_in ? new Date(Date.now() + Number(token.expires_in) * 1000) : null,
      refreshTokenExpiresAt: token.refresh_token_expires_in ? new Date(Date.now() + Number(token.refresh_token_expires_in) * 1000) : null,
      lastConnectedAt: new Date(),
      lastError: '',
    } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    const frontend = new URL(process.env.FRONTEND_URL || 'https://www.sylvatechnologies.co.ke');
    frontend.protocol = 'https:';
    if (frontend.hostname === 'sylvatechnologies.co.ke') frontend.hostname = 'www.sylvatechnologies.co.ke';
    frontend.pathname = '/admin/affiliate-centre';
    frontend.search = '?pinterest=connected';
    frontend.hash = '';
    return res.redirect(frontend.toString());
  } catch (error) {
    console.error('[Affiliate] Pinterest OAuth callback failed:', error.message);
    return res.status(502).send('Sylva could not complete Pinterest authorization. Check the Pinterest app settings and callback URL.');
  }
});

router.get('/pinterest/boards', protect, adminOnly, async (req, res) => {
  try {
    const connection = await PinterestConnection.findOne({ provider: 'pinterest' }).select('+accessTokenEncrypted +refreshTokenEncrypted');
    if (!connection || connection.status !== 'connected' || !connection.accessTokenEncrypted) return res.status(409).json({ success: false, message: 'Connect Pinterest before loading boards.' });
    const apiBaseUrl = pinterestApiBaseUrl();
    const response = await fetch(apiBaseUrl + '/v5/boards?page_size=100', { headers: { Authorization: 'Bearer ' + await getPinterestAccessToken(connection) }, signal: AbortSignal.timeout(20000) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const apiError = data.error || data;
      const code = String(apiError.code || apiError.error_code || data.code || '').slice(0, 100);
      const detail = String(apiError.message || apiError.error_description || data.message || 'Pinterest rejected the board-list request.')
        .replace(/[\\r\\n\\t]+/g, ' ').replace(/\\s{2,}/g, ' ').trim().slice(0, 400);
      console.error('[Affiliate] Pinterest board listing rejected:', JSON.stringify({ status: response.status, code: code || null, message: detail, environment: apiBaseUrl.includes('sandbox') ? 'sandbox' : 'production' }));
      return res.status(502).json({
        success: false,
        code: 'PINTEREST_BOARDS_FETCH_FAILED',
        pinterestHttpStatus: response.status,
        pinterestErrorCode: code || null,
        environment: apiBaseUrl.includes('sandbox') ? 'sandbox' : 'production',
        message: 'Pinterest could not load boards (HTTP ' + response.status + (code ? ', code ' + code : '') + '): ' + detail,
      });
    }
    const boards = Array.isArray(data.items) ? data.items : [];
    console.info('[Affiliate] Pinterest boards loaded:', JSON.stringify({ count: boards.length, environment: apiBaseUrl.includes('sandbox') ? 'sandbox' : 'production', username: connection.username || null }));
    return res.json({ success: true, boards, bookmark: data.bookmark || null, environment: apiBaseUrl.includes('sandbox') ? 'sandbox' : 'production' });
  } catch (error) {
    console.error('[Affiliate] Pinterest board listing failed:', error.message);
    return res.status(502).json({ success: false, code: 'PINTEREST_BOARDS_FETCH_FAILED', message: error.message || 'Unable to load Pinterest boards.' });
  }
});

router.post('/amazon/settings', protect, adminOnly, async (req, res) => {
  try {
    const associateTag = String(req.body.associateTag || '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(associateTag)) {
      return res.status(400).json({ success: false, message: 'Enter a valid Amazon Associates tracking ID (letters, numbers, hyphens or underscores only).' });
    }
    await AmazonAffiliateSettings.findOneAndUpdate(
      { key: 'primary' },
      { $set: { associateTag, updatedBy: req.user._id } },
      { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true }
    );
    const generatedProducts = await AffiliateProduct.find({ affiliateLinkSource: 'generated' }).select('_id asin').lean();
    for (const item of generatedProducts) {
      await AffiliateProduct.updateOne({ _id: item._id }, { $set: { amazonUrl: 'https://www.amazon.com/dp/' + item.asin + '?tag=' + encodeURIComponent(associateTag), associateTag } });
    }
    return res.json({ success: true, associateTag, message: 'Amazon Associates tracking ID saved. New generated links will use this ID.' });
  } catch (error) {
    console.error('[Affiliate] Amazon Associates settings save failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to save the Amazon Associates tracking ID.' });
  }
});

router.post('/amazon/search', protect, adminOnly, connectLimiter, async (req, res) => {
  try {
    if (!await creatorsConfigured()) return res.status(503).json({ success: false, code: 'AMAZON_CREATORS_API_NOT_CONFIGURED', message: 'Configure your Amazon.com Associates tag and Creators API credentials in Render.' });
    if (process.env.AMAZON_MOBILE_CONTENT_APPROVED !== 'true') return res.status(403).json({ success: false, code: 'AMAZON_MOBILE_CONTENT_APPROVAL_REQUIRED', message: 'Amazon Program Content search is disabled until written approval for use on Sylva mobile-optimized site is documented.' });
    const keywords = String(req.body.keywords || '').trim().slice(0, 120);
    if (keywords.length < 2) return res.status(400).json({ success: false, message: 'Enter at least two characters to search Amazon.' });
    const data = await creatorsRequest('searchItems', {
      keywords,
      itemCount: 10,
      resources: ['images.primary.large', 'itemInfo.title', 'itemInfo.features'],
    });
    const items = data.searchResult?.items || [];
    const tag = await amazonTag();
    return res.json({ success: true, items: items.map(item => ({
      asin: item.asin,
      title: item.itemInfo?.title?.displayValue || '',
      features: item.itemInfo?.features?.displayValues || [],
      imageUrl: item.images?.primary?.large?.url || item.images?.primary?.medium?.url || '',
      amazonUrl: item.detailPageURL || ('https://www.amazon.com/dp/' + item.asin + '?tag=' + encodeURIComponent(tag)),
    })) });
  } catch (error) {
    console.error('[Affiliate] Amazon search failed:', error.message);
    return res.status(502).json({ success: false, message: error.message || 'Amazon product search failed.' });
  }
});

router.post('/amazon/import', protect, adminOnly, connectLimiter, async (req, res) => {
  try {
    if (!await creatorsConfigured()) return res.status(503).json({ success: false, code: 'AMAZON_CREATORS_API_NOT_CONFIGURED', message: 'Configure your Amazon.com Associates tag and Creators API credentials in Render.' });
    const asinInput = String(req.body.asin || '').trim();
    const asin = extractAmazonAsin(asinInput);
    const title = String(req.body.title || '').trim();
    const description = String(req.body.description || '').trim();
    const imageUrl = String(req.body.imageUrl || '').trim();
    const pinterestCreativeUrl = String(req.body.pinterestCreativeUrl || '').trim();
    if (!/^[A-Z0-9]{10}$/.test(asin)) return res.status(400).json({ success: false, message: 'Enter a valid 10-character ASIN.' });
    if (!title || title.length > 200) return res.status(400).json({ success: false, message: 'Add original promotional title text. Do not copy Amazon catalogue content.' });
    if (!imageUrl) return res.status(400).json({ success: false, message: 'Add an original image you own or are licensed to use.' });
    let image;
    try { image = new URL(imageUrl); } catch { return res.status(400).json({ success: false, message: 'Image URL is invalid.' }); }
    if (image.protocol !== 'https:') return res.status(400).json({ success: false, message: 'Image URLs must use HTTPS.' });
    const data = await creatorsRequest('getItems', { itemIds: [asin], itemIdType: 'ASIN', resources: [] });
    const item = data.itemsResult?.items?.[0];
    if (!item) return res.status(404).json({ success: false, message: 'Amazon did not return this ASIN for your Associates account.' });
    const tag = await amazonTag();
    const generatedDetailUrl = item.detailPageURL || ('https://www.amazon.com/dp/' + asin + '?tag=' + encodeURIComponent(tag));
    const preparedDetailUrl = prepareAffiliateUrl(generatedDetailUrl, tag);
    if (!preparedDetailUrl.valid) return res.status(400).json({ success: false, code: 'AMAZON_COMMISSION_LINK_REQUIRED', message: preparedDetailUrl.reason });
    const amazonUrl = preparedDetailUrl.url;
    const product = await AffiliateProduct.findOneAndUpdate({ asin }, { $set: {
      title, description, imageUrl, pinterestCreativeUrl, amazonUrl, associateTag: tag, status: 'ready', createdBy: req.user._id,
    } }, { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true });
    return res.status(201).json({ success: true, product, message: 'ASIN verified and your original affiliate recommendation saved.' });
  } catch (error) {
    console.error('[Affiliate] Amazon import failed:', error.message);
    return res.status(502).json({ success: false, message: error.message || 'Unable to verify this Amazon ASIN.' });
  }
});

router.post('/amazon/products/bulk', protect, adminOnly, async (req, res) => {
  try {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    if (!rows.length || rows.length > 200) return res.status(400).json({ success: false, message: 'Upload between 1 and 200 spreadsheet rows at a time.' });
    const results = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] || {};
      try {
        const asin = extractAmazonAsin(row.asin || row.affiliateUrl || row.amazonUrl || row.affiliate_url || row.sitestripe_link);
        const title = String(row.title || row.name || '').trim();
        const description = String(row.description || '').trim();
        const imageUrl = String(row.imageUrl || row.imageLink || '').trim();
        const rawAffiliateUrl = String(row.affiliateUrl || row.amazonUrl || row.affiliate_url || row.sitestripe_link || row.sitestripeLink || '').trim();
        const associateTag = await amazonTag();
        const preparedAffiliate = prepareAffiliateUrl(rawAffiliateUrl, associateTag);
        if (!preparedAffiliate.valid) throw new Error(preparedAffiliate.reason);
        const affiliateUrl = preparedAffiliate.url;
        const rowCode = String(row.rowCode || row.code || (asin ? 'AMZ-' + asin : '')).trim().slice(0, 64);
        const fulfillmentStatus = ['amazon', 'seller', 'unknown'].includes(row.fulfillmentStatus) ? row.fulfillmentStatus : 'unknown';
        const currency = String(row.currency || 'USD').trim().toUpperCase();
        const priceValue = row.price === '' || row.price == null ? null : Number(row.price);
        const discountValue = row.discountPrice === '' || row.discountPrice == null ? null : Number(row.discountPrice);
        if (!asin) throw new Error('A valid 10-character ASIN or Amazon product URL is required.');
        if (!title || title.length > 200) throw new Error('Product name is required and must be 200 characters or fewer.');
        if (!validAmazonUrl(affiliateUrl)) throw new Error('A valid product-specific HTTPS Amazon Associates link is required.');
        if (imageUrl) {
          let parsedImage;
          try { parsedImage = new URL(imageUrl); } catch { throw new Error('Image link is invalid.'); }
          if (parsedImage.protocol !== 'https:') throw new Error('Image links must use HTTPS.');
        }
        if (priceValue !== null && (!Number.isFinite(priceValue) || priceValue < 0)) throw new Error('Price must be a non-negative number.');
        if (discountValue !== null && (!Number.isFinite(discountValue) || discountValue < 0)) throw new Error('Discount price must be a non-negative number.');
        if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Currency must be a 3-letter ISO code such as USD.');
        if (rowCode) {
          const duplicateCode = await AffiliateProduct.findOne({ rowCode, asin: mongoose.trusted({ $ne: asin }) }).select('_id').lean();
          if (duplicateCode) throw new Error('Row code is already assigned to another Amazon product.');
        }
        const update = {
          title, description, imageUrl, amazonUrl: affiliateUrl, affiliateLinkSource: 'manual',
          associateTag, rowCode, fulfillmentStatus,
          fulfillmentVerifiedAt: fulfillmentStatus === 'amazon' ? new Date() : null,
          sellerName: String(row.sellerName || '').trim().slice(0, 120),
          manualPrice: priceValue, manualDiscountPrice: discountValue, manualPriceCurrency: currency,
          manualPriceUpdatedAt: priceValue !== null || discountValue !== null ? new Date() : null,
          status: imageUrl ? 'ready' : 'draft', createdBy: req.user._id,
        };
        const product = await AffiliateProduct.findOneAndUpdate({ asin }, { $set: update }, {
          upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true,
        });
        results.push({ row: index + 2, asin, rowCode, status: 'saved', productId: String(product._id) });
      } catch (error) {
        results.push({ row: index + 2, status: 'failed', message: error.message || 'Could not import this row.' });
      }
    }
    const saved = results.filter(item => item.status === 'saved').length;
    return res.status(200).json({ success: true, imported: saved, failed: results.length - saved, results, message: saved + ' Amazon products saved; ' + (results.length - saved) + ' rows need attention.' });
  } catch (error) {
    console.error('[Affiliate] Amazon spreadsheet import failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to import the Amazon spreadsheet.' });
  }
});

router.post('/amazon/products', protect, adminOnly, async (req, res) => {
  try {
    const asinInput = String(req.body.asin || '').trim();
    let suppliedAffiliateUrl = String(req.body.affiliateUrl || req.body.amazonUrl || '').trim();
    if (!suppliedAffiliateUrl && validAmazonUrl(asinInput)) suppliedAffiliateUrl = asinInput;
    const asin = extractAmazonAsin(asinInput) || extractAmazonAsin(suppliedAffiliateUrl);
    const title = String(req.body.title || '').trim();
    const description = String(req.body.description || '').trim();
    const imageUrl = String(req.body.imageUrl || '').trim();
    const pinterestCreativeUrl = String(req.body.pinterestCreativeUrl || '').trim();
    const fulfillmentStatus = ['amazon', 'seller', 'unknown'].includes(req.body.fulfillmentStatus) ? req.body.fulfillmentStatus : 'unknown';
    const sellerName = String(req.body.sellerName || '').trim().slice(0, 120);
    const rowCode = String(req.body.rowCode || '').trim().slice(0, 64);
    const manualPrice = req.body.price === '' || req.body.price == null ? null : Number(req.body.price);
    const manualDiscountPrice = req.body.discountPrice === '' || req.body.discountPrice == null ? null : Number(req.body.discountPrice);
    const manualPriceCurrency = String(req.body.currency || 'USD').trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(asin)) return res.status(400).json({ success: false, message: 'Enter a valid 10-character Amazon ASIN.' });
    if (!title || title.length > 200) return res.status(400).json({ success: false, message: 'Enter a product title of up to 200 characters.' });
    const associateTag = await amazonTag();
    if (suppliedAffiliateUrl) {
      const prepared = prepareAffiliateUrl(suppliedAffiliateUrl, associateTag);
      if (!prepared.valid) return res.status(400).json({ success: false, code: 'AMAZON_COMMISSION_LINK_REQUIRED', message: prepared.reason });
      suppliedAffiliateUrl = prepared.url;
    }
    if (!suppliedAffiliateUrl && !associateTag) return res.status(503).json({ success: false, code: 'AMAZON_ASSOCIATE_TAG_MISSING', message: 'Set AMAZON_ASSOCIATE_TAG or provide the product-specific affiliate link generated in Amazon Associates.' });
    if (imageUrl) {
      let image;
      try { image = new URL(imageUrl); } catch { return res.status(400).json({ success: false, message: 'Image URL is invalid.' }); }
      if (image.protocol !== 'https:') return res.status(400).json({ success: false, message: 'Image URLs must use HTTPS.' });
    }
    if (manualPrice !== null && (!Number.isFinite(manualPrice) || manualPrice < 0)) return res.status(400).json({ success: false, message: 'Price must be a non-negative number.' });
    if (manualDiscountPrice !== null && (!Number.isFinite(manualDiscountPrice) || manualDiscountPrice < 0)) return res.status(400).json({ success: false, message: 'Discount price must be a non-negative number.' });
    if (!/^[A-Z]{3}$/.test(manualPriceCurrency)) return res.status(400).json({ success: false, message: 'Currency must be a 3-letter ISO code.' });
    if (rowCode) {
      const duplicateCode = await AffiliateProduct.findOne({ rowCode, asin: mongoose.trusted({ $ne: asin }) }).select('_id').lean();
      if (duplicateCode) return res.status(409).json({ success: false, message: 'Row code is already assigned to another Amazon product.' });
    }
    const generatedUrl = new URL('/dp/' + asin, 'https://www.amazon.com');
    if (associateTag) generatedUrl.searchParams.set('tag', associateTag);
    const amazonUrl = suppliedAffiliateUrl || generatedUrl.toString();
    const product = await AffiliateProduct.findOneAndUpdate({ asin }, { $set: {
      title, description, imageUrl, pinterestCreativeUrl, amazonUrl,
      affiliateLinkSource: suppliedAffiliateUrl ? 'manual' : 'generated',
      associateTag,
      rowCode: rowCode || undefined,
      manualPrice, manualDiscountPrice, manualPriceCurrency,
      manualPriceUpdatedAt: manualPrice !== null || manualDiscountPrice !== null ? new Date() : null,
      fulfillmentStatus,
      fulfillmentVerifiedAt: fulfillmentStatus === 'amazon' ? new Date() : null,
      sellerName,
      status: imageUrl ? 'ready' : 'draft', createdBy: req.user._id,
    } }, { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true });
    return res.status(201).json({ success: true, product, message: 'Affiliate product saved. This is an affiliate recommendation, not Sylva-owned inventory.' });
  } catch (error) {
    // Keep the browser message useful while recording the full server-side cause.
    console.error('[Amazon affiliate product save]', {
      name: error?.name,
      code: error?.code,
      keyPattern: error?.keyPattern,
      keyValue: error?.keyValue,
      message: error?.message,
    });
    if (error?.code === 11000) {
      if (error.keyPattern?.rowCode || error.keyValue?.rowCode) {
        return res.status(409).json({ success: false, code: 'AMAZON_ROW_CODE_EXISTS', message: 'This row code is already assigned to another Amazon product. Choose a different row code.' });
      }
      if (error.keyPattern?.asin || error.keyValue?.asin) {
        return res.status(409).json({ success: false, code: 'AMAZON_ASIN_EXISTS', message: 'This ASIN is already registered. Open the existing product and edit it instead.' });
      }
      return res.status(409).json({ success: false, code: 'AMAZON_DUPLICATE_VALUE', message: 'A unique value on this product is already in use. Check the row code and ASIN.' });
    }
    if (error?.name === 'ValidationError' || error?.name === 'CastError') {
      const details = error.name === 'ValidationError'
        ? Object.values(error.errors || {}).map(item => item.message).filter(Boolean).join(' ')
        : error.message;
      return res.status(400).json({ success: false, code: 'AMAZON_PRODUCT_VALIDATION', message: details || 'Some product fields are invalid. Check the title, description, image URL and price fields.' });
    }
    return res.status(500).json({ success: false, code: 'AMAZON_PRODUCT_SAVE_FAILED', message: 'Sylva could not save this product because of a server or database error. The technical cause has been recorded; check the backend logs and try again.' });
  }
});

router.patch('/amazon/products/:id', protect, adminOnly, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid affiliate product ID.' });
    }
    const product = await AffiliateProduct.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: 'Affiliate product not found.' });

    // ASIN and source are immutable: editing must never silently change the product identity.
    const title = String(req.body.title ?? product.title).trim();
    const description = String(req.body.description ?? product.description).trim();
    const imageUrl = String(req.body.imageUrl ?? product.imageUrl).trim();
    const rawAffiliateUrl = String(req.body.affiliateUrl ?? req.body.amazonUrl ?? product.amazonUrl).trim();
    const associateTag = await amazonTag();
    const preparedAffiliate = prepareAffiliateUrl(rawAffiliateUrl, associateTag);
    if (!preparedAffiliate.valid) return res.status(400).json({ success: false, code: 'AMAZON_COMMISSION_LINK_REQUIRED', message: preparedAffiliate.reason });
    const affiliateUrl = preparedAffiliate.url;
    const fulfillmentStatus = ['amazon', 'seller', 'unknown'].includes(req.body.fulfillmentStatus)
      ? req.body.fulfillmentStatus
      : product.fulfillmentStatus;
    const sellerName = String(req.body.sellerName ?? product.sellerName).trim().slice(0, 120);
    const rowCode = String(req.body.rowCode ?? product.rowCode ?? '').trim().slice(0, 64);
    const manualPrice = req.body.price === undefined ? product.manualPrice : (req.body.price === '' || req.body.price === null ? null : Number(req.body.price));
    const manualDiscountPrice = req.body.discountPrice === undefined ? product.manualDiscountPrice : (req.body.discountPrice === '' || req.body.discountPrice === null ? null : Number(req.body.discountPrice));
    const manualPriceCurrency = String(req.body.currency ?? product.manualPriceCurrency ?? 'USD').trim().toUpperCase();

    if (!title || title.length > 200) return res.status(400).json({ success: false, message: 'Enter a product title of up to 200 characters.' });
    if (description.length > 2000) return res.status(400).json({ success: false, message: 'Description must be 2,000 characters or fewer.' });
    if (!validAmazonUrl(affiliateUrl)) return res.status(400).json({ success: false, message: 'Use a valid HTTPS Amazon Associates product link.' });
    if (manualPrice !== null && (!Number.isFinite(manualPrice) || manualPrice < 0)) return res.status(400).json({ success: false, message: 'Price must be a non-negative number.' });
    if (manualDiscountPrice !== null && (!Number.isFinite(manualDiscountPrice) || manualDiscountPrice < 0)) return res.status(400).json({ success: false, message: 'Discount price must be a non-negative number.' });
    if (!/^[A-Z]{3}$/.test(manualPriceCurrency)) return res.status(400).json({ success: false, message: 'Currency must be a 3-letter ISO code.' });
    if (rowCode) {
      const duplicateCode = await AffiliateProduct.findOne({ rowCode, asin: mongoose.trusted({ $ne: product.asin }) }).select('_id').lean();
      if (duplicateCode) return res.status(409).json({ success: false, message: 'Row code is already assigned to another Amazon product.' });
    }
    if (imageUrl) {
      let image;
      try { image = new URL(imageUrl); } catch { return res.status(400).json({ success: false, message: 'Image URL is invalid.' }); }
      if (image.protocol !== 'https:') return res.status(400).json({ success: false, message: 'Image URLs must use HTTPS.' });
    }

    const affiliateUrlChanged = affiliateUrl !== product.amazonUrl;
    if (Object.prototype.hasOwnProperty.call(req.body, 'featured')) product.featured = req.body.featured === true || req.body.featured === 'true';
    if (Object.prototype.hasOwnProperty.call(req.body, 'dailyOffer')) product.dailyOffer = req.body.dailyOffer === true || req.body.dailyOffer === 'true';
    product.title = title;
    product.description = description;
    product.imageUrl = imageUrl;
    product.amazonUrl = affiliateUrl;
    if (affiliateUrlChanged) product.affiliateLinkSource = 'manual';
    product.associateTag = associateTag;
    product.fulfillmentStatus = fulfillmentStatus;
    product.fulfillmentVerifiedAt = fulfillmentStatus === 'amazon' ? (product.fulfillmentVerifiedAt || new Date()) : null;
    product.sellerName = sellerName;
    product.rowCode = rowCode || undefined;
    product.manualPrice = manualPrice;
    product.manualDiscountPrice = manualDiscountPrice;
    product.manualPriceCurrency = manualPriceCurrency;
    product.manualPriceUpdatedAt = manualPrice !== null || manualDiscountPrice !== null ? new Date() : null;
    if (product.pinterest?.status !== 'published') product.status = imageUrl ? 'ready' : 'draft';
    await product.save();

    return res.json({
      success: true,
      product,
      message: 'Amazon affiliate product updated and saved.',
      pinterestLinkNeedsRefresh: product.pinterest?.status === 'published' && product.pinterest?.destinationUrl !== affiliateUrl,
    });
  } catch (error) {
    console.error('[Affiliate] Product update failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to update the affiliate product.' });
  }
});

router.delete('/amazon/products/:id', protect, adminOnly, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid affiliate product ID.' });
    const product = await AffiliateProduct.findByIdAndDelete(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: 'Amazon affiliate product not found.' });
    return res.json({ success: true, message: 'Amazon affiliate product deleted from Sylva. Any Pinterest Pin already published remains on Pinterest until removed there separately.' });
  } catch (error) {
    console.error('[Affiliate] Amazon product delete failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to delete this Amazon affiliate product.' });
  }
});

router.get('/amazon/products', protect, adminOnly, async (req, res) => {
  try {
    const requestedLimit = Number(req.query.limit || 200);
    const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(250, requestedLimit)) : 200;
    const products = await AffiliateProduct.find({ status: mongoose.trusted({ $ne: 'archived' }) }).sort({ updatedAt: -1 }).limit(limit).lean();
    return res.json({ success: true, products });
  } catch (error) {
    console.error('[Affiliate] Admin products query failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to load affiliate products.' });
  }
});


router.post('/pinterest/creative-upload', protect, adminOnly, connectLimiter, pinterestCreativeUpload.single('creative'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Generate a Pinterest design before uploading it.' });
    if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
      return res.status(503).json({ success: false, code: 'CREATIVE_STORAGE_NOT_CONFIGURED', message: 'Image storage is not configured. Add the existing Cloudinary credentials to the backend environment.' });
    }
    const uploaded = await uploadPinterestCreative(req.file.buffer);
    if (!uploaded?.secure_url || !uploaded.secure_url.startsWith('https://')) {
      return res.status(502).json({ success: false, message: 'The generated design could not be stored securely.' });
    }
    return res.status(201).json({ success: true, creativeUrl: uploaded.secure_url, width: uploaded.width, height: uploaded.height });
  } catch (error) {
    console.error('[Affiliate] Pinterest creative upload failed:', error.message);
    return res.status(502).json({ success: false, message: 'Unable to upload the Pinterest design. Please try again.' });
  }
});

router.patch('/amazon/products/:id/pinterest-creative', protect, adminOnly, async (req, res) => {
  try {
    const submitted = Array.isArray(req.body.pinterestCreativeUrls)
      ? req.body.pinterestCreativeUrls.map(value => String(value || '').trim()).filter(Boolean)
      : [String(req.body.pinterestCreativeUrl || '').trim()].filter(Boolean);
    if (!submitted.length || submitted.length > 3) return res.status(400).json({ success: false, message: 'Save between one and three Pinterest creative URLs.' });
    for (const creativeUrl of submitted) {
      let parsed;
      try { parsed = new URL(creativeUrl); } catch { return res.status(400).json({ success: false, message: 'Each Pinterest creative must be a valid HTTPS URL.' }); }
      if (parsed.protocol !== 'https:') return res.status(400).json({ success: false, message: 'Pinterest creative URLs must use HTTPS.' });
    }
    const product = await AffiliateProduct.findByIdAndUpdate(req.params.id, {
      $set: { pinterestCreativeUrl: submitted[0], pinterestCreatives: submitted },
    }, { returnDocument: 'after', runValidators: true });
    if (!product) return res.status(404).json({ success: false, message: 'Affiliate product not found.' });
    return res.json({ success: true, product, message: submitted.length + ' Pinterest design(s) saved for admin review.' });
  } catch { return res.status(500).json({ success: false, message: 'Unable to save Pinterest creatives.' }); }
});

function buildPinterestDescription(product) {
  const title = String(product.title || 'Featured technology product').replace(/\s+/g, ' ').trim();
  let supplied = String(product.description || '').replace(/\s+/g, ' ').trim();
  const genericDescriptions = new Set([
    'sylva technologies',
    'sylva technologies | empowering your digital life',
    'empowering your digital life',
  ]);
  if (genericDescriptions.has(supplied.toLowerCase()) || supplied.toLowerCase() === title.toLowerCase()) supplied = '';

  const productCopy = supplied
    ? title + '. ' + supplied
    : 'Discover ' + title + '. Visit the Sylva Technologies shop to explore this product and other available products.';
  const suffix = '\n\n#CommissionsEarned';
  return productCopy.slice(0, 800 - suffix.length).trim() + suffix;
}

router.post('/amazon/products/:id/pinterest', protect, adminOnly, connectLimiter, async (req, res) => {
  try {
    const product = await AffiliateProduct.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: 'Affiliate product not found.' });
    const boardId = String(req.body.boardId || '').trim();
    if (!boardId) return res.status(400).json({ success: false, message: 'Select a Pinterest board.' });
    const imageSource = req.body.imageSource === 'original' ? 'original' : 'creative';
    const requestedCreativeUrl = String(req.body.creativeUrl || '').trim();
    const savedCreatives = Array.isArray(product.pinterestCreatives) && product.pinterestCreatives.length
      ? product.pinterestCreatives.map(value => String(value || '').trim())
      : [String(product.pinterestCreativeUrl || '').trim()].filter(Boolean);
    const pinImageUrl = imageSource === 'original' ? String(product.imageUrl || '').trim()
      : (requestedCreativeUrl && savedCreatives.includes(requestedCreativeUrl) ? requestedCreativeUrl : savedCreatives[0] || '');
    if (!pinImageUrl) return res.status(400).json({ success: false, message: imageSource === 'original' ? 'This product has no original promotional image. Add an image you own or are licensed to use, or select a generated Sylva design.' : 'Generate and approve a Sylva Pinterest design first, or choose the original promotional image.' });
    let parsedPinImage;
    try { parsedPinImage = new URL(pinImageUrl); } catch { return res.status(400).json({ success: false, message: 'The selected Pinterest image URL is invalid.' }); }
    if (parsedPinImage.protocol !== 'https:') return res.status(400).json({ success: false, message: 'Pinterest image URLs must use HTTPS.' });
    const amazonDestinationUrl = String(product.amazonUrl || '').trim();
    const destinationCheck = parseAffiliateUrl(amazonDestinationUrl);
    if (!destinationCheck?.ready) return res.status(400).json({ success: false, code: 'AMAZON_COMMISSION_LINK_REQUIRED', message: 'This product needs a valid Amazon SiteStripe Associates link. Edit the product and save its product-specific Amazon link before publishing.' });
    if (product.source !== 'amazon-us' || !/^[A-Z0-9]{10}$/.test(String(product.asin || ''))) return res.status(400).json({ success: false, code: 'AMAZON_PRODUCT_REQUIRED', message: 'Only registered Amazon Affiliate Centre products can be published from this workflow.' });
    const connection = await PinterestConnection.findOne({ provider: 'pinterest' }).select('+accessTokenEncrypted +refreshTokenEncrypted');
    if (!connection || connection.status !== 'connected' || !connection.accessTokenEncrypted) return res.status(409).json({ success: false, message: 'Connect Pinterest before publishing.' });
    // Always use the exact saved product-specific Amazon SiteStripe Associates URL as the Pin destination.
    const description = buildPinterestDescription(product);
    const altText = (String(product.title || 'Amazon product') + ' product image').slice(0, 500);
    const existingPinId = String(product.pinterest?.pinId || '').trim();
    const pinterestToken = await getPinterestAccessToken(connection);

    // Pinterest's Update Pin endpoint is a restricted beta for some developer apps.
    // Check the saved Pin first. Reuse it only when its actual destination is already
    // this exact Amazon URL; otherwise create a fresh Pin with the Amazon URL. This
    // avoids leaving a Sylva destination in place when PATCH is unavailable.
    if (existingPinId) {
      try {
        const existingResponse = await fetch(pinterestApiBaseUrl() + '/v5/pins/' + encodeURIComponent(existingPinId), {
          headers: { Authorization: 'Bearer ' + pinterestToken },
          signal: AbortSignal.timeout(15000),
        });
        const existingData = await existingResponse.json().catch(() => ({}));
        if (existingResponse.ok && existingData.link === amazonDestinationUrl) {
          product.pinterest = {
            boardId: existingData.board_id || product.pinterest.boardId || boardId,
            destinationUrl: existingData.link,
            pinId: existingPinId,
            pinUrl: 'https://www.pinterest.com/pin/' + existingPinId + '/',
            publishedAt: product.pinterest.publishedAt || new Date(),
            status: 'published',
            lastError: '',
          };
          product.status = 'published';
          await product.save();
          return res.json({
            success: true,
            product,
            pin: existingData,
            message: 'This product already has a Pinterest Pin whose Website destination is its saved Amazon SiteStripe link.',
          });
        }
      } catch (lookupError) {
        console.warn('[Affiliate] Existing Pinterest Pin could not be checked; creating a new Amazon-linked Pin:', lookupError.message);
      }
    }

    const pinPayload = {
      board_id: boardId,
      title: String(product.title || '').slice(0, 100),
      description,
      alt_text: altText,
      link: amazonDestinationUrl,
      media_source: { source_type: 'image_url', url: pinImageUrl, is_standard: true },
    };
    const response = await fetch(pinterestApiBaseUrl() + '/v5/pins', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + pinterestToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(pinPayload),
      signal: AbortSignal.timeout(25000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const apiError = data.error || data;
      const apiErrorCode = String(apiError.code || apiError.error_code || data.code || '').slice(0, 100);
      const apiErrorMessage = String(apiError.message || apiError.error_description || data.message || data.error_description || '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim()
        .slice(0, 500);
      const apiErrorDetail = [
        'Pinterest API HTTP ' + response.status,
        apiErrorCode ? '(' + apiErrorCode + ')' : '',
        apiErrorMessage ? ': ' + apiErrorMessage : '',
      ].join(' ').trim();
      product.pinterest.status = 'failed';
      product.pinterest.lastError = apiErrorDetail;
      await product.save();
      console.error('[Affiliate] Pinterest Pin creation rejected:', JSON.stringify({
        status: response.status,
        code: apiErrorCode || null,
        message: apiErrorMessage || null,
      }));
      return res.status(502).json({
        success: false,
        code: 'PINTEREST_PIN_CREATE_FAILED',
        pinterestHttpStatus: response.status,
        pinterestErrorCode: apiErrorCode || null,
        message: 'Pinterest rejected this Pin request. The existing Pin was left unchanged. ' + apiErrorDetail,
      });
    }
    const savedPinId = data.id || '';
    let confirmedPin = data;
    if (!confirmedPin.link && savedPinId) {
      const verifyResponse = await fetch(pinterestApiBaseUrl() + '/v5/pins/' + encodeURIComponent(savedPinId), {
        headers: { Authorization: 'Bearer ' + pinterestToken },
        signal: AbortSignal.timeout(20000),
      });
      confirmedPin = await verifyResponse.json().catch(() => ({}));
      if (!verifyResponse.ok) {
        product.pinterest.status = 'failed';
        product.pinterest.lastError = 'Pinterest accepted the request but the saved destination could not be verified.';
        await product.save();
        return res.status(502).json({ success: false, code: 'PINTEREST_DESTINATION_UNVERIFIED', message: 'Pinterest accepted the Pin request, but Sylva could not verify its saved destination. Check the Pin before sharing it.' });
      }
    }
    if (!confirmedPin.link || confirmedPin.link !== amazonDestinationUrl) {
      product.pinterest.status = 'failed';
      product.pinterest.lastError = 'Pinterest did not confirm the saved Amazon SiteStripe destination URL.';
      await product.save();
      return res.status(502).json({ success: false, code: 'PINTEREST_DESTINATION_NOT_EXACT', message: 'Pinterest did not confirm the exact saved Amazon SiteStripe URL. The Pin was not marked as published; check the destination in Pinterest.' });
    }
    product.pinterest = { boardId, destinationUrl: confirmedPin.link, pinId: savedPinId, pinUrl: savedPinId ? 'https://www.pinterest.com/pin/' + savedPinId + '/' : '', publishedAt: new Date(), status: 'published', lastError: '' };
    product.status = 'published';
    await product.save();
    return res.json({ success: true, product, pin: data, message: existingPinId ? 'Published a new Pinterest Pin with this product’s Amazon SiteStripe destination. The older Pin remains on Pinterest and should be deleted there if it still points elsewhere.' : 'Published a product-specific Pinterest Pin with its Amazon SiteStripe destination.' });
  } catch (error) {
    return res.status(502).json({ success: false, message: error.message || 'Unable to publish Pinterest Pin.' });
  }
});

router.post('/pinterest/disconnect', protect, adminOnly, async (req, res) => {
  try {
    await PinterestConnection.findOneAndUpdate({ provider: 'pinterest' }, { $set: { status: 'disconnected', accessTokenEncrypted: '', refreshTokenEncrypted: '', accessTokenExpiresAt: null, refreshTokenExpiresAt: null } }, { upsert: true, setDefaultsOnInsert: true });
    return res.json({ success: true, message: 'Pinterest disconnected.' });
  } catch { return res.status(500).json({ success: false, message: 'Unable to disconnect Pinterest.' }); }
});

module.exports = router;
