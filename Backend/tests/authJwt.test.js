const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const User = require('../models/User');
const {
  protect,
  adminOnly,
  getJwtAuthFailure,
} = require('../middleware/authMiddleware');

const SECRET = 'unit-test-jwt-secret-with-enough-length';

const mockResponse = () => {
  const result = {
    statusCode: 200,
    body: null,
  };
  return {
    result,
    status(code) {
      result.statusCode = code;
      return this;
    },
    set() {
      return this;
    },
    json(body) {
      result.body = body;
      return this;
    },
  };
};

test('JWT auth accepts a valid bearer token and preserves admin role', async () => {
  process.env.JWT_SECRET = SECRET;
  const originalFindById = User.findById;
  User.findById = () => ({
    select: async () => ({
      _id: 'admin-id',
      role: 'admin',
      accountDeleted: false,
    }),
  });

  try {
    const token = jwt.sign({ id: 'admin-id', role: 'admin' }, SECRET, { expiresIn: '5m' });
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = mockResponse();
    let nextCalled = false;

    await protect(req, res, () => { nextCalled = true; });

    assert.equal(nextCalled, true);
    assert.equal(req.user.role, 'admin');

    const adminRes = mockResponse();
    let adminNextCalled = false;
    adminOnly(req, adminRes, () => { adminNextCalled = true; });
    assert.equal(adminNextCalled, true);
  } finally {
    User.findById = originalFindById;
  }
});

test('JWT auth rejects an expired bearer token with SESSION_EXPIRED', async () => {
  process.env.JWT_SECRET = SECRET;
  const token = jwt.sign({ id: 'admin-id', role: 'admin' }, SECRET, { expiresIn: -1 });
  const req = { headers: { authorization: `Bearer ${token}` } };
  const res = mockResponse();

  await protect(req, res, () => assert.fail('expired token must not reach next'));

  assert.equal(res.result.statusCode, 401);
  assert.equal(res.result.body.code, 'SESSION_EXPIRED');
  assert.equal(res.result.body.message, 'Session expired. Please sign in again.');
});

test('JWT auth rejects invalid and missing bearer tokens', async () => {
  process.env.JWT_SECRET = SECRET;

  const invalidReq = { headers: { authorization: 'Bearer not-a-jwt' } };
  const invalidRes = mockResponse();
  await protect(invalidReq, invalidRes, () => assert.fail('invalid token must not reach next'));
  assert.equal(invalidRes.result.statusCode, 401);
  assert.equal(invalidRes.result.body.code, 'TOKEN_INVALID');

  const missingReq = { headers: {} };
  const missingRes = mockResponse();
  await protect(missingReq, missingRes, () => assert.fail('missing token must not reach next'));
  assert.equal(missingRes.result.statusCode, 401);
  assert.equal(missingRes.result.body.code, 'AUTHENTICATION_REQUIRED');
});

test('JWT classifier distinguishes expired tokens from malformed tokens', () => {
  const expired = getJwtAuthFailure({ name: 'TokenExpiredError' });
  const malformed = getJwtAuthFailure({ name: 'JsonWebTokenError' });

  assert.equal(expired.code, 'SESSION_EXPIRED');
  assert.equal(malformed.code, 'TOKEN_INVALID');
});

test('Catalogue AI admin route remains protected by protect and adminOnly', async () => {
  const app = require('../app');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const missing = await fetch(`${baseUrl}/api/catalogue-ai/status`);
    assert.equal(missing.status, 401);

    const invalid = await fetch(`${baseUrl}/api/catalogue-ai/status`, {
      headers: { Authorization: 'Bearer not-a-jwt' },
    });
    assert.equal(invalid.status, 401);

    const invalidBody = await invalid.json();
    assert.equal(invalidBody.code, 'TOKEN_INVALID');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
