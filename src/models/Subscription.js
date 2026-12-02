// src/models/Subscription.js
// One record per subscription request/period. Activation is manual:
// the user requests a plan, an admin approves it.

const mongoose = require('mongoose');
const { SUBSCRIPTION_STATUS, values } = require('../domain/constants');
const subDomain = require('../domain/subscription');

const subscriptionSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    plan: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Plan',
      required: true,
    },

    // Snapshot of the plan at request time, so later price/limit edits
    // never retroactively change what an existing subscriber paid for.
    planSnapshot: {
      code: String,
      nameAr: String,
      priceSAR: Number,
      durationDays: Number,
      limits: {
        apps: Number,
        aiCallsPerMonth: Number,
        deploymentsPerMonth: Number,
        promptChars: Number,
        storageMB: Number,
        teamMembers: Number,
      },
      features: {
        customDomain: Boolean,
        privateApps: Boolean,
        removeBranding: Boolean,
        priorityQueue: Boolean,
      },
    },

    status: {
      type: String,
      enum: { values: values(SUBSCRIPTION_STATUS), message: 'حالة الاشتراك غير صحيحة' },
      default: SUBSCRIPTION_STATUS.PENDING,
    },

    requestedAt: { type: Date, default: Date.now },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },

    activatedAt: { type: Date, default: null },
    activatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    activationNote: { type: String, default: '', maxlength: 500 },

    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: '', maxlength: 500 },

    cancelledAt: { type: Date, default: null },
    cancellationReason: { type: String, default: '', maxlength: 500 },

    // Manual payment bookkeeping (no gateway).
    paymentMethod: {
      type: String,
      enum: ['bank_transfer', 'cash', 'cheque', 'free', 'other'],
      default: 'bank_transfer',
    },
    paymentReference: { type: String, default: null, trim: true },
    amountPaidSAR: { type: Number, default: 0, min: 0 },

    // Usage counters are recomputed from the collections; these are a cache
    // for fast dashboard rendering.
    usageCache: {
      apps: { type: Number, default: 0 },
      aiCallsPerMonth: { type: Number, default: 0 },
      deploymentsPerMonth: { type: Number, default: 0 },
      teamMembers: { type: Number, default: 0 },
      storageMB: { type: Number, default: 0 },
      updatedAt: { type: Date, default: null },
    },

    expiryNoticeSentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

subscriptionSchema.index({ user: 1, status: 1 });
subscriptionSchema.index({ status: 1, endsAt: 1 });
subscriptionSchema.index({ createdAt: -1 });

// A user may hold only one pending and one active subscription at a time.
subscriptionSchema.index(
  { user: 1 },
  {
    unique: true,
    partialFilterExpression: { status: SUBSCRIPTION_STATUS.PENDING },
    name: 'one_pending_per_user',
  }
);

// ---------------------------------------------------------------------------
// Virtuals — delegate to the tested domain logic
// ---------------------------------------------------------------------------

subscriptionSchema.virtual('daysRemaining').get(function daysRemaining() {
  if (!this.endsAt) return null;
  return subDomain.daysUntil(this.endsAt, new Date());
});

subscriptionSchema.virtual('isCurrentlyActive').get(function isCurrentlyActive() {
  return subDomain.evaluateAccess({
    subscription: this,
    now: new Date(),
    graceDays: 0,
  }).allowed;
});

/** Effective limits: the snapshot if present, otherwise the live plan. */
subscriptionSchema.methods.effectiveLimits = function effectiveLimits() {
  if (this.planSnapshot?.limits) return this.planSnapshot.limits;
  if (this.plan && typeof this.plan === 'object' && this.plan.limits) return this.plan.limits;
  return {};
};

subscriptionSchema.methods.access = function access(graceDays = 0) {
  return subDomain.evaluateAccess({ subscription: this, now: new Date(), graceDays });
};

subscriptionSchema.set('toJSON', { virtuals: true });

module.exports =
  mongoose.models.Subscription || mongoose.model('Subscription', subscriptionSchema);
