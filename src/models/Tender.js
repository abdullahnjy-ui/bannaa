// src/models/Tender.js
const mongoose = require('mongoose');
const crypto = require('crypto');
const { TENDER_STATUS, values } = require('../domain/constants');

const tenderSchema = new mongoose.Schema(
  {
    code: { type: String, unique: true, trim: true, uppercase: true },

    project: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Project',
      required: [true, 'المشروع المرتبط بالمناقصة مطلوب'],
    },

    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    titleAr: {
      type: String,
      required: [true, 'عنوان المناقصة مطلوب'],
      trim: true,
      minlength: [3, 'عنوان المناقصة قصير جداً'],
      maxlength: [250, 'عنوان المناقصة طويل جداً'],
    },

    descriptionAr: { type: String, default: '', trim: true, maxlength: 5000 },

    scopeOfWork: {
      type: String,
      default: '',
      trim: true,
      maxlength: 20000,
    },

    type: {
      type: String,
      enum: { values: ['open', 'invited'], message: 'نوع المناقصة غير صحيح' },
      default: 'open',
    },

    status: {
      type: String,
      enum: { values: values(TENDER_STATUS), message: 'حالة المناقصة غير صحيحة' },
      default: TENDER_STATUS.DRAFT,
    },

    // Published budget guidance (optional — some owners hide it).
    budgetRange: {
      min: { type: Number, min: 0, default: null },
      max: { type: Number, min: 0, default: null },
      isPublic: { type: Boolean, default: false },
    },

    submissionDeadline: {
      type: Date,
      required: [true, 'الموعد النهائي لتقديم العروض مطلوب'],
    },

    expectedDurationDays: { type: Number, min: 1, default: null },
    expectedStartDate: { type: Date, default: null },

    // Only used when type === 'invited'
    invitedContractors: [
      { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    ],

    requirementsAr: { type: [String], default: [] },
    minClassificationGrade: { type: Number, min: 1, max: 5, default: null },

    documents: {
      type: [
        new mongoose.Schema(
          {
            nameAr: { type: String, required: true },
            url: { type: String, required: true },
            sizeBytes: { type: Number, default: 0 },
            uploadedAt: { type: Date, default: Date.now },
          },
          { _id: true }
        ),
      ],
      default: [],
    },

    // ----- Outcome -----
    publishedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    awardedBid: { type: mongoose.Schema.Types.ObjectId, ref: 'Bid', default: null },
    awardedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    awardedAt: { type: Date, default: null },
    awardNote: { type: String, default: '', maxlength: 1000 },

    cancelledAt: { type: Date, default: null },
    cancellationReason: { type: String, default: '', maxlength: 500 },

    // Maintained by the bid routes so lists don't need a per-row count.
    bidsCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

tenderSchema.index({ project: 1 });
tenderSchema.index({ owner: 1, status: 1 });
tenderSchema.index({ status: 1, submissionDeadline: 1 });
tenderSchema.index({ invitedContractors: 1 });
tenderSchema.index({ createdAt: -1 });
tenderSchema.index({ titleAr: 'text', descriptionAr: 'text', scopeOfWork: 'text' });

tenderSchema.pre('validate', function generateCode(next) {
  if (!this.code) {
    const year = new Date().getFullYear();
    const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    this.code = `TND-${year}-${suffix}`;
  }
  next();
});

tenderSchema.pre('validate', function checkBudgetRange(next) {
  const { min, max } = this.budgetRange || {};
  if (min !== null && min !== undefined && max !== null && max !== undefined && max < min) {
    this.invalidate('budgetRange.max', 'الحد الأعلى للميزانية يجب أن يكون أكبر من الحد الأدنى');
  }
  next();
});

tenderSchema.virtual('isOpenForBids').get(function isOpenForBids() {
  if (this.status !== TENDER_STATUS.OPEN) return false;
  if (!this.submissionDeadline) return true;
  return this.submissionDeadline.getTime() > Date.now();
});

tenderSchema.virtual('hoursRemaining').get(function hoursRemaining() {
  if (!this.submissionDeadline) return null;
  return Math.ceil((this.submissionDeadline.getTime() - Date.now()) / 3_600_000);
});

tenderSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.models.Tender || mongoose.model('Tender', tenderSchema);
