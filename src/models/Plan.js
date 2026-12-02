// src/models/Plan.js
// Subscription plans. Seeded by src/scripts/seed.js and editable by an admin.
// A limit of -1 (UNLIMITED) means no cap.

const mongoose = require('mongoose');
const { UNLIMITED } = require('../domain/constants');

const limitsSchema = new mongoose.Schema(
  {
    // ⚠️ هذه الأبعاد معرَّفة في src/domain/constants.js (LIMIT_KEYS).
    //    -1 تعني غير محدود.
    apps: { type: Number, default: 1 },
    aiCallsPerMonth: { type: Number, default: 25 },
    deploymentsPerMonth: { type: Number, default: 3 },
    promptChars: { type: Number, default: 2000 },
    storageMB: { type: Number, default: 50 },
    teamMembers: { type: Number, default: 1 },
  },
  { _id: false }
);

const featuresSchema = new mongoose.Schema(
  {
    customDomain: { type: Boolean, default: false },
    privateApps: { type: Boolean, default: false },
    removeBranding: { type: Boolean, default: false },
    priorityQueue: { type: Boolean, default: false },
  },
  { _id: false }
);

const planSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      required: [true, 'رمز الخطة مطلوب'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^[a-z0-9_-]+$/, 'رمز الخطة يجب أن يكون بالإنجليزية بدون مسافات'],
    },

    nameAr: { type: String, required: [true, 'اسم الخطة مطلوب'], trim: true },
    descriptionAr: { type: String, default: '', trim: true, maxlength: 500 },

    priceSAR: {
      type: Number,
      required: true,
      min: [0, 'السعر لا يمكن أن يكون سالباً'],
      default: 0,
    },

    billingCycle: {
      type: String,
      enum: ['monthly', 'quarterly', 'yearly', 'lifetime'],
      default: 'monthly',
    },

    // 0 or less = open-ended (no expiry).
    durationDays: { type: Number, default: 30, min: 0 },

    limits: { type: limitsSchema, default: () => ({}) },
    features: { type: featuresSchema, default: () => ({}) },

    // Free-text selling points shown on the pricing page.
    featuresAr: { type: [String], default: [] },

    // Roles this plan is offered to; empty = all roles.
    availableForRoles: { type: [String], default: [] },

    isActive: { type: Boolean, default: true },
    isDefault: { type: Boolean, default: false }, // auto-assigned on signup
    sortOrder: { type: Number, default: 0 },
    badgeAr: { type: String, default: null }, // e.g. "الأكثر شيوعاً"
  },
  { timestamps: true }
);

planSchema.index({ isActive: 1, sortOrder: 1 });

planSchema.virtual('isFree').get(function isFree() {
  return this.priceSAR === 0;
});

planSchema.virtual('isLifetime').get(function isLifetime() {
  return !this.durationDays || this.durationDays <= 0;
});

/** Monthly-equivalent price, for "save X%" comparisons on the pricing page. */
planSchema.virtual('monthlyEquivalent').get(function monthlyEquivalent() {
  if (!this.durationDays || this.durationDays <= 0) return this.priceSAR;
  const months = this.durationDays / 30;
  return months > 0 ? Math.round((this.priceSAR / months) * 100) / 100 : this.priceSAR;
});

planSchema.methods.limitFor = function limitFor(resourceKey) {
  const value = this.limits?.[resourceKey];
  return value === undefined || value === null ? UNLIMITED : value;
};

planSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.models.Plan || mongoose.model('Plan', planSchema);
