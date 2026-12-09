const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { getJwtAuthFailure, protect, adminOnly } = require('../middleware/authMiddleware');
const User = require('../models/User');

const SECRET = 'root-unit-test-jwt-secret-with-enough-length';

const responseMock = () => {
  const state = { statusCode: 200, body: null };
  return {
    state,
    status(code) { state.statusCode = code; return this; },
    set() { return this; },
    json(body) { state.body = body; return this; },
  };
};

test('root JWT middleware accepts valid admin token', async () => {
  process.env.JWT_SECRET = SECRET;
  const original = User.findById;
  User.findById = () => ({ select: async () => ({ _id: 'admin-id', role: 'admin', accountDeleted: false }) });
  try {
    const token = jwt.sign({ id: 'admin-id', role: 'admin' }, SECRET, { expiresIn: '5m' });
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = responseMock();
    let nextCalled = false;
    await protect(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);

    const adminRes = responseMock();
    let adminNextCalled = false;
    adminOnly(req, adminRes, () => { adminNextCalled = true; });
    assert.equal(adminNextCalled, true);
  } finally {
    User.findById = original;
  }
});

test('root JWT middleware rejects expired, invalid, and missing tokens', async () => {
  process.env.JWT_SECRET = SECRET;
  const expired = jwt.sign({ id: 'admin-id', role: 'admin' }, SECRET, { expiresIn: -1 });
  const expiredRes = responseMock();
  await protect({ headers: { authorization: `Bearer ${expired}` } }, expiredRes, () => assert.fail('expired token reached next'));
  assert.equal(expiredRes.state.statusCode, 401);
  assert.equal(expiredRes.state.body.code, 'SESSION_EXPIRED');

  const invalidRes = responseMock();
  await protect({ headers: { authorization: 'Bearer invalid-token' } }, invalidRes, () => assert.fail('invalid token reached next'));
  assert.equal(invalidRes.state.statusCode, 401);
  assert.equal(invalidRes.state.body.code, 'TOKEN_INVALID');

  const missingRes = responseMock();
  await protect({ headers: {} }, missingRes, () => assert.fail('missing token reached next'));
  assert.equal(missingRes.state.statusCode, 401);
  assert.equal(missingRes.state.body.code, 'AUTHENTICATION_REQUIRED');

  assert.equal(getJwtAuthFailure({ name: 'TokenExpiredError' }).code, 'SESSION_EXPIRED');
  assert.equal(getJwtAuthFailure({ name: 'JsonWebTokenError' }).code, 'TOKEN_INVALID');
});
