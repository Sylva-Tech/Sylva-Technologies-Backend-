const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const mongoose = require('mongoose');
const User = require('../models/User');
const VerificationToken = require('../models/VerificationToken');
const sellerUpload = require('../middleware/sellerUpload');
const uploadBufferToCloudinary = require('../utils/uploadToCloudinary');
const cloudinary = require('../config/cloudinary');
const { checkPinById } = require('../services/kraPinCheckerService');
const { protect, getJwtAuthFailure } = require('../middleware/authMiddleware');

const {
  sendVerificationCodeAndLinkEmail,
  sendPasswordResetCodeAndLinkEmail,
} = require('../services/emailService');

const router = express.Router();

// Additional per-IP protection for password guessing and credential stuffing.
// This is stricter than the general /api/auth limiter configured in app.js.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many login attempts. Please wait 15 minutes before trying again.',
  },
});

const verifyTurnstile = require('../middleware/turnstileVerification');

// Validate Turnstile tokens before sensitive account actions. Payment callbacks
// are in orderRoutes and are intentionally not covered by this middleware.
router.use((req, res, next) => {
  const protectedPostPaths = new Set([
    '/register',
    '/login',
    '/forgot-password',
    '/verify-password-reset-code',
    '/reset-password',
  ]);

  if (req.method === 'POST' && protectedPostPaths.has(req.path)) {
    return verifyTurnstile(req, res, next);
  }

  return next();
});

/* ============================================================
 * CONFIGURATION
 * ============================================================ */

const PASSWORD_RESET_MINUTES = 10;
const PASSWORD_RESET_CODE_LENGTH = 6;

const getFrontendUrl = () => {
  return (
    process.env.FRONTEND_URL ||
    process.env.CLIENT_URL ||
    'https://sylvatechnologies.co.ke'
  ).replace(/\/$/, '');
};

const GOOGLE_STATE_COOKIE = 'sylva_google_state';
const GOOGLE_VERIFIER_COOKIE = 'sylva_google_verifier';
const GOOGLE_NONCE_COOKIE = 'sylva_google_nonce';
let googleSigningCertificates = null;
let googleCertificatesExpiresAt = 0;

const getGoogleRedirectUri = () => (
  process.env.GOOGLE_REDIRECT_URI ||
  'https://api.sylvatechnologies.co.ke/api/auth/google/callback'
);

const cookieValue = (req, name) => {
  const cookieHeader = String(req.headers.cookie || '');
  const item = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(name + '='));
  if (!item) return '';
  try { return decodeURIComponent(item.slice(name.length + 1)); } catch { return ''; }
};

const googleCookie = (name, value, maxAge = 600) =>
  name + '=' + encodeURIComponent(value) + '; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/google; Max-Age=' + maxAge;

const clearGoogleOAuthCookies = (res) => {
  const expire = (name) => name + '=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/google; Max-Age=0';
  res.setHeader('Set-Cookie', [expire(GOOGLE_STATE_COOKIE), expire(GOOGLE_VERIFIER_COOKIE), expire(GOOGLE_NONCE_COOKIE)]);
};

const getGoogleSigningCertificates = async () => {
  if (googleSigningCertificates && Date.now() < googleCertificatesExpiresAt) return googleSigningCertificates;
  const response = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!response.ok) throw new Error('Google signing certificates are temporarily unavailable.');
  const certificates = await response.json();
  const cacheControl = response.headers.get('cache-control') || '';
  const maxAge = Number(cacheControl.match(/max-age=(\d+)/i)?.[1] || 3600);
  googleSigningCertificates = certificates;
  googleCertificatesExpiresAt = Date.now() + Math.max(60, Math.min(maxAge, 86400)) * 1000;
  return certificates;
};

const verifyGoogleIdentityToken = async (idToken, expectedNonce) => {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('Google returned an invalid identity token.');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Google identity token uses an unsupported signature.');
  let certificates = await getGoogleSigningCertificates();
  let signingKey = Array.isArray(certificates.keys)
    ? certificates.keys.find((key) => key.kid === header.kid && key.alg === 'RS256' && key.use === 'sig')
    : null;
  if (!signingKey) {
    googleSigningCertificates = null;
    certificates = await getGoogleSigningCertificates();
    signingKey = Array.isArray(certificates.keys)
      ? certificates.keys.find((key) => key.kid === header.kid && key.alg === 'RS256' && key.use === 'sig')
      : null;
  }
  if (!signingKey) throw new Error('Google identity token signing key is not recognized.');

  const signedPayload = Buffer.from(parts[0] + '.' + parts[1]);
  const validSignature = crypto.verify(
    'RSA-SHA256',
    signedPayload,
    crypto.createPublicKey({ key: signingKey, format: 'jwk' }),
    Buffer.from(parts[2], 'base64url')
  );
  if (!validSignature) throw new Error('Google identity token signature is invalid.');

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const now = Math.floor(Date.now() / 1000);
  const audienceMatches = claims.aud === clientId || (Array.isArray(claims.aud) && claims.aud.includes(clientId));
  if (!audienceMatches ||
      !['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss) ||
      !Number.isFinite(claims.exp) || claims.exp <= now ||
      !Number.isFinite(claims.iat) || claims.iat > now + 60 ||
      claims.nonce !== expectedNonce ||
      claims.email_verified !== true ||
      typeof claims.email !== 'string' ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(claims.email)) {
    throw new Error('Google could not verify this sign-in. Please try again.');
  }
  return claims;
};

const googleLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, message: 'Too many Google sign-in attempts. Please wait and try again.' },
});


/* ============================================================
 * HELPERS
 * ============================================================ */

/**
 * Normalize email.
 */
const normalizeEmail = (email) => {
  return String(email || '')
    .trim()
    .toLowerCase();
};

/**
 * Create a secure random token.
 */
const generateSecureToken = () => {
  return crypto.randomBytes(32).toString('hex');
};

/**
 * Hash a token before storing it in MongoDB.
 */
const hashToken = (token) => {
  return crypto
    .createHash('sha256')
    .update(token)
    .digest('hex');
};

/**
 * Generate a six-digit password reset code.
 */
const generateResetCode = () => {
  return crypto
    .randomInt(0, 1000000)
    .toString()
    .padStart(PASSWORD_RESET_CODE_LENGTH, '0');
};

/**
 * Generate a six-digit email verification code.
 */
const generateVerificationCode = () => {
  return crypto
    .randomInt(0, 1000000)
    .toString()
    .padStart(6, '0');
};

/**
 * Create JWT.
 */
const createJwt = (user) => {
  const secret = process.env.JWT_SECRET;

  if (!secret) {
    throw new Error('JWT_SECRET is not configured.');
  }

  return jwt.sign(
    {
      id: user._id.toString(),
      role: user.role,
    },
    secret,
    {
      // Administrator sessions are deliberately short-lived. Customer/seller
      // sessions retain the configured lifetime for normal storefront use.
      expiresIn: user.role === 'admin'
        ? (process.env.ADMIN_JWT_EXPIRES_IN || '30m')
        : (process.env.JWT_EXPIRES_IN || '7d'),
    }
  );
};

/**
 * Remove sensitive fields before sending user data.
 */
const safeUser = (user) => {
  return {
    id: user._id,
    _id: user._id,
    name: user.name,
    email: user.email,
    phone: user.phone || '',
    idNumber: user.idNumber || '',
    bio: user.bio || '',
    profilePicture: user.profilePicture || '',
    role: user.role,
    sellerStatus: user.sellerStatus,
    accountStatus: user.accountStatus,
    storeStatus: user.storeStatus,
    isVerified: user.isVerified,
  };
};

/* ============================================================
 * GOOGLE OAUTH
 * GET /api/auth/google
 * GET /api/auth/google/callback
 * POST /api/auth/google/exchange
 * ============================================================ */

router.get('/google', googleLoginLimiter, (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return res.redirect(302, getFrontendUrl() + '/login?google_error=google_not_configured');
  }

  const state = crypto.randomBytes(32).toString('base64url');
  const nonce = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  res.setHeader('Set-Cookie', [
    googleCookie(GOOGLE_STATE_COOKIE, state),
    googleCookie(GOOGLE_VERIFIER_COOKIE, verifier),
    googleCookie(GOOGLE_NONCE_COOKIE, nonce),
  ]);

  const authorizationUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authorizationUrl.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: getGoogleRedirectUri(),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  return res.redirect(302, authorizationUrl.toString());
});

router.get('/google/callback', googleLoginLimiter, async (req, res) => {
  const fail = (reason = 'google_sign_in_failed') => {
    clearGoogleOAuthCookies(res);
    return res.redirect(302, getFrontendUrl() + '/login?google_error=' + encodeURIComponent(reason));
  };

  try {
    if (req.query?.error) return fail('google_sign_in_cancelled');
    const code = typeof req.query?.code === 'string' ? req.query.code : '';
    const returnedState = typeof req.query?.state === 'string' ? req.query.state : '';
    const expectedState = cookieValue(req, GOOGLE_STATE_COOKIE);
    const verifier = cookieValue(req, GOOGLE_VERIFIER_COOKIE);
    const nonce = cookieValue(req, GOOGLE_NONCE_COOKIE);
    if (!code || !returnedState || !expectedState || !verifier || !nonce ||
        returnedState.length !== expectedState.length ||
        !crypto.timingSafeEqual(Buffer.from(returnedState), Buffer.from(expectedState))) {
      return fail('google_state_invalid');
    }

    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID || '',
        client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
        redirect_uri: getGoogleRedirectUri(),
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }),
    });
    const tokenPayload = await tokenResponse.json();
    if (!tokenResponse.ok || !tokenPayload.id_token) {
      console.error('Google token exchange rejected:', tokenPayload.error || tokenResponse.status);
      return fail('google_token_exchange_failed');
    }

    const identity = await verifyGoogleIdentityToken(tokenPayload.id_token, nonce);
    const email = normalizeEmail(identity.email);
    let user = await User.findOne({ email });
    if (user?.accountDeleted) return fail('account_unavailable');

    if (!user) {
      user = await User.create({
        name: String(identity.name || identity.given_name || email.split('@')[0]).trim().slice(0, 100) || 'Sylva Customer',
        email,
        password: crypto.randomBytes(48).toString('base64url'),
        role: 'customer',
        sellerStatus: 'none',
        accountStatus: 'active',
        storeStatus: 'inactive',
        isVerified: true,
        verificationMethod: 'email',
        profilePicture: typeof identity.picture === 'string' ? identity.picture.slice(0, 1000) : '',
      });
    } else {
      if (['suspended', 'banned'].includes(user.accountStatus)) return fail('account_restricted');
      let changed = false;
      if (!user.isVerified) { user.isVerified = true; changed = true; }
      if (!user.profilePicture && typeof identity.picture === 'string') {
        user.profilePicture = identity.picture.slice(0, 1000);
        changed = true;
      }
      if (changed) await user.save();
    }

    await VerificationToken.deleteMany({ purpose: 'google-login', expiresAt: { $lt: new Date() } });

    const loginCode = crypto.randomBytes(32).toString('base64url');
    await VerificationToken.create({
      user: user._id,
      purpose: 'google-login',
      tokenHash: hashToken(loginCode),
      expiresAt: new Date(Date.now() + 2 * 60 * 1000),
      method: 'email',
    });

    clearGoogleOAuthCookies(res);
    return res.redirect(302, getFrontendUrl() + '/login?google_code=' + encodeURIComponent(loginCode));
  } catch (error) {
    console.error('Google OAuth callback failed:', error.message);
    return fail('google_sign_in_failed');
  }
});

router.post('/google/exchange', googleLoginLimiter, async (req, res) => {
  try {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!/^[A-Za-z0-9_-]{40,100}$/.test(code)) {
      return res.status(400).json({ success: false, message: 'Google sign-in session is invalid. Please try again.' });
    }

    const ticket = await VerificationToken.findOneAndDelete({
      purpose: 'google-login',
      tokenHash: hashToken(code),
    });
    if (!ticket || ticket.expiresAt <= new Date()) {
      return res.status(401).json({ success: false, message: 'Google sign-in session has expired. Please sign in again.' });
    }

    const user = await User.findById(ticket.user);
    if (!user || user.accountDeleted || !user.isVerified || ['suspended', 'banned'].includes(user.accountStatus)) {
      return res.status(403).json({ success: false, message: 'This Sylva account cannot sign in at the moment.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Google sign-in successful.',
      token: createJwt(user),
      user: safeUser(user),
    });
  } catch (error) {
    console.error('Google sign-in exchange failed:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to complete Google sign-in. Please try again.' });
  }
});

/* ============================================================
 * REGISTER
 * POST /api/auth/register
 * ============================================================ */

/*
 * KRA PIN CHECKER BY ID
 * POST /api/auth/kra/pin-checker-by-id
 * Consumer credentials stay server-side; never accept them from the browser.
 */
router.post('/kra/pin-checker-by-id', async (req, res) => {
  try {
    const result = await checkPinById({
      taxpayerType: req.body?.TaxpayerType,
      taxpayerID: req.body?.TaxpayerID,
      expectedPin: req.body?.expectedPin,
    });

    return res.json({
      success: true,
      verified: result.verified,
      pinMatches: result.pinMatches,
      taxpayerName: result.taxpayerName,
      message: result.pinMatches
        ? 'KRA confirmed that the supplied ID and PIN match.'
        : 'KRA found the ID, but the returned PIN does not match the PIN entered.',
    });
  } catch (error) {
    return res.status(error.statusCode || 503).json({
      success: false,
      verified: false,
      message: error.message || 'KRA PIN Checker is temporarily unavailable.',
    });
  }
});

/*
 * SELLER REGISTRATION
 * Requires typed ID/KRA PIN details and matching private document uploads.
 */

/*
 * EXISTING CUSTOMER — APPLY TO BECOME A SELLER
 * Keeps the existing account and wallet; no second account/password is created.
 */
router.post(
  '/seller/apply',
  protect,
  sellerUpload.fields([
    { name: 'idFront', maxCount: 1 },
    { name: 'idBack', maxCount: 1 },
    { name: 'taxDocument', maxCount: 1 },
    { name: 'kraPin', maxCount: 1 },
  ]),
  async (req, res) => {
    const uploadedDocuments = [];
    try {
      const currentUser = await User.findById(req.user._id);
      if (!currentUser) return res.status(404).json({ success: false, message: 'Your account could not be found. Please sign in again.' });
      if (currentUser.role === 'admin') return res.status(403).json({ success: false, message: 'Administrator accounts cannot apply for seller access.' });
      if (currentUser.sellerStatus === 'pending') return res.status(409).json({ success: false, message: 'Your seller application is already awaiting review.' });
      if (currentUser.sellerStatus === 'approved' && currentUser.role === 'seller') return res.status(409).json({ success: false, message: 'Your seller account is already approved.' });

      const name = String(req.body?.officialName || currentUser.name || '').trim();
      const country = String(req.body?.country || '').trim().toUpperCase();
      const phone = String(req.body?.mpesaPhone || currentUser.phone || '').trim().replace(/\s+/g, '');
      const storeName = String(req.body?.storeName || '').trim();
      const storeProfile = String(req.body?.storeProfile || '').trim();
      const idType = String(req.body?.idType || '').trim();
      const idNumber = String(req.body?.idNumber || '').trim();
      const taxIdentifier = String(req.body?.taxIdentifier || req.body?.kraPinNumber || '').trim().toUpperCase();
      const privacyAccepted = String(req.body?.privacyPolicyAccepted) === 'true';
      const termsAccepted = String(req.body?.termsAndConditionsAccepted) === 'true';
      const files = req.files || {};
      const idFront = files.idFront?.[0];
      const idBack = files.idBack?.[0];
      const taxDocumentFile = files.taxDocument?.[0] || files.kraPin?.[0];

      if (!name || !country || !phone || !storeName || !storeProfile || !idType || !idNumber || !taxIdentifier) {
        return res.status(400).json({ success: false, message: 'Complete all required country, store, ID and tax identification fields.' });
      }
      if (!AFRICAN_COUNTRY_CODES.has(country)) return res.status(400).json({ success: false, message: 'Select a supported African country.' });
      if (!/^\+[1-9]\d{7,14}$/.test(phone)) return res.status(400).json({ success: false, message: 'Enter a valid international mobile number including the + country calling code.' });
      if (!['national_id', 'passport', 'military_id', 'other'].includes(idType)) return res.status(400).json({ success: false, message: 'Select a valid identification document type.' });
      if (idNumber.replace(/\s+/g, '').length < 5 || idNumber.length > 50) return res.status(400).json({ success: false, message: 'Enter a valid ID or passport number.' });
      if (country === 'KE' && !/^[A-Z]\d{9}[A-Z]$/.test(taxIdentifier)) return res.status(400).json({ success: false, message: 'Enter a valid Kenyan KRA PIN number, for example A123456789B.' });
      if (country !== 'KE' && (taxIdentifier.length < 3 || taxIdentifier.length > 50)) return res.status(400).json({ success: false, message: 'Enter the tax identifier issued by your country.' });
      if (storeName.length < 2 || storeName.length > 100 || storeProfile.length < 20 || storeProfile.length > 1000) return res.status(400).json({ success: false, message: 'Enter a store name and description between 20 and 1000 characters.' });
      if (!privacyAccepted || !termsAccepted) return res.status(400).json({ success: false, message: 'Accept the Seller Privacy Notice and Seller Terms & Conditions to continue.' });
      if (!idFront || !idBack || !taxDocumentFile) return res.status(400).json({ success: false, message: 'Upload the front and back of your ID and your country-issued tax document.' });

      const normalizedIdNumber = idNumber.replace(/\s+/g, '').toUpperCase();
      const normalizedTaxIdentifier = taxIdentifier.replace(/\s+/g, '').toUpperCase();
      const duplicateIdentity = await User.findOne({
        _id: { $ne: currentUser._id },
        $or: [
          { 'sellerProfile.idNumber': normalizedIdNumber },
          { 'sellerProfile.taxIdentifier': normalizedTaxIdentifier },
          ...(country === 'KE' ? [{ 'sellerProfile.kraPin': normalizedTaxIdentifier }] : []),
        ],
      }).select('_id');
      if (duplicateIdentity) return res.status(409).json({ success: false, message: 'These ID or tax identification details are already associated with another seller application/store.' });

      const [frontUpload, backUpload, taxUpload] = await Promise.all([
        uploadBufferToCloudinary(idFront.buffer),
        uploadBufferToCloudinary(idBack.buffer),
        uploadBufferToCloudinary(taxDocumentFile.buffer),
      ]);
      uploadedDocuments.push(frontUpload, backUpload, taxUpload);

      const now = new Date();
      currentUser.name = name;
      currentUser.phone = phone;
      currentUser.role = 'seller';
      currentUser.sellerStatus = 'pending';
      currentUser.accountStatus = currentUser.accountStatus || 'active';
      currentUser.storeStatus = 'inactive';
      currentUser.consent = {
        ...(currentUser.consent?.toObject ? currentUser.consent.toObject() : currentUser.consent || {}),
        privacyPolicy: true,
        termsAndConditions: true,
        informationAccuracy: true,
        acceptedAt: now,
      };
      currentUser.sellerProfile = {
        ...(currentUser.sellerProfile?.toObject ? currentUser.sellerProfile.toObject() : currentUser.sellerProfile || {}),
        officialName: name,
        country,
        identityVerificationStatus: 'pending',
        identityVerificationProvider: 'manual_review',
        idType,
        idNumber: normalizedIdNumber,
        idFrontDocument: frontUpload.public_id,
        idBackDocument: backUpload.public_id,
        storeName,
        storeProfile,
        storeEmail: currentUser.email,
        storePhone: phone,
        mpesaPhone: phone,
        kraPin: country === 'KE' ? normalizedTaxIdentifier : '',
        taxIdentifier: normalizedTaxIdentifier,
        taxDocument: taxUpload.public_id,
        kraPinDocument: taxUpload.public_id,
        applicationDate: now,
      };
      await currentUser.save();

      return res.status(201).json({
        success: true,
        message: 'Your seller application has been submitted using your existing Sylva account. Your customer account and wallet are retained. Seller features will unlock after administrator approval.',
        user: safeUser(currentUser),
      });
    } catch (error) {
      await Promise.allSettled(uploadedDocuments.map((document) =>
        cloudinary.uploader.destroy(document.public_id, {
          resource_type: document.resource_type || 'image',
          type: 'authenticated',
        })
      ));
      console.error('Existing customer seller application error:', error.message);
      return res.status(500).json({ success: false, message: 'Unable to submit your seller application. Please try again.' });
    }
  }
);

router.post(
  '/seller/register',
  sellerUpload.fields([
    { name: 'idFront', maxCount: 1 },
    { name: 'idBack', maxCount: 1 },
    { name: 'taxDocument', maxCount: 1 },
    { name: 'kraPin', maxCount: 1 }, // backward compatibility for older clients
  ]),
  verifyTurnstile,
  async (req, res) => {
    const uploadedDocuments = [];
    let createdUser = null;

    try {
      const name = String(req.body?.officialName || '').trim();
      const email = normalizeEmail(req.body?.email);
      const phone = String(req.body?.mpesaPhone || '').trim().replace(/\s+/g, '');
      const country = String(req.body?.country || '').trim().toUpperCase();
      const password = String(req.body?.password || '');
      const confirmPassword = String(req.body?.confirmPassword || '');
      const storeName = String(req.body?.storeName || '').trim();
      const storeProfile = String(req.body?.storeProfile || '').trim();
      const idType = String(req.body?.idType || '').trim();
      const taxpayerType = String(req.body?.taxpayerType || '').trim().toUpperCase();
      const idNumber = String(req.body?.idNumber || '').trim();
      const taxIdentifier = String(req.body?.taxIdentifier || req.body?.kraPinNumber || '').trim().toUpperCase();
      const privacyAccepted = String(req.body?.privacyPolicyAccepted) === 'true';
      const termsAccepted = String(req.body?.termsAndConditionsAccepted) === 'true';
      const files = req.files || {};
      const idFront = files.idFront?.[0];
      const idBack = files.idBack?.[0];
      const taxDocumentFile = files.taxDocument?.[0] || files.kraPin?.[0];

      if (!name || name.length < 2 || !email || !phone || !country || !password || !storeName || !storeProfile || !idType || !idNumber || !taxIdentifier) {
        return res.status(400).json({ success: false, message: 'Complete all required account, country, store, ID and tax identification fields.' });
      }
      if (!AFRICAN_COUNTRY_CODES.has(country)) {
        return res.status(400).json({ success: false, message: 'Select a supported African country.' });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, message: 'Enter a valid email address.' });
      }
      if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
        return res.status(400).json({ success: false, message: 'Enter a valid international mobile number including the + country calling code.' });
      }
      if (password.length < 6 || password !== confirmPassword) {
        return res.status(400).json({ success: false, message: 'Use a password of at least 6 characters and confirm it correctly.' });
      }
      if (!['national_id', 'passport', 'military_id', 'other'].includes(idType)) {
        return res.status(400).json({ success: false, message: 'Select a valid identification document type.' });
      }
      if (idNumber.length < 5 || idNumber.length > 50) {
        return res.status(400).json({ success: false, message: 'Enter a valid ID or passport number.' });
      }
      if (country === 'KE' && !/^[A-Z]\d{9}[A-Z]$/.test(taxIdentifier)) {
        return res.status(400).json({ success: false, message: 'Enter a valid KRA PIN number, for example A123456789B.' });
      }
      if (country !== 'KE' && (taxIdentifier.length < 3 || taxIdentifier.length > 50)) {
        return res.status(400).json({ success: false, message: 'Enter the tax identifier issued by your country (3–50 characters).' });
      }
      if (storeName.length < 2 || storeName.length > 100 || storeProfile.length < 20 || storeProfile.length > 1000) {
        return res.status(400).json({ success: false, message: 'Enter a store name and a store description between 20 and 1000 characters.' });
      }
      if (!privacyAccepted || !termsAccepted) {
        return res.status(400).json({ success: false, message: 'Accept the Privacy Policy and Terms & Conditions to continue.' });
      }
      if (!idFront || !idBack || !taxDocumentFile) {
        return res.status(400).json({ success: false, message: 'Upload the front and back of your ID and your country-issued tax document.' });
      }

      const existingUser = await User.findOne({ email });
      if (existingUser) {
        return res.status(409).json({ success: false, message: 'An account with this email already exists.' });
      }

      const [frontUpload, backUpload, taxUpload] = await Promise.all([
        uploadBufferToCloudinary(idFront.buffer),
        uploadBufferToCloudinary(idBack.buffer),
        uploadBufferToCloudinary(taxDocumentFile.buffer),
      ]);
      uploadedDocuments.push(frontUpload, backUpload, taxUpload);

      const now = new Date();
      createdUser = await User.create({
        name,
        email,
        phone,
        password,
        role: 'seller',
        sellerStatus: 'pending',
        accountStatus: 'active',
        storeStatus: 'inactive',
        isVerified: false,
        consent: {
          privacyPolicy: true,
          termsAndConditions: true,
          informationAccuracy: true,
          acceptedAt: now,
        },
        sellerProfile: {
          officialName: name,
          country,
          identityVerificationStatus: 'pending',
          identityVerificationProvider: 'manual_review',
          idType,
          idNumber: normalizedIdNumber,
          idFrontDocument: frontUpload.public_id,
          idBackDocument: backUpload.public_id,
          storeName,
          storeProfile,
          storeEmail: email,
          storePhone: phone,
          mpesaPhone: phone,
          kraPin: country === 'KE' ? taxIdentifier : '',
          taxIdentifier,
          taxDocument: taxUpload.public_id,
          kraPinDocument: taxUpload.public_id,
          applicationDate: now,
        },
      });

      const rawVerificationToken = generateSecureToken();
      const verificationCode = generateVerificationCode();
      const verificationExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

      await VerificationToken.deleteMany({ user: createdUser._id, purpose: 'verification' });
      await VerificationToken.deleteMany({ user: createdUser._id, purpose: 'verification-code' });
      await VerificationToken.create({
        user: createdUser._id,
        purpose: 'verification',
        tokenHash: hashToken(rawVerificationToken),
        expiresAt: verificationExpiresAt,
        method: 'email',
      });
      await VerificationToken.create({
        user: createdUser._id,
        purpose: 'verification-code',
        tokenHash: hashToken(verificationCode),
        expiresAt: verificationExpiresAt,
        method: 'email',
      });

      const verifyLink = `${getFrontendUrl()}/verify-email?token=${encodeURIComponent(rawVerificationToken)}&email=${encodeURIComponent(email)}`;
      let emailSent = true;
      try {
        const result = await sendVerificationCodeAndLinkEmail({
          to: email,
          name,
          otp: verificationCode,
          verifyLink,
          expiresInMinutes: 24 * 60,
        });
        emailSent = result?.success !== false;
      } catch (emailError) {
        emailSent = false;
        console.error('Seller verification email error:', emailError.message);
      }

      return res.status(201).json({
        success: true,
        message: emailSent
          ? 'Seller application submitted. Verify your email, then wait for administrator approval.'
          : 'Seller application submitted, but the verification email could not be sent. Use the resend verification option on the login page.',
        emailSent,
        user: safeUser(createdUser),
      });
    } catch (error) {
      if (createdUser?._id) {
        await Promise.allSettled([
          VerificationToken.deleteMany({ user: createdUser._id }),
          User.findByIdAndDelete(createdUser._id),
        ]);
      }
      await Promise.allSettled(
        uploadedDocuments.map((document) =>
          cloudinary.uploader.destroy(document.public_id, {
            resource_type: document.resource_type || 'image',
            type: 'authenticated',
          })
        )
      );

      if (error.code === 11000) {
        return res.status(409).json({ success: false, message: 'An account with this email already exists.' });
      }
      console.error('Seller registration error:', error.message);
      return res.status(500).json({ success: false, message: 'Unable to submit the seller application. Please try again.' });
    }
  }
);

router.post('/register', async (req, res) => {
  try {
    const {
      name,
      email,
      phone,
      idNumber,
      password,
      confirmPassword,
    } = req.body;

    if (
      typeof name !== 'string' ||
      typeof email !== 'string' ||
      typeof phone !== 'string' ||
      typeof idNumber !== 'string' ||
      typeof password !== 'string'
    ) {
      return res.status(400).json({
        success: false,
        message: 'Enter valid text values for all required account fields.',
      });
    }

    const normalizedEmail = normalizeEmail(email);
    const normalizedIdNumber = idNumber.trim();

    if (
      !name.trim() ||
      name.length > 120 ||
      !normalizedEmail ||
      normalizedEmail.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) ||
      !phone.trim() ||
      !normalizedIdNumber ||
      !password ||
      password.length > 1024
    ) {
      return res.status(400).json({
        message: 'Name, email, phone, government ID number and password are required.',
      });
    }

    if (normalizedIdNumber.length < 5 || normalizedIdNumber.length > 50) {
      return res.status(400).json({
        message: 'ID number must be between 5 and 50 characters.',
      });
    }

    if (
      confirmPassword !== undefined &&
      password !== confirmPassword
    ) {
      return res.status(400).json({
        message: 'Passwords do not match.',
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        message: 'Password must be at least 6 characters.',
      });
    }

    const existingUser = await User.findOne({
      email: normalizedEmail,
    });

    if (existingUser) {
      return res.status(409).json({
        message:
          'An account with this email already exists.',
      });
    }

    const duplicateId = await User.findOne({ idNumber: normalizedIdNumber }).select('_id');
    if (duplicateId) {
      return res.status(409).json({ message: 'An account with this ID number already exists.' });
    }

    const user = await User.create({
      name: String(name).trim(),
      email: normalizedEmail,
      phone: String(phone).trim(),
      idNumber: normalizedIdNumber,
      password,
      role: 'customer',
      sellerStatus: 'none',
      accountStatus: 'active',
      storeStatus: 'inactive',
      isVerified: false,
    });

    const rawVerificationToken =
      generateSecureToken();

    const verificationTokenHash =
      hashToken(rawVerificationToken);

    const verificationCode =
      generateVerificationCode();

    const verificationCodeHash =
      hashToken(verificationCode);

    const verificationExpiresAt = new Date(
      Date.now() + 24 * 60 * 60 * 1000
    );

    /*
     * Remove previous verification credentials.
     *
     * These are intentionally separate deleteMany()
     * operations to avoid the Render/Mongoose CastError
     * encountered with $in on the purpose field.
     */
    await VerificationToken.deleteMany({
      user: user._id,
      purpose: 'verification',
    });

    await VerificationToken.deleteMany({
      user: user._id,
      purpose: 'verification-code',
    });

    /*
     * Store verification link token.
     */
    await VerificationToken.create({
      user: user._id,
      purpose: 'verification',
      tokenHash: verificationTokenHash,
      expiresAt: verificationExpiresAt,
      method: 'email',
    });
    /*
     * Store verification code.
     */
    await VerificationToken.create({
      user: user._id,
      purpose: 'verification-code',
      tokenHash: verificationCodeHash,
      expiresAt: verificationExpiresAt,
      method: 'email',
    });

    const verifyLink =
      `${getFrontendUrl()}/verify-email` +
      `?token=${encodeURIComponent(rawVerificationToken)}` +
      `&email=${encodeURIComponent(normalizedEmail)}`;

    const verificationEmailResult = await sendVerificationCodeAndLinkEmail({
      to: normalizedEmail,
      name: user.name,
      otp: verificationCode,
      verifyLink,
      expiresInMinutes: 24 * 60,
    });
    if (!verificationEmailResult?.success) {
      return res.status(503).json({
        success: false,
        emailSent: false,
        message: 'Your account was created, but the verification email could not be delivered. Use Resend verification on this page before signing in.',
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Verification code and link have been sent to your email. Please check your inbox and verify your account before continuing.',
      emailSent: true,
      user: safeUser(user),
    });
  } catch (error) {
    console.error('Register error:', error);

    return res.status(500).json({
      message:
        'Unable to create your account right now.',
    });
  }
});

/* ============================================================
 * RESEND EMAIL VERIFICATION CODE
 *
 * POST /api/auth/resend-verification-code
 * ============================================================ */

router.post(
  '/resend-verification-code',
  async (req, res) => {
    let verificationCode = null;

    try {
      const { email } = req.body;

      const normalizedEmail =
        normalizeEmail(email);

      if (!normalizedEmail) {
        return res.status(400).json({
          message: 'Email is required.',
        });
      }

      const user = await User.findOne({
        email: normalizedEmail,
      });

      if (!user) {
        return res.status(404).json({
          message: 'User account not found.',
        });
      }

      if (user.isVerified) {
        return res.status(200).json({
          message: 'Your account is already verified.',
        });
      }

      const rawVerificationToken =
        generateSecureToken();

      const verificationTokenHash =
        hashToken(rawVerificationToken);

      verificationCode =
        generateVerificationCode();

      const verificationCodeHash =
        hashToken(verificationCode);

      const verificationExpiresAt = new Date(
        Date.now() + 24 * 60 * 60 * 1000
      );

      /*
       * Remove old verification link token.
       *
       * IMPORTANT:
       * Do not change these back to:
       *
       * purpose: {
       *   $in: ['verification', 'verification-code']
       * }
       *
       * because that was producing the Render CastError.
       */
      await VerificationToken.deleteMany({
        user: user._id,
        purpose: 'verification',
      });

      /*
       * Remove old verification code token.
       */
      await VerificationToken.deleteMany({
        user: user._id,
        purpose: 'verification-code',
      });

      /*
       * Create new verification link token.
       */
      await VerificationToken.create({
        user: user._id,
        purpose: 'verification',
        tokenHash: verificationTokenHash,
        expiresAt: verificationExpiresAt,
        method: 'email',
      });

      /*
       * Create new verification code token.
       */
      await VerificationToken.create({
        user: user._id,
        purpose: 'verification-code',
        tokenHash: verificationCodeHash,
        expiresAt: verificationExpiresAt,
        method: 'email',
      });

      const verifyLink =
        `${getFrontendUrl()}/verify-email` +
        `?token=${encodeURIComponent(rawVerificationToken)}` +
        `&email=${encodeURIComponent(normalizedEmail)}`;

      const emailResult =
        await sendVerificationCodeAndLinkEmail({
          to: normalizedEmail,
          name: user.name,
          otp: verificationCode,
          verifyLink,
          expiresInMinutes: 24 * 60,
        });

      const emailSent =
        emailResult?.success !== false;

      return res.status(200).json({
        message: emailSent
          ? 'Verification code sent successfully.'
          : 'The verification email could not be sent right now. Please try again in a moment.',
        emailSent,
      });
    } catch (error) {
      console.error(
        'Resend verification code error:',
        error
      );

      return res.status(200).json({
        message:
          'The verification email could not be sent right now. Please try again in a moment.',
        emailSent: false,
      });
    }
  }
);

/* ============================================================
 * LOGIN
 * POST /api/auth/login
 * ============================================================ */

router.post('/login', loginLimiter, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body
      : {};
    const { email, password } = body;

    // Accept only scalar strings. Never allow attacker-controlled objects or
    // MongoDB operators such as {$ne: null} to reach database query filters.
    if (typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Enter a valid email address and password.',
      });
    }

    const normalizedEmail = normalizeEmail(email);

    if (
      !normalizedEmail ||
      normalizedEmail.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) ||
      password.length === 0 ||
      password.length > 1024
    ) {
      return res.status(400).json({
        success: false,
        message: 'Enter a valid email address and password.',
      });
    }

    // Query by a validated string only; do not spread request body into filters.
    const user = await User.findOne({ email: normalizedEmail });

    if (!user || user.accountDeleted) {
      return res.status(401).json({
        message: 'Invalid email or password.',
      });
    }

    /*
     * Check account lock.
     */
    if (user.isLocked()) {
      return res.status(423).json({
        message:
          'Your account is temporarily locked. Please try again later.',
      });
    }

    const passwordMatches =
      await user.matchPassword(password);

    if (!passwordMatches) {
      user.loginAttempts =
        (user.loginAttempts || 0) + 1;

      /*
       * Lock after 5 failed attempts.
       */
      if (user.loginAttempts >= 5) {
        user.lockUntil =
          new Date(
            Date.now() + 15 * 60 * 1000
          );

        user.loginAttempts = 0;
      }

      await user.save();

      return res.status(401).json({
        message:
          'Invalid email or password.',
      });
    }

    if (!user.isVerified) {
      return res.status(403).json({
        success: false,
        requiresEmailVerification: true,
        email: normalizedEmail,
        message: 'Please verify your email address before signing in. You can request a new verification email below.',
      });
    }

    /*
     * Successful login.
     */
    user.loginAttempts = 0;
    user.lockUntil = null;

    await user.save();

    return res.status(200).json({
      message: 'Login successful.',
      token: createJwt(user),
      user: safeUser(user),
    });
  } catch (error) {
    console.error(
      'Login error:',
      error
    );

    return res.status(500).json({
      message:
        'Unable to login right now.',
    });
  }
});

/* ============================================================
 * FORGOT PASSWORD
 *
 * POST /api/auth/forgot-password
 *
 * Sends:
 * - 6-digit code
 * - secure reset link
 * ============================================================ */

router.post(
  '/forgot-password',
  async (req, res) => {
    try {
      const {
        email,
      } = req.body;

      // Harden input: email must be a string to avoid NoSQL injection
      if (typeof email !== 'string') {
        return res.status(400).json({
          message: 'Email must be a string.',
        });
      }

      const normalizedEmail =
        normalizeEmail(email);

      if (!normalizedEmail) {
        return res.status(400).json({
          message: 'Email is required.',
        });
      }

      const user =
        await User.findOne({
          email: normalizedEmail,
        });

      /*
       * Do not reveal whether an email exists.
       */
      if (!user) {
        return res.status(200).json({
          message:
            'If an account exists for that email, a password reset code has been sent.',
        });
      }

      /*
       * Remove old password-reset tokens.
       */
      await VerificationToken.deleteMany({
        user: user._id,
        purpose: 'password-reset',
      });

      await VerificationToken.deleteMany({
        user: user._id,
        purpose: 'password-reset-code',
      });

      await VerificationToken.deleteMany({
        user: user._id,
        purpose: 'password-reset-verified',
      });

      /*
       * Generate secure link token.
       */
      const resetToken =
        generateSecureToken();

      const resetTokenHash =
        hashToken(resetToken);

      /*
       * Generate six-digit code.
       */
      const resetCode =
        generateResetCode();

      const resetCodeHash =
        hashToken(resetCode);

      const expiresAt =
        new Date(
          Date.now() +
            PASSWORD_RESET_MINUTES *
              60 *
              1000
        );

      /*
       * Store the reset CODE.
       */
      await VerificationToken.create({
        user: user._id,
        purpose: 'password-reset-code',
        tokenHash: resetCodeHash,
        expiresAt,
        attempts: 0,
        maxAttempts: 5,
        method: 'email',
      });

      /*
       * Store the secure LINK token.
       */
      await VerificationToken.create({
        user: user._id,
        purpose: 'password-reset',
        tokenHash: resetTokenHash,
        expiresAt,
        attempts: 0,
        maxAttempts: 5,
        method: 'email',
      });

      /*
       * Link sent in email.
       */
      const resetLink =
        `${getFrontendUrl()}/reset-password` +
        `?token=${encodeURIComponent(resetToken)}` +
        `&email=${encodeURIComponent(normalizedEmail)}`;

      await sendPasswordResetCodeAndLinkEmail({
        to: normalizedEmail,
        name: user.name,
        resetCode,
        resetLink,
        expiresInMinutes:
          PASSWORD_RESET_MINUTES,
      });

      return res.status(200).json({
        message:
          'If an account exists for that email, a password reset code has been sent.',
      });
    } catch (error) {
      console.error(
        'Forgot password error:',
        error
      );

      return res.status(500).json({
        message:
          'Unable to send the password reset code right now.',
      });
    }
  }
);

/* ============================================================
 * VERIFY PASSWORD RESET CODE
 *
 * POST /api/auth/verify-password-reset-code
 *
 * Frontend sends:
 * {
 *   email,
 *   code,
 *   token
 * }
 *
 * Returns:
 * {
 *   message,
 *   resetToken
 * }
 * ============================================================ */

router.post(
  '/verify-password-reset-code',
  async (req, res) => {
    try {
      const {
        email,
        code,
        token: linkToken,
      } = req.body;

      // Harden input types
      if (typeof email !== 'string') {
        return res.status(400).json({
          message: 'Email must be a string.',
        });
      }

      if (typeof code !== 'string') {
        return res.status(400).json({
          message: 'Reset code must be a string.',
        });
      }

      const normalizedEmail =
        normalizeEmail(email);

      const normalizedCode =
        String(code || '').trim();

      if (!normalizedEmail) {
        return res.status(400).json({
          message: 'Email is required.',
        });
      }

      if (
        !/^\d{6}$/.test(
          normalizedCode
        )
      ) {
        return res.status(400).json({
          message:
            'Please enter a valid 6-digit reset code.',
        });
      }

      const user =
        await User.findOne({
          email: normalizedEmail,
        });

      if (!user) {
        return res.status(400).json({
          message:
            'Invalid or expired reset code.',
        });
      }

      /*
       * IMPORTANT:
       *
       * We intentionally DO NOT use:
       *
       * expiresAt: { $gt: new Date() }
       *
       * because that was causing your Render
       * CastError.
       */
      const codeHash =
        hashToken(normalizedCode);

      const verificationToken =
        await VerificationToken.findOne({
          user: user._id,
          purpose:
            'password-reset-code',
          tokenHash: codeHash,
        });

      if (!verificationToken) {
        return res.status(400).json({
          message:
            'Invalid or expired reset code.',
        });
      }

      /*
       * Check whether it has already been used.
       */
      if (verificationToken.usedAt) {
        return res.status(400).json({
          message:
            'This reset code has already been used.',
        });
      }

      /*
       * Check expiry in JavaScript.
       */
      if (
        !verificationToken.expiresAt ||
        verificationToken.expiresAt <=
          new Date()
      ) {
        return res.status(400).json({
          message:
            'This reset code has expired.',
        });
      }

      /*
       * Check attempts.
       */
      if (
        verificationToken.attempts >=
        verificationToken.maxAttempts
      ) {
        return res.status(429).json({
          message:
            'Too many attempts. Please request a new reset code.',
        });
      }

      /*
       * Mark code as used.
       */
      verificationToken.usedAt =
        new Date();

      await verificationToken.save();

      /*
       * Create a NEW short-lived verified reset token.
       */
      const verifiedResetToken =
        generateSecureToken();

      const verifiedResetTokenHash =
        hashToken(
          verifiedResetToken
        );

      const verifiedExpiresAt =
        new Date(
          Date.now() +
            15 * 60 * 1000
        );

      await VerificationToken.deleteMany({
        user: user._id,
        purpose:
          'password-reset-verified',
      });

      await VerificationToken.create({
        user: user._id,
        purpose:
          'password-reset-verified',
        tokenHash:
          verifiedResetTokenHash,
        expiresAt:
          verifiedExpiresAt,
        attempts: 0,
        maxAttempts: 5,
        method: 'email',
      });

      /*
       * If the user arrived through the secure
       * email link, validate it as well.
       */
      if (linkToken) {
        const linkHash =
          hashToken(
            String(linkToken)
          );

        const linkTokenRecord =
          await VerificationToken.findOne({
            user: user._id,
            purpose:
              'password-reset',
            tokenHash: linkHash,
          });

        if (linkTokenRecord) {
          if (
            linkTokenRecord.usedAt
          ) {
            return res.status(400).json({
              message:
                'This reset link has already been used.',
            });
          }

          if (
            !linkTokenRecord.expiresAt ||
            linkTokenRecord.expiresAt <=
              new Date()
          ) {
            return res.status(400).json({
              message:
                'This reset link has expired.',
            });
          }

          linkTokenRecord.usedAt =
            new Date();

          await linkTokenRecord.save();
        }
      }

      return res.status(200).json({
        message:
          'Reset code verified successfully.',
        resetToken:
          verifiedResetToken,
      });
    } catch (error) {
      console.error(
        'Verify password reset code error:',
        error
      );

      return res.status(500).json({
        message:
          'Unable to verify the reset code right now.',
      });
    }
  }
);

/* ============================================================
 * RESET PASSWORD
 *
 * POST /api/auth/reset-password
 *
 * Frontend sends:
 * {
 *   token,
 *   password,
 *   confirmPassword
 * }
 * ============================================================ */

router.post(
  '/reset-password',
  async (req, res) => {
    try {
      const {
        token,
        password,
        confirmPassword,
      } = req.body;

      if (!token) {
        return res.status(400).json({
          message:
            'Password reset token is required.',
        });
      }

      if (typeof token !== 'string') {
        return res.status(400).json({
          message: 'Password reset token must be a string.',
        });
      }

      if (!password) {
        return res.status(400).json({
          message:
            'New password is required.',
        });
      }

      if (password.length < 6) {
        return res.status(400).json({
          message:
            'Password must be at least 6 characters.',
        });
      }

      if (
        confirmPassword !== undefined &&
        password !== confirmPassword
      ) {
        return res.status(400).json({
          message:
            'Passwords do not match.',
        });
      }

      const tokenHash =
        hashToken(
          String(token)
        );

      const verificationToken =
        await VerificationToken.findOne({
          purpose:
            'password-reset-verified',
          tokenHash,
        });

      if (!verificationToken) {
        return res.status(400).json({
          message:
            'Invalid or expired password reset token.',
        });
      }

      if (verificationToken.usedAt) {
        return res.status(400).json({
          message:
            'This password reset token has already been used.',
        });
      }

      /*
       * Again, check Date in JavaScript.
       */
      if (
        !verificationToken.expiresAt ||
        verificationToken.expiresAt <=
          new Date()
      ) {
        return res.status(400).json({
          message:
            'This password reset token has expired.',
        });
      }

      const user =
        await User.findById(
          verificationToken.user
        );

      if (!user) {
        return res.status(404).json({
          message:
            'User account could not be found.',
        });
      }

      /*
       * Assign the new password.
       *
       * User.js contains a pre-save hook that
       * automatically bcrypt-hashes the password.
       */
      user.password =
        password;

      /*
       * Reset login security counters.
       */
      user.loginAttempts = 0;
      user.lockUntil = null;

      await user.save();

      /*
       * Invalidate the reset token.
       */
      verificationToken.usedAt =
        new Date();

      await verificationToken.save();

      /*
       * Remove remaining reset credentials.
       */
      await VerificationToken.deleteMany({
        user: user._id,
        purpose: mongoose.trusted({
          $in: [
            'password-reset',
            'password-reset-code',
          ],
        }),
      });

      return res.status(200).json({
        message:
          'Password reset successfully. You can now log in with your new password.',
      });
    } catch (error) {
      console.error(
        'Reset password error:',
        error
      );

      return res.status(500).json({
        message:
          'Unable to reset your password right now.',
      });
    }
  }
);

/* ============================================================
 * VERIFY EMAIL
 *
 * GET /api/auth/verify-email
 * ============================================================ */

router.get(
  '/verify-email',
  async (req, res) => {
    try {
      const {
        token,
        email,
      } = req.query;

      const normalizedEmail =
        normalizeEmail(email);

      if (!token || !normalizedEmail) {
        return res.status(400).json({
          message:
            'Verification token and email are required.',
        });
      }

      const user =
        await User.findOne({
          email: normalizedEmail,
        });

      if (!user) {
        return res.status(404).json({
          message:
            'User account not found.',
        });
      }

      const tokenHash =
        hashToken(
          String(token)
        );

      const verificationToken =
        await VerificationToken.findOne({
          user: user._id,
          purpose:
            'verification',
          tokenHash,
        });

      if (!verificationToken) {
        return res.status(400).json({
          message:
            'Invalid or expired verification link.',
        });
      }

      if (verificationToken.usedAt) {
        return res.status(400).json({
          message:
            'This verification link has already been used.',
        });
      }

      if (
        !verificationToken.expiresAt ||
        verificationToken.expiresAt <=
          new Date()
      ) {
        return res.status(400).json({
          message:
            'This verification link has expired.',
        });
      }

      user.isVerified = true;

      await user.save();

      verificationToken.usedAt =
        new Date();

      await verificationToken.save();

      await VerificationToken.deleteMany({
        user: user._id,
        purpose: 'verification-code',
      });

      return res.status(200).json({
        message:
          'Email verified successfully.',
      });
    } catch (error) {
      console.error(
        'Email verification error:',
        error
      );

      return res.status(500).json({
        message:
          'Unable to verify your email right now.',
      });
    }
  }
);

/* ============================================================
 * VERIFY EMAIL CODE
 *
 * POST /api/auth/verify-email-code
 * ============================================================ */

router.post(
  '/verify-email-code',
  async (req, res) => {
    try {
      const {
        email,
        code,
      } = req.body;

      const normalizedEmail =
        normalizeEmail(email);

      if (!normalizedEmail || !code) {
        return res.status(400).json({
          message:
            'Email and verification code are required.',
        });
      }

      const user =
        await User.findOne({
          email: normalizedEmail,
        });

      if (!user) {
        return res.status(404).json({
          message:
            'User account not found.',
        });
      }

      const verificationCodeHash =
        hashToken(
          String(code).trim()
        );

      const verificationToken =
        await VerificationToken.findOne({
          user: user._id,
          purpose:
            'verification-code',
          tokenHash:
            verificationCodeHash,
        });

      if (!verificationToken) {
        return res.status(400).json({
          message:
            'Invalid or expired verification code.',
        });
      }

      if (verificationToken.usedAt) {
        return res.status(400).json({
          message:
            'This verification code has already been used.',
        });
      }

      if (
        !verificationToken.expiresAt ||
        verificationToken.expiresAt <=
          new Date()
      ) {
        return res.status(400).json({
          message:
            'This verification code has expired.',
        });
      }

      user.isVerified = true;

      await user.save();

      verificationToken.usedAt =
        new Date();

      await verificationToken.save();

      await VerificationToken.deleteMany({
        user: user._id,
        purpose: 'verification',
      });

      return res.status(200).json({
        message:
          'Email verified successfully. Please log in to continue.',
      });
    } catch (error) {
      console.error(
        'Email verification code error:',
        error
      );

      return res.status(500).json({
        message:
          'Unable to verify your email right now.',
      });
    }
  }
);

/* ============================================================
 * HEALTH CHECK FOR AUTH ROUTES
 * ============================================================ */

router.get(
  '/me',
  async (req, res) => {
    try {
      const authHeader =
        req.headers.authorization;

      if (
        !authHeader ||
        !authHeader.startsWith('Bearer ')
      ) {
        return res.status(401).json({
          success: false,
          code: 'AUTHENTICATION_REQUIRED',
          message:
            'Authentication required. Please log in again.',
        });
      }

      const token =
        authHeader.split(' ')[1];

      if (!token) {
        return res.status(401).json({
          success: false,
          code: 'TOKEN_MISSING',
          message:
            'Authentication token is missing.',
        });
      }

      let decoded;
      try {
        decoded = jwt.verify(
          token,
          process.env.JWT_SECRET
        );
      } catch (error) {
        const jwtFailure = getJwtAuthFailure(error);
        return res.status(401).json({
          success: false,
          code: jwtFailure.code,
          message: jwtFailure.message,
        });
      }

      if (!decoded) {
        return;
      }

      const user =
        await User.findById(
          decoded.id
        ).select('-password');

      if (!user || user.accountDeleted) {
        return res.status(401).json({
          success: false,
          code: 'ACCOUNT_INACTIVE',
          message: 'This account is no longer active. Please log in with an active account.',
        });
      }

      return res.status(200).json({
        success: true,
        user: safeUser(user),
      });
    } catch (error) {
      console.error(
        'Fetch current user database error:',
        error.message
      );

      return res.status(500).json({
        success: false,
        code: 'AUTH_USER_LOOKUP_FAILED',
        message: 'Unable to verify the current session right now.',
      });
    }
  }
);

router.get(
  '/health',
  (req, res) => {
    res.status(200).json({
      message:
        'Sylva Technologies authentication service is running.',
    });
  }
);

/* ============================================================
 * EXPORT
 * ============================================================ */

module.exports = router;
