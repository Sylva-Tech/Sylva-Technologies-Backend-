const crypto = require('node:crypto');
const axios = require('axios');

function getConfig() {
  const clientKey = String(process.env.TIKTOK_CLIENT_KEY || '').trim();
  const clientSecret = String(process.env.TIKTOK_CLIENT_SECRET || '').trim();
  const redirectUri = String(process.env.TIKTOK_REDIRECT_URI || '').trim();
  if (!clientKey || !clientSecret || !redirectUri) {
    const error = new Error('TikTok Login Kit is not configured. Set the client key, secret and registered redirect URI.');
    error.code = 'TIKTOK_CONFIGURATION_MISSING';
    throw error;
  }
  const parsed = new URL(redirectUri);
  if (parsed.protocol !== 'https:' || parsed.search || parsed.hash) {
    const error = new Error('TikTok redirect URI must be a static HTTPS URL without query parameters or fragments.');
    error.code = 'TIKTOK_REDIRECT_URI_INVALID';
    throw error;
  }
  return { clientKey, clientSecret, redirectUri };
}

function stateSecret() {
  const secret = String(process.env.JWT_SECRET || '');
  if (secret.length < 32) {
    const error = new Error('The server JWT secret is not configured securely enough for TikTok OAuth.');
    error.code = 'TIKTOK_STATE_SECRET_MISSING';
    throw error;
  }
  return crypto.createHash('sha256').update(secret + ':sylva-tiktok-oauth').digest();
}

function buildAuthorizationUrl(state) {
  const config = getConfig();
  const url = new URL('https://www.tiktok.com/v2/auth/authorize/');
  url.searchParams.set('client_key', config.clientKey);
  url.searchParams.set('scope', 'user.info.basic,video.publish,video.upload');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('state', state);
  return url.toString();
}

function encryptionKey() {
  const raw = String(process.env.TIKTOK_TOKEN_ENCRYPTION_KEY || '').trim();
  let key = null;
  if (/^[a-f\d]{64}$/i.test(raw)) key = Buffer.from(raw, 'hex');
  else {
    try { key = Buffer.from(raw, 'base64'); } catch { key = null; }
  }
  if (!key || key.length !== 32) {
    const error = new Error('TikTok token encryption is not configured. Set TIKTOK_TOKEN_ENCRYPTION_KEY to a 32-byte key.');
    error.code = 'TIKTOK_ENCRYPTION_KEY_MISSING';
    throw error;
  }
  return key;
}

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return {
    Ciphertext: ciphertext.toString('base64'),
    Iv: iv.toString('base64'),
    AuthTag: cipher.getAuthTag().toString('base64'),
  };
}

function decrypt(prefix, record) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    encryptionKey(),
    Buffer.from(record[prefix + 'Iv'], 'base64')
  );
  decipher.setAuthTag(Buffer.from(record[prefix + 'AuthTag'], 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(record[prefix + 'Ciphertext'], 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

async function exchangeCode(code) {
  const config = getConfig();
  const body = new URLSearchParams({
    client_key: config.clientKey,
    client_secret: config.clientSecret,
    code: String(code),
    grant_type: 'authorization_code',
    redirect_uri: config.redirectUri,
  });
  let response;
  try {
    response = await axios.post('https://open.tiktokapis.com/v2/oauth/token/', body.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 20000,
      maxRedirects: 0,
    });
  } catch (requestError) {
    const payload = requestError.response?.data || {};
    const apiError = payload.error || {};
    console.warn('TikTok token endpoint rejected the OAuth exchange:', {
      httpStatus: requestError.response?.status || null,
      apiErrorCode: String(apiError.code || payload.code || requestError.code || 'UNKNOWN').slice(0, 100),
      apiErrorMessage: String(apiError.message || payload.message || 'No provider message returned').slice(0, 240),
      responseKeys: Object.keys(payload).slice(0, 20),
      dataKeys: Object.keys(payload.data || {}).slice(0, 20),
    });
    const error = new Error('TikTok rejected the authorization-code exchange. Check that the Sandbox/Production credentials, redirect URI and app environment match.');
    error.code = 'TIKTOK_TOKEN_EXCHANGE_FAILED';
    throw error;
  }
  const payload = response.data || {};
  const apiError = payload.error || {};
  const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  if (apiError.code && apiError.code !== 'ok') {
    console.warn('TikTok OAuth returned a provider error:', {
      httpStatus: response.status,
      apiErrorCode: String(apiError.code).slice(0, 100),
      apiErrorMessage: String(apiError.message || '').slice(0, 240),
      responseKeys: Object.keys(payload).slice(0, 20),
      dataKeys: Object.keys(payload.data || {}).slice(0, 20),
    });
    const error = new Error(apiError.message || 'TikTok rejected the authorization code.');
    error.code = 'TIKTOK_TOKEN_EXCHANGE_FAILED';
    throw error;
  }
  if (!data?.access_token || !data?.refresh_token || !data?.open_id) {
    console.warn('TikTok OAuth response is missing required token fields:', {
      httpStatus: response.status,
      responseKeys: Object.keys(payload).slice(0, 20),
      dataKeys: Object.keys(data || {}).slice(0, 20),
      hasAccessToken: Boolean(data?.access_token),
      hasRefreshToken: Boolean(data?.refresh_token),
      hasOpenId: Boolean(data?.open_id),
      providerErrorCode: String(apiError.code || 'none').slice(0, 100),
      providerErrorMessage: String(apiError.message || '').slice(0, 240),
    });
    const error = new Error('TikTok returned an incomplete token response. Check the Render logs for safe response-field diagnostics, then verify the app environment and requested scopes.');
    error.code = 'TIKTOK_TOKEN_RESPONSE_INVALID';
    throw error;
  }
  return data;
}

async function getUserProfile(accessToken) {
  const response = await axios.get('https://open.tiktokapis.com/v2/user/info/', {
    params: { fields: 'open_id,display_name,avatar_url' },
    headers: { Authorization: 'Bearer ' + accessToken },
    timeout: 15000,
    maxRedirects: 0,
  });
  const data = response.data?.data?.user;
  if (!data?.open_id) {
    const error = new Error('TikTok did not return the connected creator profile.');
    error.code = 'TIKTOK_PROFILE_LOOKUP_FAILED';
    throw error;
  }
  return data;
}

function encryptTokens(tokens) {
  return {
    accessToken: encrypt(tokens.access_token),
    refreshToken: encrypt(tokens.refresh_token),
  };
}

function decryptAccessToken(connection) {
  return decrypt('accessToken', connection);
}

function decryptRefreshToken(connection) {
  return decrypt('refreshToken', connection);
}

async function refreshTokens(connection) {
  const config = getConfig();
  const refreshToken = decryptRefreshToken(connection);
  const body = new URLSearchParams({
    client_key: config.clientKey,
    client_secret: config.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  const response = await axios.post('https://open.tiktokapis.com/v2/oauth/token/', body.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 20000,
    maxRedirects: 0,
  });
  const data = response.data?.data;
  if (response.data?.error?.code && response.data.error.code !== 'ok') {
    const error = new Error(response.data.error.message || 'TikTok token refresh failed.');
    error.code = 'TIKTOK_TOKEN_REFRESH_FAILED';
    throw error;
  }
  if (!data?.access_token || !data?.refresh_token) {
    const error = new Error('TikTok did not return refreshed access and refresh tokens.');
    error.code = 'TIKTOK_TOKEN_RESPONSE_INVALID';
    throw error;
  }
  return data;
}


async function tiktokApiPost(path, accessToken, body) {
  const response = await axios.post('https://open.tiktokapis.com' + path, body || {}, {
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json; charset=UTF-8' },
    timeout: 30000,
    maxRedirects: 0,
  });
  const payload = response.data || {};
  if (payload.error?.code && payload.error.code !== 'ok') {
    const error = new Error(String(payload.error.message || 'TikTok rejected the request.').slice(0, 300));
    error.code = 'TIKTOK_API_REJECTED';
    error.providerCode = String(payload.error.code).slice(0, 100);
    throw error;
  }
  return payload.data || {};
}

async function queryCreatorInfo(accessToken) {
  return tiktokApiPost('/v2/post/publish/creator_info/query/', accessToken, {});
}

async function initializeVideoPost(accessToken, { mode, title, privacyLevel, videoSize, disableComment, disableDuet, disableStitch }) {
  const inbox = mode === 'inbox';
  const sourceInfo = {
    source: 'FILE_UPLOAD',
    video_size: videoSize,
    chunk_size: videoSize,
    total_chunk_count: 1,
  };
  const body = inbox ? { source_info: sourceInfo } : {
    post_info: {
      title: String(title || '').slice(0, 2200),
      privacy_level: privacyLevel,
      disable_comment: Boolean(disableComment),
      disable_duet: Boolean(disableDuet),
      disable_stitch: Boolean(disableStitch),
    },
    source_info: sourceInfo,
  };
  return tiktokApiPost(
    inbox ? '/v2/post/publish/inbox/video/init/' : '/v2/post/publish/video/init/',
    accessToken,
    body
  );
}

async function uploadVideoBytes(uploadUrl, buffer, contentType) {
  let parsed;
  try { parsed = new URL(uploadUrl); } catch {
    const error = new Error('TikTok returned an invalid upload address.');
    error.code = 'TIKTOK_UPLOAD_URL_INVALID';
    throw error;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'open-upload.tiktokapis.com') {
    const error = new Error('TikTok returned an unexpected upload host. The media was not sent.');
    error.code = 'TIKTOK_UPLOAD_URL_INVALID';
    throw error;
  }
  await axios.put(uploadUrl, buffer, {
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(buffer.length),
      'Content-Range': 'bytes 0-' + (buffer.length - 1) + '/' + buffer.length,
    },
    timeout: 120000,
    maxRedirects: 0,
    maxBodyLength: 25 * 1024 * 1024,
    maxContentLength: 1024 * 1024,
  });
}

async function fetchPublishStatus(accessToken, publishId) {
  return tiktokApiPost('/v2/post/publish/status/fetch/', accessToken, { publish_id: publishId });
}

module.exports = {
  getConfig,
  stateSecret,
  buildAuthorizationUrl,
  encryptTokens,
  decryptAccessToken,
  decryptRefreshToken,
  exchangeCode,
  getUserProfile,
  refreshTokens,
  queryCreatorInfo,
  initializeVideoPost,
  uploadVideoBytes,
  fetchPublishStatus,
};
