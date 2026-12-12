const mongoose = require('mongoose');

const sylvaAIEditJobSchema = new mongoose.Schema({
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  targetField: { type: String, enum: ['all', 'shortDescription', 'keyFeatures', 'description'], default: 'all' },
  input: { type: mongoose.Schema.Types.Mixed, default: {} },
  status: { type: String, enum: ['pending', 'processing', 'completed', 'failed'], default: 'pending', index: true },
  result: { type: mongoose.Schema.Types.Mixed, default: null },
  errorCode: { type: String, default: '' },
  leaseId: { type: String, default: '' },
  attempts: { type: Number, default: 0 },
  startedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
}, { timestamps: true });

sylvaAIEditJobSchema.index({ status: 1, createdAt: 1 });
module.exports = mongoose.model('SylvaAIEditJob', sylvaAIEditJobSchema);
