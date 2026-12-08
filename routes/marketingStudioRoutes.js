const express = require('express');
const rateLimit = require('express-rate-limit');
const mongoose = require('mongoose');
const multer = require('multer');
const cloudinary = require('../config/cloudinary');
const { protect, adminOnly } = require('../middleware/authMiddleware');
const MarketingCampaign = require('../models/MarketingCampaign');
const Product = require('../models/Product');
const MetaPageConnection = require('../models/MetaPageConnection');
const TikTokConnection = require('../models/TikTokConnection');
const { generateMarketingVideoScript } = require('../services/marketingVideoAI');
const { schedulePagePost, publishPagePostNow, publishInstagramMedia, refreshInstagramAccount, getPagePostStatus, deleteScheduledPagePost } = require('../services/metaFacebookService');

const router = express.Router();
const campaignLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, message: 'Too many marketing studio requests. Please try again later.' },
});

const PLATFORMS = ['facebook', 'instagram', 'tiktok', 'whatsapp'];
const marketingUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, callback) => {
    const allowed = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'video/quicktime']);
    if (!allowed.has(file.mimetype)) return callback(new Error('Upload a JPG, PNG, WEBP, GIF, MP4, WEBM or MOV file.'));
    callback(null, true);
  },
});
const uploadMarketingAsset = (buffer, resourceType) => new Promise((resolve, reject) => {
  const stream = cloudinary.uploader.upload_stream({
    folder: 'sylva/marketing-studio', resource_type: resourceType, type: 'upload',
    use_filename: false, unique_filename: true,
  }, (error, result) => error ? reject(error) : resolve(result));
  stream.end(buffer);
});
const videoScriptLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: 'draft-8', legacyHeaders: false, message: { success: false, message: 'Too many video script requests. Please try again later.' } });
const safeText = (value, max = 5000) => String(value || '').trim().slice(0, max);
const activity = (action, note, actor) => ({ action, note: safeText(note, 500), actor, at: new Date() });

let scheduledPublishSyncRunning = false;

async function syncDueFacebookPosts() {
  if (scheduledPublishSyncRunning) return;
  scheduledPublishSyncRunning = true;
  try {
    const now = new Date();
    const due = await MarketingCampaign.find({
      status: mongoose.trusted({ $in: ['scheduled', 'publishing', 'partially_published'] }),
      scheduledAt: mongoose.trusted({ $lte: now }),
    }).sort({ scheduledAt: 1 }).limit(50);
    if (!due.length) return;

    const connection = await MetaPageConnection.findOne({ key: 'sylva-facebook-page' })
      .select('+pageTokenCiphertext +pageTokenIv +pageTokenAuthTag');

    for (const campaign of due) {
      let changed = false;
      // Migrate legacy campaign records without exposing a Partially published state.
      if (campaign.status === 'partially_published') {
        campaign.status = 'publishing';
        changed = true;
      }
      // Once the approved schedule time has passed, stop presenting the
      // campaign as merely scheduled. Keep it in Publishing until each
      // selected platform confirms delivery; never infer publication from time.
      if (campaign.status === 'scheduled') {
        campaign.status = 'publishing';
        campaign.activity.push(activity('publishing_started', 'Scheduled time reached. Waiting for the selected platforms to confirm that the posts are live.', null));
        changed = true;
      }
      if (!connection) {
        for (const result of campaign.publishingResults) {
          if (['facebook', 'instagram'].includes(result.platform) && ['pending', 'publishing'].includes(result.status)) {
            result.status = 'failed';
            result.message = 'The Meta connection was unavailable when this post was due. Reconnect Meta and create a new approved schedule.';
            changed = true;
          }
        }
        if (changed) {
          campaign.status = 'failed';
          campaign.lastError = 'Meta connection unavailable at publishing time.';
          campaign.activity.push(activity('publishing_failed', campaign.lastError, null));
          await campaign.save();
        }
        continue;
      }
      const facebookResult = campaign.publishingResults.find((item) =>
        item.platform === 'facebook' && ['pending', 'publishing'].includes(item.status)
      );
      if (facebookResult) {
        if (!facebookResult.externalId) {
          facebookResult.status = 'failed';
          facebookResult.message = 'Meta did not save a Facebook post ID, so Sylva cannot verify publication. Check Meta Business Suite before creating a new post.';
          changed = true;
        } else {
          try {
            const remote = await getPagePostStatus(connection, facebookResult.externalId);
            if (remote?.is_published === true || String(remote?.is_published).toLowerCase() === 'true') {
              facebookResult.status = 'published';
              facebookResult.externalUrl = safeText(remote.permalink_url, 2000);
              facebookResult.publishedAt = new Date();
              facebookResult.message = 'Published on the official Sylva Technologies Facebook Page.';
              campaign.activity.push(activity('facebook_published', 'Facebook confirmed that the scheduled Page post is live.', null));
              changed = true;
            } else if (now.getTime() - new Date(campaign.scheduledAt).getTime() > 30 * 60 * 1000) {
              facebookResult.status = 'failed';
              facebookResult.message = 'Meta has not confirmed this scheduled post as published more than 30 minutes after its due time. Check Meta Business Suite before retrying.';
              campaign.lastError = facebookResult.message;
              changed = true;
            }
          } catch (error) {
            const metaDetails = [
              'code=' + (error.code || 'META_STATUS_CHECK_FAILED'),
              'metaCode=' + (error.metaCode ?? 'unknown'),
              'metaSubcode=' + (error.metaSubcode ?? 'unknown'),
              'httpStatus=' + (error.httpStatus ?? 'unknown'),
              'message=' + safeText(error.message || 'No Meta error message returned.', 240).replace(/\s+/g, ' '),
            ].join(' ');
            // Do not log access tokens, request URLs, or raw Axios configuration.
            console.warn('Facebook scheduled post status check failed:', metaDetails);
            if (now.getTime() - new Date(campaign.scheduledAt).getTime() > 30 * 60 * 1000) {
              facebookResult.status = 'failed';
              facebookResult.message = 'Sylva could not verify the Facebook post with Meta after its scheduled time. Check Meta Business Suite before retrying.';
              campaign.lastError = facebookResult.message;
              changed = true;
            }
          }
        }
      }

      const instagramResult = campaign.publishingResults.find((item) =>
        item.platform === 'instagram' && ['pending', 'publishing'].includes(item.status)
      );
      const instagramDueAt = campaign.instagramScheduledAt || campaign.scheduledAt;
      if (instagramResult && campaign.platforms.includes('instagram') && instagramDueAt && new Date(instagramDueAt) <= now) {
        const startedAt = instagramResult.startedAt || instagramDueAt;
        if (instagramResult.status === 'publishing' && now.getTime() - new Date(startedAt).getTime() > 15 * 60 * 1000) {
          // A previous process may have stopped after claiming this post. Do not
          // blindly retry: Meta may have accepted it before the process stopped.
          instagramResult.status = 'failed';
          instagramResult.message = 'Instagram publishing was interrupted and could not be safely verified. Check the Instagram account before creating another post to avoid duplicates.';
          campaign.lastError = instagramResult.message;
          campaign.activity.push(activity('instagram_publish_interrupted', instagramResult.message, null));
          changed = true;
        } else if (instagramResult.status === 'pending') {
          // Persist the claim before calling Meta. A stale claim is resolved
          // explicitly above rather than remaining in Publishing forever.
          instagramResult.status = 'publishing';
          instagramResult.startedAt = new Date();
          instagramResult.message = 'Publishing to Instagram at its approved scheduled time.';
          await campaign.save();
          try {
            const published = await publishInstagramMedia(connection, campaign);
            instagramResult.status = 'published';
            instagramResult.externalId = published.externalId;
            instagramResult.externalUrl = published.externalUrl || '';
            instagramResult.publishedAt = new Date();
            instagramResult.message = 'Published to the linked Instagram Professional account at its scheduled time.';
            campaign.activity.push(activity('instagram_published', 'Instagram confirmed the scheduled post or Reel is live.', null));
            changed = true;
          } catch (error) {
            instagramResult.status = 'failed';
            instagramResult.message = safeText(error.message || 'Instagram publishing failed at the scheduled time.', 500);
            campaign.lastError = instagramResult.message;
            campaign.activity.push(activity('instagram_publish_failed', instagramResult.message, null));
            changed = true;
            console.error('Scheduled Instagram publishing failed:', error.code || error.metaCode || 'INSTAGRAM_SCHEDULED_PUBLISH_FAILED');
          }
        }
      }

      for (const platform of campaign.platforms.filter((item) => ['tiktok', 'whatsapp'].includes(item))) {
        const queuedResult = campaign.publishingResults.find((item) => item.platform === platform);
        if (queuedResult?.status === 'pending') {
          queuedResult.status = 'ready_to_publish';
          queuedResult.message = platform === 'tiktok'
            ? 'Scheduled time reached. TikTok is ready for administrator publishing in TikTok Studio until Sylva direct posting is approved and enabled.'
            : 'Scheduled time reached. Complete this WhatsApp promotion manually; automated promotional sending is not enabled.';
          changed = true;
        }
      }

      const selectedResults = campaign.platforms.map((platform) =>
        campaign.publishingResults.find((item) => item.platform === platform)
      ).filter(Boolean);
      const allPublished = campaign.platforms.length > 0 && selectedResults.length === campaign.platforms.length &&
        selectedResults.every((item) => item.status === 'published');
      const hasUnresolved = selectedResults.some((item) => ['pending', 'publishing'].includes(item.status));
      const hasManualQueue = selectedResults.some((item) => item.status === 'ready_to_publish');
      const hasFailure = selectedResults.some((item) => item.status === 'failed');
      if (allPublished) {
        campaign.status = 'published';
        campaign.publishedAt = campaign.publishedAt || new Date();
        changed = true;
      } else if (hasUnresolved) {
        campaign.status = 'publishing';
        changed = true;
      } else if (hasFailure) {
        campaign.status = 'failed';
        campaign.lastError = selectedResults.filter((item) => item.status === 'failed')
          .map((item) => item.message).join('; ').slice(0, 500);
        changed = true;
      } else if (hasManualQueue) {
        campaign.status = 'ready_to_publish';
        changed = true;
      }
      if (changed) await campaign.save();
    }
  } catch (error) {
    console.warn('Scheduled social publishing worker failed:', error.code || error.message || 'SCHEDULED_SOCIAL_SYNC_FAILED');
  } finally {
    scheduledPublishSyncRunning = false;
  }
}

// Poll independently of admin page visits. Meta schedules Facebook natively;
// this worker publishes Instagram at the same Africa/Nairobi campaign time.
const scheduledPublishTimer = setInterval(() => {
  syncDueFacebookPosts().catch((error) => console.warn('Marketing schedule worker error:', error.message));
}, 15000);
if (typeof scheduledPublishTimer.unref === 'function') scheduledPublishTimer.unref();

router.use(protect, adminOnly, campaignLimiter);
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, private');
  res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  next();
});

router.get('/overview', async (req, res) => {
  try {
    const [counts, upcoming, recent] = await Promise.all([
      MarketingCampaign.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      MarketingCampaign.find({ status: 'scheduled', scheduledAt: mongoose.trusted({ $gte: new Date() }) }).sort({ scheduledAt: 1 }).limit(5).lean(),
      MarketingCampaign.find({}).sort({ updatedAt: -1 }).limit(8).lean(),
    ]);
    const totals = Object.fromEntries(counts.map((item) => [item._id, item.count]));
    res.json({ success: true, data: { totals, upcoming, recent, timezone: 'Africa/Nairobi', publishingEnabled: false } });
  } catch (error) {
    console.error('Marketing Studio overview failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to load Marketing Studio overview.' });
  }
});

router.get('/channels', async (req, res) => {
  try {
    const [facebook, tiktok] = await Promise.all([
      MetaPageConnection.findOne({ key: 'sylva-facebook-page' }).select('pageId pageName updatedAt instagramBusinessAccountId instagramUsername grantedPermissions').lean(),
      TikTokConnection.findOne({ key: 'sylva-tiktok-account' }).select('displayName grantedScopes accessTokenExpiresAt refreshTokenExpiresAt').lean(),
    ]);
    const configured = (keys) => keys.every((key) => String(process.env[key] || '').trim().length > 0);
    const channels = {
      facebook: { status: facebook ? 'connected' : 'not_connected', accountName: facebook?.pageName || 'Sylva Technologies', detail: facebook ? 'Official Page connection is saved.' : 'Connect the existing Meta Page integration.' },
      instagram: { status: facebook?.instagramBusinessAccountId && facebook.grantedPermissions?.includes('instagram_basic') && facebook.grantedPermissions?.includes('instagram_content_publish') ? 'publishing_ready' : (facebook?.instagramBusinessAccountId ? 'account_linked' : (facebook ? 'permission_required' : 'not_connected')), accountName: facebook?.instagramUsername ? '@' + facebook.instagramUsername : '', detail: facebook?.instagramBusinessAccountId ? 'Instagram Professional account detected on the connected Sylva Page. Publishing and messaging still require approved Meta permissions.' : 'Connect or refresh the official Meta Page and grant optional Instagram permissions for account discovery.' },
      whatsapp: {
        status: configured(['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_VERIFY_TOKEN']) ? 'api_connected' : (String(process.env.WHATSAPP_NUMBER || '').trim() ? 'optional_contact' : 'optional'),
        accountName: String(process.env.WHATSAPP_NUMBER || '').trim() ? 'Existing Sylva order contact' : 'Optional channel',
        detail: configured(['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_VERIFY_TOKEN'])
          ? 'WhatsApp Cloud API is configured for the shared customer inbox.'
          : 'Optional: keep using the existing WhatsApp order contact. No second account or Marketing Studio connection is required.',
      },
      tiktok: { status: tiktok ? (tiktok.grantedScopes?.includes('video.publish') && tiktok.accessTokenExpiresAt > new Date() ? 'account_connected' : 'permission_or_token_check') : (configured(['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET', 'TIKTOK_REDIRECT_URI', 'TIKTOK_TOKEN_ENCRYPTION_KEY']) ? 'ready_to_connect' : 'not_configured'), accountName: tiktok?.displayName || '', detail: tiktok ? 'TikTok account connected. Direct publishing remains disabled until the creator-consent workflow and app audit are completed.' : 'Connect Sylva TikTok using the registered Login Kit app. Direct publishing still requires Content Posting API approval and audit.' },
    };
    res.json({ success: true, channels, capabilities: { inboundMessaging: configured(['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_VERIFY_TOKEN']), automatedReplies: false, publishing: { facebook: Boolean(facebook), instagram: Boolean(facebook?.instagramBusinessAccountId && facebook.grantedPermissions?.includes('instagram_content_publish')), whatsapp: false, tiktok: false } } });
  } catch (error) {
    console.error('Marketing Studio channel status failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to load channel connection status.' });
  }
});

router.get('/products', async (req, res) => {
  try {
    const search = safeText(req.query.search, 80);
    const filter = { isActive: true, approvalStatus: 'approved', stock: mongoose.trusted({ $gt: 0 }) };
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [{ name: new RegExp(escaped, 'i') }, { sku: new RegExp(escaped, 'i') }, { brand: new RegExp(escaped, 'i') }];
    }
    const products = await Product.find(filter)
      .select('_id name sku brand price oldPrice stock images slug')
      .sort({ updatedAt: -1 }).limit(50).lean();
    res.json({ success: true, products });
  } catch (error) {
    console.error('Marketing Studio products failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to load eligible products.' });
  }
});

router.get('/campaigns', async (req, res) => {
  try {
    await syncDueFacebookPosts();
    const filter = {};
    const status = safeText(req.query.status, 40);
    if (status) filter.status = status;
    const campaigns = await MarketingCampaign.find(filter)
      .populate('product.productId', 'name sku price stock images slug isActive approvalStatus')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email')
      .sort({ updatedAt: -1 }).limit(100).lean();
    res.json({ success: true, campaigns });
  } catch (error) {
    console.error('Marketing Studio campaigns failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to load campaigns.' });
  }
});

router.post('/campaigns', async (req, res) => {
  try {
    const name = safeText(req.body?.name, 120);
    const platforms = Array.isArray(req.body?.platforms) ? [...new Set(req.body.platforms.map((p) => String(p).toLowerCase()))] : [];
    if (!name) return res.status(400).json({ success: false, message: 'Campaign name is required.' });
    if (!platforms.length || platforms.some((p) => !PLATFORMS.includes(p))) {
      return res.status(400).json({ success: false, message: 'Choose at least one supported platform.' });
    }

    const campaignType = req.body?.campaignType === 'page' ? 'page' : 'product';
    let productSnapshot = {};
    let destination = { label: '', url: '' };
    const productId = req.body?.productId;
    if (campaignType === 'product' && !productId) return res.status(400).json({ success: false, message: 'Select a catalogue product for this campaign.' });
    if (campaignType === 'page') {
      const rawUrl = safeText(req.body?.destination?.url, 500);
      let parsed;
      try { parsed = new URL(rawUrl || 'https://www.sylvatechnologies.co.ke/'); } catch { return res.status(400).json({ success: false, message: 'Enter a valid Sylva website destination URL.' }); }
      if (parsed.protocol !== 'https:' || !['sylvatechnologies.co.ke', 'www.sylvatechnologies.co.ke'].includes(parsed.hostname)) {
        return res.status(400).json({ success: false, message: 'Page promotion links must point to the official Sylva Technologies website.' });
      }
      destination = { label: safeText(req.body?.destination?.label || 'Sylva website page', 100), url: parsed.toString() };
    }
    if (campaignType === 'product' && productId) {
      if (!mongoose.isValidObjectId(productId)) return res.status(400).json({ success: false, message: 'Invalid product selected.' });
      const product = await Product.findOne({ _id: productId, isActive: true, approvalStatus: 'approved', stock: mongoose.trusted({ $gt: 0 }) })
        .select('name sku price stock images slug').lean();
      if (!product) return res.status(422).json({ success: false, message: 'Select an active, approved product that is in stock.' });
      productSnapshot = {
        productId: product._id, name: product.name, sku: product.sku,
        price: product.price, stockAtDraft: product.stock,
        image: Array.isArray(product.images) ? product.images[0] || '' : '',
        productUrl: product.slug ? 'https://www.sylvatechnologies.co.ke/product/' + encodeURIComponent(product.slug) : 'https://www.sylvatechnologies.co.ke/shop',
      };
    }

    const content = {
      headline: safeText(req.body?.content?.headline, 180),
      body: safeText(req.body?.content?.body, 5000),
    };
    for (const platform of PLATFORMS) {
      const value = req.body?.content?.[platform] || {};
      content[platform] = {
        caption: safeText(value.caption, 5000),
        hashtags: Array.isArray(value.hashtags) ? value.hashtags.slice(0, 20).map((tag) => safeText(tag, 60)).filter(Boolean) : [],
        callToAction: safeText(value.callToAction, 180),
      };
    }

    const campaign = await MarketingCampaign.create({
      name,
      campaignType,
      destination,
      objective: ['product_awareness', 'sales', 'promotion', 'engagement', 'seller_acquisition', 'traffic'].includes(req.body?.objective) ? req.body.objective : (campaignType === 'page' ? 'seller_acquisition' : 'sales'),
      product: productSnapshot,
      platforms,
      content,
      status: 'draft',
      timezone: 'Africa/Nairobi',
      createdBy: req.user._id,
      activity: [activity('created', 'Campaign draft created.', req.user._id)],
    });
    res.status(201).json({ success: true, campaign });
  } catch (error) {
    console.error('Marketing Studio create failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to create campaign draft.' });
  }
});

router.patch('/campaigns/:id', async (req, res) => {
  try {
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    const editableStatuses = ['draft', 'rejected', 'pending_approval', 'approved'];
    if (!editableStatuses.includes(campaign.status)) {
      return res.status(409).json({ success: false, message: 'This campaign can no longer be edited because it is scheduled, publishing or published.' });
    }
    const wasApproved = campaign.status === 'approved';

    if (req.body?.name !== undefined) campaign.name = safeText(req.body.name, 120);
    if (req.body?.content) {
      campaign.content.headline = safeText(req.body.content.headline, 180);
      campaign.content.body = safeText(req.body.content.body, 5000);
      for (const platform of PLATFORMS) {
        if (req.body.content[platform]) {
          campaign.content[platform].caption = safeText(req.body.content[platform].caption, 5000);
          campaign.content[platform].hashtags = Array.isArray(req.body.content[platform].hashtags) ? req.body.content[platform].hashtags.slice(0, 20).map((tag) => safeText(tag, 60)) : [];
          campaign.content[platform].callToAction = safeText(req.body.content[platform].callToAction, 180);
        }
      }
    }
    if (wasApproved) {
      campaign.status = 'pending_approval';
      campaign.reviewedAt = null;
      campaign.reviewedBy = null;
      campaign.scheduledAt = null;
      campaign.instagramScheduledAt = null;
      campaign.publishingResults = [];
      campaign.activity.push(activity('changes_returned_for_approval', 'Approved campaign content was edited and returned for fresh approval.', req.user._id));
    } else {
      campaign.activity.push(activity('updated', 'Campaign content updated from the preview.', req.user._id));
    }
    await campaign.save();
    res.json({
      success: true,
      campaign,
      message: wasApproved
        ? 'Changes saved. The updated campaign has been returned for approval before scheduling.'
        : 'Campaign changes saved successfully.',
    });
  } catch (error) {
    console.error('Marketing Studio update failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to update campaign.' });
  }
});

router.post('/campaigns/:id/submit', async (req, res) => {
  try {
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    if (!['draft', 'rejected'].includes(campaign.status)) return res.status(409).json({ success: false, message: 'This campaign cannot be submitted from its current status.' });
    if (!campaign.platforms.length) return res.status(422).json({ success: false, message: 'Select at least one platform.' });
    campaign.status = 'pending_approval';
    campaign.activity.push(activity('submitted_for_approval', 'Campaign submitted for administrator approval.', req.user._id));
    await campaign.save();
    res.json({ success: true, campaign });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Unable to submit campaign for approval.' });
  }
});

router.post('/campaigns/:id/approve', async (req, res) => {
  try {
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    if (campaign.status !== 'pending_approval') return res.status(409).json({ success: false, message: 'Only submitted campaigns can be approved.' });
    campaign.reviewedAt = null;
    campaign.reviewedBy = null;
    campaign.status = 'approved';
    campaign.approvedAt = new Date();
    campaign.approvedBy = req.user._id;
    campaign.assets.forEach((asset) => { asset.status = 'approved'; });
    campaign.activity.push(activity('approved', 'Campaign approved by an administrator for all selected platforms: ' + campaign.platforms.join(', ') + '', req.user._id));
    await campaign.save();
    res.json({ success: true, campaign });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Unable to approve campaign.' });
  }
});

router.post('/campaigns/:id/review', async (req, res) => {
  try {
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    if (campaign.status !== 'approved') return res.status(409).json({ success: false, message: 'Only an approved advert can be marked as reviewed.' });
    campaign.reviewedAt = new Date();
    campaign.reviewedBy = req.user._id;
    campaign.activity.push(activity('advert_reviewed', 'Administrator reviewed the selected platform previews and confirmed the advert is ready to schedule.', req.user._id));
    await campaign.save();
    res.json({ success: true, campaign, message: 'Advert review recorded. Scheduling is now enabled.' });
  } catch (error) {
    console.error('Marketing advert review failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to record advert review.' });
  }
});

router.post('/campaigns/:id/reject', async (req, res) => {
  try {
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    if (campaign.status !== 'pending_approval') return res.status(409).json({ success: false, message: 'Only submitted campaigns can be returned for changes.' });
    const reason = safeText(req.body?.reason, 500);
    if (!reason) return res.status(400).json({ success: false, message: 'Add a short reason so the campaign owner knows what to revise.' });
    campaign.status = 'rejected';
    campaign.activity.push(activity('changes_requested', reason, req.user._id));
    await campaign.save();
    res.json({ success: true, campaign, message: 'Campaign returned for changes.' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Unable to return campaign for changes.' });
  }
});



router.post('/campaigns/:id/publish/facebook', async (req, res) => {
  let campaign;
  try {
    campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    if (campaign.status !== 'approved') return res.status(409).json({ success: false, message: 'Approve the campaign before publishing it.' });
    if (!campaign.reviewedAt || !campaign.reviewedBy) return res.status(409).json({ success: false, code: 'AD_REVIEW_REQUIRED', message: 'Preview the approved advert and confirm your review before publishing.' });
    if (!campaign.platforms.includes('facebook')) return res.status(422).json({ success: false, message: 'Select Facebook for this campaign before publishing.' });
    const previous = campaign.publishingResults.find((item) => item.platform === 'facebook');
    if (previous?.status === 'published') return res.status(409).json({ success: false, message: 'This campaign is already published to Facebook.', publishingResult: previous });
    if (previous?.status === 'publishing') return res.status(409).json({ success: false, message: 'Facebook publication is already in progress. Check the Page before retrying.' });

    const connection = await MetaPageConnection.findOne({ key: 'sylva-facebook-page' })
      .select('+pageTokenCiphertext +pageTokenIv +pageTokenAuthTag');
    if (!connection) return res.status(409).json({ success: false, code: 'META_PAGE_NOT_CONNECTED', message: 'Connect the official Sylva Technologies Facebook Page through Meta first.' });

    campaign.publishingResults = campaign.publishingResults.filter((item) => item.platform !== 'facebook');
    campaign.publishingResults.push({ platform: 'facebook', status: 'publishing', startedAt: new Date(), message: 'Sending the approved video or post to the Sylva Technologies Facebook Page now.' });
    campaign.status = 'publishing';
    await campaign.save();

    let result;
    try {
      result = await publishPagePostNow(connection, campaign);
    } catch (publishError) {
      const failed = campaign.publishingResults.find((item) => item.platform === 'facebook');
      if (failed) {
        failed.status = 'failed';
        failed.message = safeText(publishError.message || 'Meta did not confirm publication. Check the Facebook Page before retrying.', 500);
      }
      campaign.status = 'failed';
      campaign.lastError = safeText(publishError.message || 'Facebook publication failed.', 500);
      campaign.activity.push(activity('facebook_publish_failed', campaign.lastError, req.user._id));
      await campaign.save();
      console.error('Facebook immediate publishing failed:', publishError.code || publishError.metaCode || 'META_PUBLISH_FAILED');
      return res.status(502).json({
        success: false,
        code: publishError.code || 'META_PUBLISH_FAILED',
        message: safeText(publishError.message || 'Facebook could not confirm publication. Check the Page before retrying.', 500),
      });
    }

    const published = campaign.publishingResults.find((item) => item.platform === 'facebook');
    published.status = 'published';
    published.externalId = result.externalId;
    published.externalUrl = '';
    published.publishedAt = new Date();
    published.message = 'Published immediately to the official Sylva Technologies Facebook Page.';
    const otherPlatformsPending = campaign.platforms.some((platform) => platform !== 'facebook');
    campaign.status = otherPlatformsPending ? 'partially_published' : 'published';
    if (!otherPlatformsPending) campaign.publishedAt = new Date();
    campaign.lastError = '';
    campaign.activity.push(activity('facebook_published', 'Approved campaign published immediately to the official Sylva Technologies Facebook Page.', req.user._id));
    await campaign.save();
    return res.json({ success: true, campaign, publishingResult: result, message: 'Published successfully to the Sylva Technologies Facebook Page.' });
  } catch (error) {
    console.error('Facebook immediate publishing route failed:', error.code || error.metaCode || error.message);
    return res.status(500).json({ success: false, code: error.code || 'FACEBOOK_PUBLISH_FAILED', message: safeText(error.message || 'Unable to publish to Facebook.', 500) });
  }
});

router.post('/campaigns/:id/publish/instagram', async (req, res) => {
  try {
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    if (!['approved', 'scheduled'].includes(campaign.status)) {
      return res.status(409).json({ success: false, message: 'Approve this campaign before publishing it to Instagram.' });
    }
    if (!campaign.platforms.includes('instagram')) {
      return res.status(422).json({ success: false, message: 'Instagram is not selected for this campaign.' });
    }
    const previous = campaign.publishingResults.find((item) => item.platform === 'instagram');
    if (previous?.status === 'published') {
      return res.status(409).json({ success: false, message: 'This campaign is already published to Instagram.', publishingResult: previous });
    }
    const connection = await MetaPageConnection.findOne({ key: 'sylva-facebook-page' })
      .select('+pageTokenCiphertext +pageTokenIv +pageTokenAuthTag');
    if (!connection) return res.status(409).json({ success: false, code: 'META_PAGE_NOT_CONNECTED', message: 'Connect the official Sylva Facebook Page through Meta first.' });

    const result = await publishInstagramMedia(connection, campaign);
    await connection.save();
    campaign.publishingResults = campaign.publishingResults.filter((item) => item.platform !== 'instagram');
    campaign.publishingResults.push({
      platform: 'instagram',
      status: 'published',
      externalId: result.externalId,
      externalUrl: result.externalUrl,
      publishedAt: new Date(),
      message: 'Published to the linked Instagram Professional account.',
    });
    campaign.activity.push(activity('instagram_published', 'Product campaign published to Instagram to extend Sylva customer reach.', req.user._id));
    if (campaign.platforms.length === 1) {
      campaign.status = 'published';
      campaign.publishedAt = new Date();
    }
    await campaign.save();
    res.json({ success: true, campaign, publishingResult: result, message: 'Campaign published to Instagram.' });
  } catch (error) {
    console.error('Instagram campaign publishing failed:', error.code || error.metaCode || 'INSTAGRAM_PUBLISH_FAILED');
    const known = new Set(['INSTAGRAM_ACCOUNT_NOT_LINKED', 'INSTAGRAM_ACCOUNT_ID_INVALID', 'INSTAGRAM_PERMISSION_MISSING', 'INSTAGRAM_MEDIA_REQUIRED', 'META_GRAPH_API_ERROR']);
    res.status(['INSTAGRAM_PERMISSION_MISSING', 'INSTAGRAM_ACCOUNT_NOT_LINKED', 'INSTAGRAM_ACCOUNT_ID_INVALID'].includes(error.code) ? 409 : 502).json({
      success: false,
      code: error.code || 'INSTAGRAM_PUBLISH_FAILED',
      message: known.has(error.code) ? (error.metaCode ? error.message + ' (Meta error ' + error.metaCode + (error.metaSubcode ? '/' + error.metaSubcode : '') + ')' : error.message) : 'Instagram could not confirm publication. Check the Instagram account before retrying.',
    });
  }
});

router.post('/campaigns/:id/schedule', async (req, res) => {
  try {
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    if (campaign.status !== 'approved') return res.status(409).json({ success: false, message: 'Approve the campaign before scheduling it.' });
    if (!campaign.reviewedAt || !campaign.reviewedBy) return res.status(409).json({ success: false, code: 'AD_REVIEW_REQUIRED', message: 'Preview the approved advert and confirm your review before scheduling.' });
    if (!campaign.platforms.length) {
      return res.status(409).json({ success: false, code: 'CHANNEL_SCHEDULING_UNAVAILABLE', message: 'Select at least one social platform to schedule this campaign.' });
    }
    const scheduledAt = new Date(req.body?.scheduledAt);
    const now = new Date();
    const minimumScheduleAt = new Date(now.getTime() + 10 * 60 * 1000);
    const maximumScheduleAt = new Date(now.getTime() + 75 * 24 * 60 * 60 * 1000);
    const hasFacebook = campaign.platforms.includes('facebook');
    const hasInstagram = campaign.platforms.includes('instagram');
    // When both channels are selected, Facebook is scheduled first and
    // Instagram follows exactly two minutes later. Validate both against
    // Meta's 10-minute to 75-day scheduling window.
    const instagramScheduledAt = hasInstagram
      ? new Date(scheduledAt.getTime() + (hasFacebook ? 2 * 60 * 1000 : 0))
      : null;
    if (!req.body?.scheduledAt || Number.isNaN(scheduledAt.getTime()) ||
        scheduledAt < minimumScheduleAt ||
        scheduledAt > maximumScheduleAt ||
        (instagramScheduledAt && instagramScheduledAt > maximumScheduleAt)) {
      return res.status(400).json({
        success: false,
        code: 'SCHEDULE_WINDOW_INVALID',
        message: 'Choose a time at least 10 minutes from now and no more than 75 days ahead. When Facebook and Instagram are both selected, Instagram is automatically scheduled two minutes after Facebook.',
      });
    }
    campaign.scheduledAt = scheduledAt;
    campaign.instagramScheduledAt = instagramScheduledAt;
    campaign.timezone = 'Africa/Nairobi';
    let scheduledFacebookPostId = '';
    const connection = await MetaPageConnection.findOne({ key: 'sylva-facebook-page' })
      .select('+pageTokenCiphertext +pageTokenIv +pageTokenAuthTag');
    if ((campaign.platforms.includes('facebook') || campaign.platforms.includes('instagram')) && !connection) {
      return res.status(409).json({ success: false, code: 'META_PAGE_NOT_CONNECTED', message: 'Connect the official Sylva Technologies Facebook Page and linked Instagram account before scheduling.' });
    }
    if (campaign.platforms.includes('instagram')) {
      if (!connection.grantedPermissions?.includes('instagram_basic') ||
          !connection.grantedPermissions?.includes('instagram_content_publish')) {
        return res.status(409).json({ success: false, code: 'INSTAGRAM_NOT_READY', message: 'Instagram is selected but the linked Professional account or publishing permissions are not ready. Refresh the Meta connection before scheduling both platforms.' });
      }
      try {
        await refreshInstagramAccount(connection);
        await connection.save();
      } catch (error) {
        return res.status(409).json({ success: false, code: error.code || 'INSTAGRAM_ACCOUNT_ID_INVALID', message: error.message || 'Meta could not verify the linked Instagram Professional account ID. Reconnect the official Sylva Page and Instagram account.' });
      }
      const instagramAsset = campaign.assets.find((item) => item.status === 'approved' && ['image', 'poster', 'video'].includes(item.kind) && item.url);
      const instagramMediaUrl = String(instagramAsset?.url || campaign.product?.image || '').trim();
      if (!instagramMediaUrl || !/^https:\/\//i.test(instagramMediaUrl)) {
        return res.status(422).json({ success: false, code: 'INSTAGRAM_MEDIA_REQUIRED', message: 'Approve a public HTTPS image or video before scheduling the Instagram post.' });
      }
      const previousInstagram = campaign.publishingResults.find((item) => item.platform === 'instagram');
      if (previousInstagram?.status === 'published') {
        return res.status(409).json({ success: false, code: 'INSTAGRAM_ALREADY_PUBLISHED', message: 'This campaign is already live on Instagram. Create a new campaign to schedule another Instagram post.' });
      }
    }

    if (campaign.platforms.includes('facebook')) {
      let scheduledPost;
      try {
        scheduledPost = await schedulePagePost(connection, campaign);
      } catch (error) {
        console.error('Facebook Page scheduling failed:', error.code || error.metaCode || 'META_SCHEDULE_FAILED');
        return res.status(502).json({
          success: false,
          code: error.code || 'META_SCHEDULE_FAILED',
          message: error.message || 'Facebook could not schedule this post. No campaign schedule was saved.',
        });
      }
      campaign.publishingResults = campaign.publishingResults.filter((item) => item.platform !== 'facebook');
      scheduledFacebookPostId = scheduledPost.externalId;
      campaign.publishingResults.push({
        platform: 'facebook',
        status: 'pending',
        externalId: scheduledPost.externalId,
        externalUrl: '',
        message: 'Scheduled natively by Meta for the official Sylva Technologies Page.',
      });

    }

    for (const platform of campaign.platforms.filter((item) => ['tiktok', 'whatsapp'].includes(item))) {
      campaign.publishingResults = campaign.publishingResults.filter((item) => item.platform !== platform);
      campaign.publishingResults.push({
        platform,
        status: 'pending',
        externalId: '',
        externalUrl: '',
        message: platform === 'tiktok'
          ? 'Approved and queued in Sylva for the selected date and time. Direct TikTok publishing is not enabled yet; an administrator will complete publication in TikTok Studio when due.'
          : 'Approved and queued for the selected date and time. WhatsApp promotional automation is not enabled; administrator action and customer consent are required.',
      });
    }

    if (campaign.platforms.includes('instagram')) {
      campaign.publishingResults = campaign.publishingResults.filter((item) => item.platform !== 'instagram');
      campaign.publishingResults.push({
        platform: 'instagram',
        status: 'pending',
        externalId: '',
        externalUrl: '',
        message: 'Approved and queued by Sylva for two minutes after the Facebook schedule.',
      });
    }

    campaign.facebookScheduled = campaign.platforms.includes('facebook');
    campaign.status = 'scheduled';
    campaign.activity.push(activity(
      'scheduled',
      'Approved campaign scheduled for ' + scheduledAt.toISOString() + ' (Africa/Nairobi).' +
        (campaign.platforms.includes('instagram') ? ' Instagram scheduled for ' + instagramScheduledAt.toISOString() + '.' : '') +
        (campaign.platforms.includes('facebook') ? ' Facebook is scheduled natively by Meta.' : '') +
        (campaign.platforms.includes('instagram') ? ' Instagram is queued for automatic publication by Sylva two minutes after Facebook.' : '') +
        (campaign.platforms.includes('tiktok') ? ' TikTok is queued for the same selected date and time; an administrator must complete publication in TikTok Studio until direct posting is approved and enabled.' : '') +
        (campaign.platforms.includes('whatsapp') ? ' WhatsApp is queued for administrator follow-up; promotional automation remains disabled.' : ''),
      req.user._id
    ));
    try {
      await campaign.save();
    } catch (saveError) {
      if (scheduledFacebookPostId) {
        try {
          const connection = await MetaPageConnection.findOne({ key: 'sylva-facebook-page' })
            .select('+pageTokenCiphertext +pageTokenIv +pageTokenAuthTag');
          if (connection) await deleteScheduledPagePost(connection, scheduledFacebookPostId);
        } catch (rollbackError) {
          console.error('Facebook schedule rollback failed after campaign save error:', rollbackError.code || rollbackError.metaCode || 'META_ROLLBACK_FAILED');
        }
      }
      throw saveError;
    }
    res.json({ success: true, campaign });
  } catch (error) {
    console.error('Marketing campaign scheduling failed:', error.code || error.metaCode || error.message);
    res.status(error.code === 'INSTAGRAM_ACCOUNT_ID_INVALID' || error.code === 'INSTAGRAM_ACCOUNT_NOT_LINKED' ? 409 : 500).json({ success: false, code: error.code || 'CAMPAIGN_SCHEDULE_FAILED', message: error.message || 'Unable to schedule campaign.' });
  }
});

router.post('/campaigns/:id/action', async (req, res) => {
  try {
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    const action = safeText(req.body?.action, 30);
    const pendingFacebookPost = campaign.publishingResults.find((item) =>
      item.platform === 'facebook' && item.status === 'pending' && item.externalId
    );
    if (action === 'pause' && pendingFacebookPost) {
      return res.status(409).json({ success: false, message: 'This Facebook post is scheduled directly with Meta and cannot be paused here. Cancel it, then create a new schedule when ready.' });
    }
    if (action === 'cancel' && pendingFacebookPost) {
      const connection = await MetaPageConnection.findOne({ key: 'sylva-facebook-page' })
        .select('+pageTokenCiphertext +pageTokenIv +pageTokenAuthTag');
      if (!connection) return res.status(409).json({ success: false, message: 'Reconnect Facebook before cancelling its scheduled post.' });
      try {
        await deleteScheduledPagePost(connection, pendingFacebookPost.externalId);
        pendingFacebookPost.status = 'skipped';
        pendingFacebookPost.message = 'Scheduled Facebook post cancelled in Meta.';
      } catch (error) {
        console.error('Facebook scheduled post cancellation failed:', error.code || error.metaCode || 'META_CANCEL_FAILED');
        return res.status(502).json({ success: false, message: 'Meta could not confirm cancellation. The campaign was not cancelled; check the Page scheduled posts before retrying.' });
      }
    }
    if (action === 'pause' && campaign.status === 'scheduled') {
      campaign.status = 'paused';
      campaign.activity.push(activity('paused', 'Scheduled campaign paused.', req.user._id));
    } else if (action === 'resume' && campaign.status === 'paused' && campaign.scheduledAt > new Date()) {
      campaign.status = 'scheduled';
      campaign.activity.push(activity('resumed', 'Scheduled campaign resumed.', req.user._id));
    } else if (action === 'cancel' && ['draft', 'pending_approval', 'approved', 'scheduled', 'ready_to_publish', 'paused', 'rejected'].includes(campaign.status)) {
      campaign.status = 'cancelled';
      campaign.activity.push(activity('cancelled', 'Campaign cancelled.', req.user._id));
    } else {
      return res.status(409).json({ success: false, message: 'That action is not available for this campaign.' });
    }
    await campaign.save();
    res.json({ success: true, campaign });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Unable to update campaign status.' });
  }
});



router.post('/campaigns/:id/duplicate', async (req, res) => {
  try {
    const source = await MarketingCampaign.findById(req.params.id);
    if (!source) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    const purpose = safeText(req.body?.purpose, 20);
    if (purpose && !['campaign', 'paid_ad'].includes(purpose)) {
      return res.status(400).json({ success: false, message: 'Choose a valid campaign copy type.' });
    }

    const duplicate = await MarketingCampaign.create({
      name: ('Copy of ' + source.name).slice(0, 120),
      objective: source.objective,
      product: source.product?.toObject ? source.product.toObject() : source.product,
      platforms: [...source.platforms],
      content: source.content?.toObject ? source.content.toObject() : source.content,
      assets: source.assets.map((asset) => ({
        kind: asset.kind,
        url: asset.url,
        publicId: asset.publicId,
        alt: asset.alt,
        status: 'draft',
      })),
      status: 'draft',
      createdBy: req.user._id,
      activity: [activity(
        purpose === 'paid_ad' ? 'ad_draft_prepared' : 'campaign_duplicated',
        purpose === 'paid_ad'
          ? 'Prepared as a draft for paid-ad planning. No paid advertisement has been created or launched.'
          : 'Copied from campaign ' + String(source._id) + ' for editing as a new campaign.',
        req.user._id
      )],
    });
    res.status(201).json({
      success: true,
      campaign: duplicate,
      paidAdCreated: false,
      message: purpose === 'paid_ad'
        ? 'Ad planning draft created. Complete paid-ad setup separately in Meta Ads Manager; no ad has been launched.'
        : 'Campaign copy created as a new draft.',
    });
  } catch (error) {
    console.error('Marketing Studio campaign duplication failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to create a campaign copy.' });
  }
});

router.delete('/campaigns/drafts', async (req, res) => {
  try {
    const result = await MarketingCampaign.deleteMany({ status: 'draft' });
    res.json({ success: true, deletedCount: result.deletedCount || 0, message: 'Draft campaigns deleted.' });
  } catch (error) {
    console.error('Marketing Studio draft cleanup failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to delete draft campaigns.' });
  }
});

router.delete('/campaigns/:id', async (req, res) => {
  try {
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });

    const externalFacebookPost = campaign.publishingResults.find((item) =>
      item.platform === 'facebook' && item.externalId && ['pending', 'published'].includes(item.status)
    );
    const nonFacebookLiveResult = campaign.publishingResults.find((item) =>
      item.platform !== 'facebook' && ['publishing', 'published'].includes(item.status)
    );
    const pendingNonFacebookResult = campaign.publishingResults.some((item) =>
      item.platform !== 'facebook' && item.status === 'pending'
    );
    if (campaign.status === 'published' && !externalFacebookPost && !nonFacebookLiveResult && !pendingNonFacebookResult) {
      return res.status(409).json({
        success: false,
        message: 'This campaign is marked as published but has no removable Facebook Page post ID. The record was kept for safety.',
      });
    }
    if (nonFacebookLiveResult?.status === 'publishing') {
      return res.status(409).json({
        success: false,
        code: 'PLATFORM_PUBLISH_IN_PROGRESS',
        message: 'Instagram publication is still in progress. Wait for the result to settle before deleting this campaign.',
      });
    }
    if (nonFacebookLiveResult?.status === 'published' && req.query?.confirmInstagramRemoved !== 'true') {
      return res.status(409).json({
        success: false,
        code: 'INSTAGRAM_POST_REMOVE_MANUALLY',
        platform: nonFacebookLiveResult.platform,
        externalUrl: nonFacebookLiveResult.externalUrl || '',
        message: nonFacebookLiveResult.platform === 'instagram'
          ? 'This Instagram post is already live. Open the Instagram post, delete it in Instagram, then retry campaign deletion and confirm removal. Meta does not provide this workflow with a supported Instagram media-delete API.'
          : 'This campaign has a live post on another platform. Remove that post from the platform first, then retry deletion.',
      });
    }
    // A pending Instagram result exists only in Sylva's queue. Deleting this
    // campaign cancels the queued work before it can be published.

    if (externalFacebookPost) {
      const connection = await MetaPageConnection.findOne({ key: 'sylva-facebook-page' })
        .select('+pageTokenCiphertext +pageTokenIv +pageTokenAuthTag');
      if (!connection) {
        return res.status(409).json({ success: false, message: 'Reconnect the Sylva Technologies Facebook Page before deleting its scheduled or published post.' });
      }
      try {
        await deleteScheduledPagePost(connection, externalFacebookPost.externalId);
      } catch (error) {
        console.error('Marketing Studio Facebook post deletion failed:', error.code || error.metaCode || 'META_POST_DELETE_FAILED');
        return res.status(502).json({
          success: false,
          message: 'Facebook could not confirm removal of the Page post. The campaign was kept in Sylva; check the Page post in Meta before retrying.',
        });
      }
    }

    await MarketingCampaign.deleteOne({ _id: campaign._id });
    res.json({
      success: true,
      message: externalFacebookPost
        ? 'Facebook Page post removed and campaign deleted.'
        : nonFacebookLiveResult?.status === 'published'
          ? 'Campaign deleted after the administrator confirmed the Instagram post was removed.'
          : 'Campaign deleted. Any pending Instagram publication was cancelled from Sylva’s queue.',
    });
  } catch (error) {
    console.error('Marketing Studio campaign deletion failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to delete this campaign.' });
  }
});

router.post('/campaigns/:id/assets', marketingUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Choose an image or video to upload.' });
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found.' });
    if (!['draft', 'rejected'].includes(campaign.status)) return res.status(409).json({ success: false, message: 'Media can only be added to a draft or a campaign returned for changes.' });
    if (campaign.assets.length >= 10) return res.status(409).json({ success: false, message: 'A campaign can contain at most 10 media assets.' });
    const isVideo = req.file.mimetype.startsWith('video/');
    const uploaded = await uploadMarketingAsset(req.file.buffer, isVideo ? 'video' : 'image');
    const requestedKind = safeText(req.body?.kind, 20);
    const asset = { kind: isVideo ? 'video' : (requestedKind === 'poster' ? 'poster' : 'image'), url: uploaded.secure_url, publicId: uploaded.public_id, alt: safeText(req.body?.alt || req.file.originalname, 240), status: 'draft' };
    campaign.assets.push(asset);
    campaign.activity.push(activity('asset_uploaded', 'A campaign ' + asset.kind + ' was uploaded.', req.user._id));
    await campaign.save();
    res.status(201).json({ success: true, asset: campaign.assets[campaign.assets.length - 1], message: 'Media uploaded to campaign.' });
  } catch (error) {
    console.error('Marketing Studio media upload failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to upload campaign media.' });
  }
});

router.post('/videos/script', videoScriptLimiter, async (req, res) => {
  try {
    const productId = String(req.body?.productId || '');
    if (!mongoose.isValidObjectId(productId)) {
      return res.status(400).json({ success: false, message: 'Choose a valid catalogue product.' });
    }
    const product = await Product.findOne({
      _id: productId,
      isActive: true,
      approvalStatus: 'approved',
      stock: mongoose.trusted({ $gt: 0 }),
    }).select('_id name brand sku price description shortDescription keyFeatures specifications stock images slug').lean();
    if (!product) {
      return res.status(422).json({ success: false, message: 'Choose an active, approved product that is in stock.' });
    }
    const storyboard = await generateMarketingVideoScript(product, {
      platform: req.body?.platform,
      style: req.body?.style,
      durationSeconds: req.body?.durationSeconds,
    });
    res.set('Cache-Control', 'no-store, private');
    res.json({ success: true, storyboard });
  } catch (error) {
    const status = error.status || (error.code === 'SYLVA_AI_QUALITY_FAILED' ? 422 : 502);
    console.error('Marketing video script generation failed:', error.code || error.message);
    res.status(status).json({
      success: false,
      code: error.code || 'SYLVA_VIDEO_SCRIPT_FAILED',
      message: error.message || 'Unable to generate a video storyboard.',
    });
  }
});

module.exports = router;
