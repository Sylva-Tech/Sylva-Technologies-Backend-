const mongoose = require('mongoose');

const pinterestOAuthStateSchema = new mongoose.Schema({
  stateHash: { type: String, required: true, unique: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
}, { timestamps: true });

module.exports = mongoose.models.PinterestOAuthState || mongoose.model('PinterestOAuthState', pinterestOAuthStateSchema);
