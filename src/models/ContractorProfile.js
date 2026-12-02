// src/models/ContractorProfile.js
// Extended profile for contractor / engineer / supplier accounts.

const mongoose = require('mongoose');
const { isCRNumber, isVatNumber, isSaudiIBAN } = require('../domain/validators');

const profileSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
    },

    companyNameAr: {
      type: String,
      required: [true, 'اسم الشركة مطلوب'],
      trim: true,
      maxlength: 200,
    },
    companyNameEn: { type: String, trim: true, default: null },

    crNumber: {
      type: String,
      trim: true,
      default: null,
      validate: {
        validator: (v) => v === null || v === '' || isCRNumber(v),
        message: 'رقم السجل التجاري يجب أن يكون 10 أرقام',
      },
    },

    vatNumber: {
      type: String,
      trim: true,
      default: null,
      validate: {
        validator: (v) => v === null || v === '' || isVatNumber(v),
        message: 'الرقم الضريبي يجب أن يكون 15 رقماً يبدأ وينتهي بالرقم 3',
      },
    },

    iban: {
      type: String,
      trim: true,
      default: null,
      select: false, // banking details are not returned by default
      validate: {
        validator: (v) => v === null || v === '' || isSaudiIBAN(v),
        message: 'رقم الآيبان غير صحيح (يجب أن يبدأ بـ SA ويكون 24 خانة)',
      },
    },

    // Saudi contractor classification grade (1 = highest).
    classificationGrade: {
      type: Number,
      min: [1, 'درجة التصنيف من 1 إلى 5'],
      max: [5, 'درجة التصنيف من 1 إلى 5'],
      default: null,
    },
    classificationFields: { type: [String], default: [] },

    specialtiesAr: { type: [String], default: [] },
    citiesServed: { type: [String], default: [] },

    yearsExperience: { type: Number, min: 0, max: 100, default: 0 },
    employeesCount: { type: Number, min: 0, default: 0 },
    completedProjectsCount: { type: Number, min: 0, default: 0 },

    bioAr: { type: String, default: '', maxlength: 2000 },
    websiteUrl: { type: String, default: null, trim: true },
    logoUrl: { type: String, default: null, trim: true },

    portfolio: {
      type: [
        new mongoose.Schema(
          {
            titleAr: { type: String, required: true, trim: true },
            descriptionAr: { type: String, default: '' },
            year: { type: Number, min: 1900, max: 2200 },
            valueSAR: { type: Number, min: 0, default: null },
            imageUrls: { type: [String], default: [] },
          },
          { _id: true }
        ),
      ],
      default: [],
    },

    // Aggregate rating, recalculated when a review is added.
    rating: {
      average: { type: Number, min: 0, max: 5, default: 0 },
      count: { type: Number, min: 0, default: 0 },
    },

    // Admin verifies the company documents before it appears in listings.
    isVerifiedByAdmin: { type: Boolean, default: false },
    verifiedAt: { type: Date, default: null },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

    documents: {
      type: [
        new mongoose.Schema(
          {
            typeAr: { type: String, required: true }, // "سجل تجاري", "شهادة تصنيف"
            url: { type: String, required: true },
            expiresAt: { type: Date, default: null },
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

// `user` is already unique via `unique: true`.
profileSchema.index({ isVerifiedByAdmin: 1, classificationGrade: 1 });
profileSchema.index({ citiesServed: 1 });
profileSchema.index({ specialtiesAr: 1 });
profileSchema.index({ 'rating.average': -1 });
profileSchema.index({ companyNameAr: 'text', bioAr: 'text' });

/** Fold a new review into the running average without a full recount. */
profileSchema.methods.addRating = function addRating(stars) {
  const value = Number(stars);
  if (!Number.isFinite(value) || value < 1 || value > 5) {
    throw new Error('التقييم يجب أن يكون من 1 إلى 5');
  }
  const count = this.rating.count || 0;
  const total = (this.rating.average || 0) * count + value;
  this.rating.count = count + 1;
  this.rating.average = Math.round((total / this.rating.count) * 10) / 10;
  return this.rating;
};

/** Company documents that have expired or expire within `days`. */
profileSchema.methods.expiringDocuments = function expiringDocuments(days = 30) {
  const cutoff = Date.now() + days * 24 * 60 * 60 * 1000;
  return (this.documents || []).filter(
    (doc) => doc.expiresAt && doc.expiresAt.getTime() <= cutoff
  );
};

profileSchema.set('toJSON', { virtuals: true });

module.exports =
  mongoose.models.ContractorProfile ||
  mongoose.model('ContractorProfile', profileSchema);
