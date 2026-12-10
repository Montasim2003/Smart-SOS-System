const mongoose = require('mongoose');

const emergencySchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  emergencyId: { type: String, required: true, unique: true },
  service: { type: String, required: true },
  status: { type: String, default: 'Pending' },
  location: {
    lat: Number,
    lng: Number
  },
  providerLocation: {
    lat: Number,
    lng: Number
  },
  targetProviderIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Provider' }],
  assignedProviderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider', default: null },
  assignedProviderName: { type: String, default: null },
  photoUrl: { type: String, default: null },
  photoFrontUrl: { type: String, default: null },
  photoBackUrl: { type: String, default: null },
  voiceUrl: { type: String, default: null },
  videoUrl: { type: String, default: null },
  message: { type: String, default: '' },
  profile: { type: mongoose.Schema.Types.Mixed, default: {} },
  chatMessages: { type: Array, default: [] }
}, { timestamps: true, strict: false });

module.exports = mongoose.model('Emergency', emergencySchema);