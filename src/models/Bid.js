// src/models/Bid.js
const mongoose = require('mongoose');
const { BID_STATUS, UNITS, values } = require('../domain/constants');
const { computeBOQ } = require('../domain/pricing');

const breakdownItemSchema = new mongoose.Schema(
  {
    descriptionAr: { type: String, required: true, trim: true },
    unit: { type: String, enum: values(UNITS), default: UNITS.LS },
    quantity: { type: Number, required: true, min: 0 },
    unitPrice: { type: Number, required: true, min: 0 },
    // Stored so the figure the contractor saw is the figure on record.
    total: { type: Number, min: 0, default: 0 },
  },
  { _id: true }
);

const bidSchema = new mongoose.Schema(
  {
    tender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Tender',
      required: true,
    },

    contractor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    // Denormalized for the owner's dashboard queries.
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },

    amountSAR: {
      type: Number,
      required: [true, 'قيمة العرض مطلوبة'],
      min: [1, 'قيمة العرض يجب أن تكون أكبر من صفر'],
    },

    vatIncluded: { type: Boolean, default: false },

    durationDays: {
      type: Number,
      required: [true, 'مدة التنفيذ مطلوبة'],
      min: [1, 'مدة التنفيذ يجب أن تكون يوماً واحداً على الأقل'],
    },

    notesAr: { type: String, default: '', trim: true, maxlength: 5000 },

    breakdown: { type: [breakdownItemSchema], default: [] },

    // Optional commercial terms
    paymentTermsAr: { type: String, default: '', maxlength: 1000 },
    warrantyMonths: { type: Number, min: 0, default: null },
    proposedStartDate: { type: Date, default: null },

    status: {
      type: String,
      enum: { values: values(BID_STATUS), message: 'حالة العرض غير صحيحة' },
      default: BID_STATUS.SUBMITTED,
    },

    submittedAt: { type: Date, default: Date.now },
    updatedByContractorAt: { type: Date, default: null },

    shortlistedAt: { type: Date, default: null },
    awardedAt: { type: Date, default: null },

    rejectedAt: { type: Date, default: null },
    rejectionReasonAr: { type: String, default: '', maxlength: 500 },

    withdrawnAt: { type: Date, default: null },
    withdrawalReasonAr: { type: String, default: '', maxlength: 500 },

    // Owner's private evaluation
    evaluation: {
      score: { type: Number, min: 0, max: 100, default: null },
      notesAr: { type: String, default: '', maxlength: 2000 },
      evaluatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      evaluatedAt: { type: Date, default: null },
    },

    attachments: {
      type: [
        new mongoose.Schema(
          {
            nameAr: { type: String, required: true },
            url: { type: String, required: true },
            uploadedAt: { type: Date, default: Date.now },
          },
          { _id: true }
        ),
      ],
      default: [],
    },
  },
  { timestamps: true }
);

// One live bid per contractor per tender. Withdrawn bids are excluded so a
// contractor can withdraw and submit again.
bidSchema.index(
  { tender: 1, contractor: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: [BID_STATUS.SUBMITTED, BID_STATUS.SHORTLISTED, BID_STATUS.AWARDED] },
    },
    name: 'one_live_bid_per_contractor_per_tender',
  }
);

bidSchema.index({ tender: 1, amountSAR: 1 });
bidSchema.index({ contractor: 1, createdAt: -1 });
bidSchema.index({ status: 1 });

// Keep each line's total, and the breakdown's sum, consistent with the inputs.
bidSchema.pre('save', function recomputeBreakdown(next) {
  if (this.breakdown && this.breakdown.length > 0) {
    const boq = computeBOQ(
      this.breakdown.map((item) => ({
        quantity: item.quantity,
        unitPrice: item.unitPrice,
      })),
      { vatRate: 0 }
    );
    this.breakdown.forEach((item, index) => {
      item.total = boq.lines[index]?.total ?? 0;
    });
  }
  next();
});

bidSchema.virtual('breakdownTotal').get(function breakdownTotal() {
  return (this.breakdown || []).reduce((sum, item) => sum + (item.total || 0), 0);
});

/**
 * Does the itemized breakdown add up to the headline amount?
 * Mismatches are a common source of disputes, so the API surfaces this
 * as a warning rather than silently trusting either figure.
 */
bidSchema.virtual('breakdownMatchesAmount').get(function breakdownMatchesAmount() {
  if (!this.breakdown || this.breakdown.length === 0) return null;
  return Math.abs(this.breakdownTotal - this.amountSAR) < 0.5;
});

bidSchema.virtual('isLive').get(function isLive() {
  return [BID_STATUS.SUBMITTED, BID_STATUS.SHORTLISTED, BID_STATUS.AWARDED].includes(
    this.status
  );
});

bidSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.models.Bid || mongoose.model('Bid', bidSchema);
