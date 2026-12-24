const mongoose = require('mongoose');
const schema = new mongoose.Schema({
 owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
 productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
 image: { type: String, default: '', maxlength: 2000 },
 businessName: { type: String, required: true, trim: true, maxlength: 120 },
 product: { type: String, required: true, trim: true, maxlength: 180 },
 details: { type: String, default: '', maxlength: 2000 },
 platform: { type: String, enum: ['tiktok','facebook','instagram'], required: true },
 caption: { type: String, default: '', maxlength: 2200 },
 script: { type: String, default: '', maxlength: 3000 },
 privacy: { type: String, enum: ['public','friends','private'], default: 'private' },
 status: { type: String, enum: ['draft','approved'], default: 'draft' },
 approvedAt: { type: Date, default: null },
}, { timestamps: true });
schema.index({owner:1,createdAt:-1});
module.exports = mongoose.model('CreatorDraft',schema);
