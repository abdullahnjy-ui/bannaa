// src/models/Supplier.js
const mongoose = require('mongoose');
const {
  MATERIAL_CATEGORIES,
  values,
} = require('../domain/constants');
const {
  isCRNumber,
  isVatNumber,
  normalizeSaudiMobile,
  isEmail,
} = require('../domain/validators');

const supplierSchema = new mongoose.Schema(
  {
    nameAr: {
      type: String,
      required: [true, 'اسم المورّد مطلوب'],
      trim: true,
      maxlength: 200,
    },

    // Set when the supplier has a platform account of their own.
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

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
        message: 'الرقم الضريبي غير صحيح',
      },
    },

    contact: {
      personAr: { type: String, default: null, trim: true },
      phone: {
        type: String,
        default: null,
        validate: {
          validator: (v) => v === null || v === '' || normalizeSaudiMobile(v) !== null,
          message: 'رقم الجوال غير صحيح',
        },
      },
      email: {
        type: String,
        default: null,
        lowercase: true,
        trim: true,
        validate: {
          validator: (v) => v === null || v === '' || isEmail(v),
          message: 'البريد الإلكتروني غير صحيح',
        },
      },
      whatsapp: { type: String, default: null },
    },

    city: { type: String, trim: true, default: null },
    address: { type: String, trim: true, default: null },

    categories: {
      type: [{ type: String, enum: values(MATERIAL_CATEGORIES) }],
      default: [],
    },

    paymentTermsAr: { type: String, default: '', maxlength: 500 },
    deliveryDays: { type: Number, min: 0, default: null },
    minimumOrderSAR: { type: Number, min: 0, default: null },

    rating: {
      average: { type: Number, min: 0, max: 5, default: 0 },
      count: { type: Number, min: 0, default: 0 },
    },

    // Who added this supplier; null = platform-wide directory entry.
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

    isActive: { type: Boolean, default: true },
    isVerified: { type: Boolean, default: false },
    notesAr: { type: String, default: '', maxlength: 2000 },
  },
  { timestamps: true }
);

supplierSchema.index({ city: 1, isActive: 1 });
supplierSchema.index({ categories: 1 });
supplierSchema.index({ owner: 1 });
supplierSchema.index({ 'rating.average': -1 });
supplierSchema.index({ nameAr: 'text', notesAr: 'text' });

supplierSchema.pre('save', function normalizeContact(next) {
  if (this.isModified('contact.phone') && this.contact?.phone) {
    const normalized = normalizeSaudiMobile(this.contact.phone);
    if (normalized) this.contact.phone = normalized;
  }
  next();
});

supplierSchema.methods.addRating = function addRating(stars) {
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

supplierSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.models.Supplier || mongoose.model('Supplier', supplierSchema);
