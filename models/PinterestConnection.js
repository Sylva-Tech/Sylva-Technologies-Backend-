const mongoose = require('mongoose');

const pinterestConnectionSchema = new mongoose.Schema({
  provider: { type: String, default: 'pinterest', unique: true, immutable: true },
  status: { type: String, enum: ['disconnected', 'connected', 'expired'], default: 'disconnected' },
  accountId: { type: String, default: '' },
  username: { type: String, default: '' },
  accessTokenEncrypted: { type: String, default: '', select: false },
  refreshTokenEncrypted: { type: String, default: '', select: false },
  accessTokenExpiresAt: { type: Date, default: null },
  refreshTokenExpiresAt: { type: Date, default: null },
  lastConnectedAt: { type: Date, default: null },
  lastError: { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.models.PinterestConnection || mongoose.model('PinterestConnection', pinterestConnectionSchema);
