const express = require('express');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const axios = require('axios');
const { protect, adminOnly } = require('../middleware/authMiddleware');
const User = require('../models/User');
const TikTokConnection = require('../models/TikTokConnection');
const MarketingCampaign = require('../models/MarketingCampaign');
const {
  getConfig,
  stateSecret,
  buildAuthorizationUrl,
  encryptTokens,
  exchangeCode,
  getUserProfile,
  refreshTokens,
  decryptAccessToken,
  queryCreatorInfo,
  initializeVideoPost,
  uploadVideoBytes,
  fetchPublishStatus,
} = require('../services/tiktokMarketingService');

const router = express.Router();
const oauthLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false });

function frontendResult(result) {
  const base = String(process.env.FRONTEND_URL || 'https://www.sylvatechnologies.co.ke').replace(/\/+$/, '');
  const url = new URL('/admin/marketing-studio', base);
  url.searchParams.set('tiktok', result);
  return url.toString();
}


const MAX_TIKTOK_VIDEO_BYTES = 25 * 1024 * 1024;

async function getActiveTikTokConnection() {
  const connection = await TikTokConnection.findOne({ key: 'sylva-tiktok-account' })
    .select('+accessTokenCiphertext +accessTokenIv +accessTokenAuthTag +refreshTokenCiphertext +refreshTokenIv +refreshTokenAuthTag');
  if (!connection) {
    const error = new Error('Connect a TikTok creator account before submitting content.');
    error.code = 'TIKTOK_NOT_CONNECTED';
    throw error;
  }
  if (connection.accessTokenExpiresAt <= new Date(Date.now() + 60 * 1000)) {
    if (connection.refreshTokenExpiresAt <= new Date()) {
      const error = new Error('The TikTok connection has expired. Reconnect the creator account.');
      error.code = 'TIKTOK_RECONNECT_REQUIRED';
      throw error;
    }
    const refreshed = await refreshTokens(connection);
    const encrypted = encryptTokens(refreshed);
    connection.accessTokenCiphertext = encrypted.accessToken.Ciphertext;
    connection.accessTokenIv = encrypted.accessToken.Iv;
    connection.accessTokenAuthTag = encrypted.accessToken.AuthTag;
    connection.refreshTokenCiphertext = encrypted.refreshToken.Ciphertext;
    connection.refreshTokenIv = encrypted.refreshToken.Iv;
    connection.refreshTokenAuthTag = encrypted.refreshToken.AuthTag;
    connection.accessTokenExpiresAt = new Date(Date.now() + Math.max(0, Number(refreshed.expires_in) || 0) * 1000);
    connection.refreshTokenExpiresAt = new Date(Date.now() + Math.max(0, Number(refreshed.refresh_expires_in) || 0) * 1000);
    if (refreshed.scope) connection.grantedScopes = String(refreshed.scope).split(',').map((scope) => scope.trim()).filter(Boolean);
    connection.lastRefreshedAt = new Date();
    await connection.save();
  }
  return { connection, accessToken: decryptAccessToken(connection) };
}

function updateCampaignRollup(campaign) {
  const results = campaign.platforms.map((platform) => campaign.publishingResults.find((item) => item.platform === platform)).filter(Boolean);
  if (!results.length) return;
  if (results.length !== campaign.platforms.length) {
    campaign.status = 'publishing';
    return;
  }
  if (results.every((item) => ['published', 'published_private'].includes(item.status))) {
    campaign.status = 'published';
    campaign.publishedAt = results.reduce((latest, item) => item.publishedAt && item.publishedAt > latest ? item.publishedAt : latest, new Date(0));
  } else if (results.some((item) => ['published', 'published_private'].includes(item.status)) && results.some((item) => ['failed', 'ready_to_publish'].includes(item.status))) {
    campaign.status = 'partially_published';
  } else if (results.every((item) => item.status === 'failed')) {
    campaign.status = 'failed';
  } else if (results.some((item) => item.status === 'ready_to_publish')) {
    campaign.status = 'ready_to_publish';
  } else {
    campaign.status = 'publishing';
  }
}

async function loadApprovedCampaignVideo(campaignId) {
  const campaign = await MarketingCampaign.findById(campaignId);
  if (!campaign) {
    const error = new Error('Campaign not found.');
    error.code = 'CAMPAIGN_NOT_FOUND';
    throw error;
  }
  if (!['approved', 'scheduled', 'ready_to_publish', 'publishing'].includes(campaign.status)) {
    const error = new Error('Approve the campaign before sending its video to TikTok.');
    error.code = 'CAMPAIGN_NOT_APPROVED';
    throw error;
  }
  const asset = campaign.assets.find((item) => item.kind === 'video' && item.status === 'approved' && item.url);
  if (!asset) {
    const error = new Error('Add and approve a video asset for this campaign before submitting it to TikTok.');
    error.code = 'TIKTOK_VIDEO_REQUIRED';
    throw error;
  }
  const parsed = new URL(asset.url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com') {
    const error = new Error('TikTok video submission currently requires an approved Sylva campaign video hosted on the configured Cloudinary media domain.');
    error.code = 'TIKTOK_VIDEO_SOURCE_UNSUPPORTED';
    throw error;
  }
  const response = await axios.get(asset.url, {
    responseType: 'arraybuffer',
    timeout: 90000,
    maxRedirects: 3,
    maxContentLength: MAX_TIKTOK_VIDEO_BYTES,
  });
  const buffer = Buffer.from(response.data);
  const contentType = String(response.headers['content-type'] || '').split(';')[0].toLowerCase();
  const supported = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
  if (!buffer.length || buffer.length > MAX_TIKTOK_VIDEO_BYTES || !supported.has(contentType)) {
    const error = new Error('The approved video must be MP4, WEBM or MOV and no larger than 25 MB for this upload workflow.');
    error.code = 'TIKTOK_VIDEO_INVALID';
    throw error;
  }
  return { campaign, buffer, contentType };
}

function safeTikTokError(error) {
  const code = error.code || 'TIKTOK_POSTING_FAILED';
  console.error('TikTok Content Posting API request failed:', {
    code: String(code).slice(0, 100),
    providerCode: String(error.providerCode || '').slice(0, 100),
    httpStatus: error.response?.status || null,
  });
  return { code, message: String(error.message || 'TikTok could not process this video.').slice(0, 300) };
}

// Public OAuth callback: the signed, short-lived state identifies the admin who initiated it.
router.get('/callback', oauthLimiter, async (req, res) => {
  try {
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    if (req.query.error || !code || !state) return res.redirect(frontendResult('cancelled'));

    let payload;
    try {
      payload = jwt.verify(state, stateSecret(), {
        issuer: 'sylva-technologies',
        audience: 'tiktok-marketing-oauth',
      });
    } catch {
      return res.redirect(frontendResult('invalid_state'));
    }
    if (payload.purpose !== 'sylva-tiktok-connect' || !payload.sub) {
      return res.redirect(frontendResult('invalid_state'));
    }
    const admin = await User.findOne({ _id: payload.sub, role: 'admin', accountDeleted: false }).select('_id').lean();
    if (!admin) return res.redirect(frontendResult('admin_required'));

    const tokens = await exchangeCode(code);
    const profile = await getUserProfile(tokens.access_token);
    if (String(profile.open_id) !== String(tokens.open_id)) {
      return res.redirect(frontendResult('profile_mismatch'));
    }
    const encrypted = encryptTokens(tokens);
    const scopes = String(tokens.scope || '').split(',').map((scope) => scope.trim()).filter(Boolean);
    await TikTokConnection.findOneAndUpdate(
      { key: 'sylva-tiktok-account' },
      {
        $set: {
          key: 'sylva-tiktok-account',
          openId: String(tokens.open_id),
          displayName: String(profile.display_name || 'TikTok creator').slice(0, 200),
          avatarUrl: String(profile.avatar_url || '').slice(0, 1000),
          grantedScopes: scopes,
          accessTokenCiphertext: encrypted.accessToken.Ciphertext,
          accessTokenIv: encrypted.accessToken.Iv,
          accessTokenAuthTag: encrypted.accessToken.AuthTag,
          refreshTokenCiphertext: encrypted.refreshToken.Ciphertext,
          refreshTokenIv: encrypted.refreshToken.Iv,
          refreshTokenAuthTag: encrypted.refreshToken.AuthTag,
          accessTokenExpiresAt: new Date(Date.now() + Math.max(0, Number(tokens.expires_in) || 0) * 1000),
          refreshTokenExpiresAt: new Date(Date.now() + Math.max(0, Number(tokens.refresh_expires_in) || 0) * 1000),
          connectedBy: admin._id,
          connectedAt: new Date(),
          lastRefreshedAt: null,
        },
      },
      { returnDocument: 'after', upsert: true, runValidators: true, setDefaultsOnInsert: true }
    );
    return res.redirect(frontendResult('connected'));
  } catch (error) {
    console.error('TikTok OAuth callback failed:', error.code || 'TIKTOK_OAUTH_CALLBACK_FAILED');
    return res.redirect(frontendResult('connection_failed'));
  }
});

router.use(protect, adminOnly);

router.get('/connect-url', oauthLimiter, async (req, res) => {
  try {
    getConfig();
    const state = jwt.sign({
      sub: String(req.user._id),
      nonce: crypto.randomBytes(24).toString('hex'),
      purpose: 'sylva-tiktok-connect',
    }, stateSecret(), {
      expiresIn: '10m',
      issuer: 'sylva-technologies',
      audience: 'tiktok-marketing-oauth',
    });
    res.set('Cache-Control', 'no-store, private');
    res.json({ success: true, authorizationUrl: buildAuthorizationUrl(state) });
  } catch (error) {
    res.status(503).json({ success: false, code: error.code || 'TIKTOK_CONFIGURATION_MISSING', message: error.message || 'TikTok connection is not configured.' });
  }
});

router.get('/status', async (req, res) => {
  try {
    let connection = await TikTokConnection.findOne({ key: 'sylva-tiktok-account' })
      .select('+accessTokenCiphertext +accessTokenIv +accessTokenAuthTag +refreshTokenCiphertext +refreshTokenIv +refreshTokenAuthTag');
    if (connection && connection.accessTokenExpiresAt <= new Date(Date.now() + 5 * 60 * 1000) &&
        connection.refreshTokenExpiresAt > new Date()) {
      try {
        const refreshed = await refreshTokens(connection);
        const encrypted = encryptTokens(refreshed);
        connection.accessTokenCiphertext = encrypted.accessToken.Ciphertext;
        connection.accessTokenIv = encrypted.accessToken.Iv;
        connection.accessTokenAuthTag = encrypted.accessToken.AuthTag;
        connection.refreshTokenCiphertext = encrypted.refreshToken.Ciphertext;
        connection.refreshTokenIv = encrypted.refreshToken.Iv;
        connection.refreshTokenAuthTag = encrypted.refreshToken.AuthTag;
        connection.accessTokenExpiresAt = new Date(Date.now() + Math.max(0, Number(refreshed.expires_in) || 0) * 1000);
        connection.refreshTokenExpiresAt = new Date(Date.now() + Math.max(0, Number(refreshed.refresh_expires_in) || 0) * 1000);
        connection.lastRefreshedAt = new Date();
        if (refreshed.scope) connection.grantedScopes = String(refreshed.scope).split(',').map((scope) => scope.trim()).filter(Boolean);
        await connection.save();
      } catch (refreshError) {
        console.warn('TikTok access-token refresh failed:', refreshError.code || refreshError.message);
      }
    }
    const connected = Boolean(connection);
    const publishScopeGranted = Boolean(connection?.grantedScopes?.includes('video.publish'));
    const accessTokenValid = Boolean(connection?.accessTokenExpiresAt && new Date(connection.accessTokenExpiresAt) > new Date());
    res.set('Cache-Control', 'no-store, private');
    res.json({
      success: true,
      connected,
      account: connected ? {
        displayName: connection.displayName,
        avatarUrl: connection.avatarUrl,
        connectedAt: connection.connectedAt,
        accessTokenExpiresAt: connection.accessTokenExpiresAt,
        refreshTokenExpiresAt: connection.refreshTokenExpiresAt,
      } : null,
      capabilities: {
        videoPublishScopeGranted: publishScopeGranted,
        accessTokenValid,
        directPublishingEnabled: Boolean(publishScopeGranted && accessTokenValid),
        sandboxMode: String(process.env.TIKTOK_APP_ENV || '').toLowerCase() === 'sandbox',
        publicVisibilityLimited: String(process.env.TIKTOK_APP_ENV || '').toLowerCase() === 'sandbox' || process.env.TIKTOK_APP_AUDITED !== 'true',
        reason: process.env.TIKTOK_APP_AUDITED === 'true'
          ? 'Direct Post is available for the granted creator permissions. TikTok must still confirm each post.'
          : 'Direct Post is available where video.publish is granted, but TikTok restricts unaudited app posts to private visibility until the app audit is approved.',
      },
    });
  } catch (error) {
    console.error('TikTok status lookup failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to check TikTok connection status.' });
  }
});


router.get('/creator-info', async (req, res) => {
  try {
    const { connection, accessToken } = await getActiveTikTokConnection();
    if (!connection.grantedScopes?.includes('video.publish')) {
      return res.status(403).json({ success: false, code: 'TIKTOK_PUBLISH_SCOPE_REQUIRED', message: 'Reconnect TikTok and grant the video.publish permission to use Direct Post.' });
    }
    const creator = await queryCreatorInfo(accessToken);
    res.set('Cache-Control', 'no-store, private');
    res.json({
      success: true,
      creator: {
        username: creator.creator_username || '',
        nickname: creator.creator_nickname || connection.displayName || '',
        avatarUrl: creator.creator_avatar_url || '',
        privacyLevelOptions: Array.isArray(creator.privacy_level_options) ? creator.privacy_level_options : [],
        commentDisabled: Boolean(creator.comment_disabled),
        duetDisabled: Boolean(creator.duet_disabled),
        stitchDisabled: Boolean(creator.stitch_disabled),
        maxVideoPostDurationSeconds: Number(creator.max_video_post_duration_sec) || null,
      },
    });
  } catch (error) {
    const failure = safeTikTokError(error);
    res.status(error.code === 'TIKTOK_NOT_CONNECTED' ? 409 : error.code === 'TIKTOK_PUBLISH_SCOPE_REQUIRED' ? 403 : 502)
      .json({ success: false, ...failure });
  }
});

// Upload a campaign video to the creator's TikTok inbox, or submit a Direct Post
// only after an explicit admin consent and fresh creator-info/privacy validation.
router.post('/campaigns/:id/submit-video', async (req, res) => {
  try {
    const mode = req.body?.mode === 'direct' ? 'direct' : 'inbox';
    if (mode === 'direct' && req.body?.consent !== true) {
      return res.status(400).json({ success: false, code: 'TIKTOK_CREATOR_CONSENT_REQUIRED', message: 'Confirm that you reviewed the video, caption and posting settings before sending this Direct Post to TikTok.' });
    }
    const { connection, accessToken } = await getActiveTikTokConnection();
    const requiredScope = mode === 'direct' ? 'video.publish' : 'video.upload';
    if (!connection.grantedScopes?.includes(requiredScope)) {
      return res.status(403).json({ success: false, code: 'TIKTOK_SCOPE_REQUIRED', message: 'Reconnect TikTok and grant the ' + requiredScope + ' permission before using this workflow.' });
    }
    const { campaign, buffer, contentType } = await loadApprovedCampaignVideo(req.params.id);
    const existing = campaign.publishingResults.find((item) => item.platform === 'tiktok');
    if (existing && ['publishing', 'ready_to_publish', 'published'].includes(existing.status)) {
      return res.status(409).json({ success: false, code: 'TIKTOK_SUBMISSION_ALREADY_EXISTS', message: 'This campaign already has a TikTok submission in progress or completed. Check its status before submitting again.' });
    }
    let privacyLevel = '';
    let creator = null;
    if (mode === 'direct') {
      creator = await queryCreatorInfo(accessToken);
      const options = Array.isArray(creator.privacy_level_options) ? creator.privacy_level_options : [];
      privacyLevel = String(req.body?.privacyLevel || '');
      if (!options.includes(privacyLevel)) {
        return res.status(400).json({ success: false, code: 'TIKTOK_PRIVACY_LEVEL_INVALID', message: 'Choose a visibility option returned by TikTok for this creator account.' });
      }
    }
    const caption = String(req.body?.caption || campaign.content?.tiktok?.caption || campaign.content?.headline || campaign.name || '').slice(0, 2200);
    const initialized = await initializeVideoPost(accessToken, {
      mode,
      title: caption,
      privacyLevel,
      videoSize: buffer.length,
      disableComment: req.body?.disableComment,
      disableDuet: req.body?.disableDuet,
      disableStitch: req.body?.disableStitch,
    });
    if (!initialized.publish_id || !initialized.upload_url) {
      const error = new Error('TikTok did not return the upload reference needed to send the video.');
      error.code = 'TIKTOK_UPLOAD_INITIALIZATION_INVALID';
      throw error;
    }
    await uploadVideoBytes(initialized.upload_url, buffer, contentType);

    // An accepted binary upload is not proof that TikTok delivered an inbox notification.
    // Fetch the provider status once before reporting success to the administrator.
    let initialRemote = null;
    try {
      initialRemote = await fetchPublishStatus(accessToken, initialized.publish_id);
    } catch (statusError) {
      console.warn('TikTok initial delivery confirmation unavailable:', statusError.providerCode || statusError.code || statusError.message);
    }
    const initialProviderStatus = String(initialRemote?.status || 'UPLOAD_ACCEPTED').toUpperCase();
    const initialPublicIds = Array.isArray(initialRemote?.publicaly_available_post_id)
      ? initialRemote.publicaly_available_post_id.map(String)
      : Array.isArray(initialRemote?.publicly_available_post_id)
        ? initialRemote.publicly_available_post_id.map(String)
        : [];
    const result = existing || { platform: 'tiktok' };
    result.status = initialProviderStatus === 'SEND_TO_USER_INBOX' ? 'ready_to_publish'
      : initialProviderStatus === 'FAILED' ? 'failed'
        : initialProviderStatus === 'PUBLISH_COMPLETE' && initialPublicIds.length ? 'published'
          : initialProviderStatus === 'PUBLISH_COMPLETE' ? 'published_private' : 'publishing';
    result.submissionMode = mode;
    result.providerStatus = initialProviderStatus;
    result.publicPostIds = initialPublicIds;
    result.externalId = String(initialized.publish_id);
    result.externalUrl = result.status === 'published'
      ? 'https://www.tiktok.com/@sylvatechnologies/video/' + encodeURIComponent(initialPublicIds[0])
      : '';
    result.publishedAt = ['published', 'published_private'].includes(result.status) ? new Date() : null;
    result.startedAt = new Date();
    result.lastStatusCheckedAt = initialRemote ? new Date() : null;
    result.message = initialProviderStatus === 'SEND_TO_USER_INBOX'
      ? 'TikTok confirmed that the video was delivered to the creator inbox. Open the TikTok notification to edit and publish it.'
      : initialProviderStatus === 'FAILED'
        ? 'TikTok rejected this upload: ' + String(initialRemote?.fail_reason || 'unknown error').slice(0, 200)
        : initialProviderStatus === 'PUBLISH_COMPLETE' && initialPublicIds.length
          ? 'TikTok confirmed that the video is publicly available.'
          : initialProviderStatus === 'PUBLISH_COMPLETE'
            ? 'TikTok completed the submission, but did not confirm public availability.'
            : mode === 'inbox'
              ? 'TikTok accepted the video upload, but inbox delivery is not confirmed yet. Check TikTok delivery status before assuming it arrived.'
              : 'TikTok accepted the Direct Post upload. Publication is not confirmed yet; check TikTok status.';
    if (!existing) campaign.publishingResults.push(result);
    campaign.activity.push({
      action: 'tiktok_video_submitted',
      note: mode === 'inbox' ? 'Campaign video uploaded to TikTok creator inbox for the creator to finish.' : 'Campaign video submitted through TikTok Direct Post after explicit administrator consent.',
      actor: req.user._id,
      at: new Date(),
    });
    updateCampaignRollup(campaign);
    await campaign.save();
    res.status(202).json({
      success: true,
      mode,
      publishId: initialized.publish_id,
      campaign,
      message: result.message,
      creator: creator ? { username: creator.creator_username || '', privacyLevel } : undefined,
    });
  } catch (error) {
    const failure = safeTikTokError(error);
    const status = ['CAMPAIGN_NOT_FOUND'].includes(error.code) ? 404
      : ['CAMPAIGN_NOT_APPROVED', 'TIKTOK_VIDEO_REQUIRED', 'TIKTOK_VIDEO_INVALID', 'TIKTOK_PRIVACY_LEVEL_INVALID', 'TIKTOK_CREATOR_CONSENT_REQUIRED'].includes(error.code) ? 422
      : ['TIKTOK_NOT_CONNECTED', 'TIKTOK_RECONNECT_REQUIRED'].includes(error.code) ? 409
      : ['TIKTOK_SCOPE_REQUIRED'].includes(error.code) ? 403 : 502;
    res.status(status).json({ success: false, ...failure });
  }
});

router.post('/campaigns/:id/fetch-status', async (req, res) => {
  try {
    const { accessToken } = await getActiveTikTokConnection();
    const campaign = await MarketingCampaign.findById(req.params.id);
    if (!campaign) return res.status(404).json({ success: false, code: 'CAMPAIGN_NOT_FOUND', message: 'Campaign not found.' });
    const result = campaign.publishingResults.find((item) => item.platform === 'tiktok' && item.externalId);
    if (!result) return res.status(404).json({ success: false, code: 'TIKTOK_SUBMISSION_NOT_FOUND', message: 'No TikTok submission is recorded for this campaign.' });
    const remote = await fetchPublishStatus(accessToken, result.externalId);
    const remoteStatus = String(remote.status || '').toUpperCase();
    result.providerStatus = remoteStatus;
    result.lastStatusCheckedAt = new Date();
    const publicPostIds = Array.isArray(remote.publicaly_available_post_id)
      ? remote.publicaly_available_post_id.map(String)
      : Array.isArray(remote.publicly_available_post_id)
        ? remote.publicly_available_post_id.map(String)
        : [];
    if (remoteStatus === 'PUBLISH_COMPLETE') {
      result.publicPostIds = publicPostIds;
      result.publishedAt = result.publishedAt || new Date();
      if (publicPostIds.length > 0) {
        result.status = 'published';
        result.externalUrl = 'https://www.tiktok.com/@sylvatechnologies/video/' + encodeURIComponent(publicPostIds[0]);
        result.message = 'TikTok confirmed publication and returned a publicly available post ID.';
      } else {
        result.status = 'published_private';
        result.externalUrl = '';
        result.message = String(process.env.TIKTOK_APP_ENV || '').toLowerCase() === 'sandbox'
          ? 'TikTok completed the Sandbox test submission, but Sandbox posts are not confirmed as publicly viewable. This is a test result, not a public Sylva post.'
          : 'TikTok completed the submission, but did not return a publicly available post ID. The post is not confirmed as publicly viewable; unaudited app posts may be private.';
      }
    } else if (remoteStatus === 'SEND_TO_USER_INBOX') {
      result.status = 'ready_to_publish';
      result.message = 'Video delivered to the TikTok inbox. Open TikTok and finish the post in the creator editing flow.';
    } else if (remoteStatus === 'FAILED') {
      result.status = 'failed';
      result.message = 'TikTok could not complete this submission: ' + String(remote.fail_reason || 'unknown error').slice(0, 200);
    } else {
      result.status = 'publishing';
      result.message = remoteStatus === 'PROCESSING_UPLOAD' || remoteStatus === 'PROCESSING_DOWNLOAD'
        ? 'TikTok is processing the uploaded video.'
        : 'Waiting for TikTok to confirm the upload or publication.';
    }
    updateCampaignRollup(campaign);
    await campaign.save();
    res.set('Cache-Control', 'no-store, private');
    res.json({ success: true, status: remoteStatus, campaign, message: result.message });
  } catch (error) {
    const failure = safeTikTokError(error);
    res.status(error.code === 'TIKTOK_NOT_CONNECTED' ? 409 : 502).json({ success: false, ...failure });
  }
});

router.post('/disconnect', async (req, res) => {
  try {
    await TikTokConnection.deleteOne({ key: 'sylva-tiktok-account' });
    res.set('Cache-Control', 'no-store, private');
    res.json({ success: true, message: 'The stored TikTok account connection and encrypted tokens have been deleted from Sylva.' });
  } catch (error) {
    console.error('TikTok disconnect failed:', error.message);
    res.status(500).json({ success: false, message: 'Unable to disconnect TikTok.' });
  }
});

module.exports = router;
