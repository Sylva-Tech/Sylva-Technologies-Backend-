const mongoose = require('mongoose');

const amazonAffiliateSettingsSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, default: 'primary' },
  associateTag: { type: String, required: true, trim: true, maxlength: 64, match: /^[A-Za-z0-9_-]+$/ },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

module.exports = mongoose.models.AmazonAffiliateSettings || mongoose.model('AmazonAffiliateSettings', amazonAffiliateSettingsSchema);
