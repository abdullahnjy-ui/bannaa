// src/models/Material.js
// Material catalogue with price history (أسعار المواد).

const mongoose = require('mongoose');
const { UNITS, MATERIAL_CATEGORIES, values } = require('../domain/constants');

const priceHistorySchema = new mongoose.Schema(
  {
    priceSAR: { type: Number, required: true, min: 0 },
    city: { type: String, default: null },
    recordedAt: { type: Date, default: Date.now },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    sourceAr: { type: String, default: '' }, // "عرض سعر مورّد", "سعر سوق"
  },
  { _id: true }
);

const materialSchema = new mongoose.Schema(
  {
    nameAr: {
      type: String,
      required: [true, 'اسم المادة مطلوب'],
      trim: true,
      maxlength: 200,
    },

    nameEn: { type: String, trim: true, default: null },

    category: {
      type: String,
      enum: { values: values(MATERIAL_CATEGORIES), message: 'تصنيف المادة غير صحيح' },
      required: true,
    },

    unit: {
      type: String,
      enum: { values: values(UNITS), message: 'وحدة القياس غير صحيحة' },
      required: [true, 'وحدة القياس مطلوبة'],
    },

    specificationAr: { type: String, default: '', maxlength: 1000 },
    brandAr: { type: String, default: null, trim: true },

    currentPriceSAR: { type: Number, min: 0, default: 0 },
    priceUpdatedAt: { type: Date, default: null },
    priceHistory: { type: [priceHistorySchema], default: [] },

    suppliers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Supplier' }],

    // A material added by a specific user is private to them; catalogue
    // entries seeded by the platform are global (owner === null).
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

    isActive: { type: Boolean, default: true },
    notesAr: { type: String, default: '', maxlength: 1000 },
  },
  { timestamps: true }
);

materialSchema.index({ category: 1, isActive: 1 });
materialSchema.index({ owner: 1 });
materialSchema.index({ nameAr: 'text', nameEn: 'text', specificationAr: 'text' });

// Avoid duplicate catalogue rows for the same global material + unit.
materialSchema.index(
  { nameAr: 1, unit: 1, owner: 1 },
  { unique: true, name: 'unique_material_per_owner' }
);

/** Record a new price, keeping the history and the current value in step. */
materialSchema.methods.updatePrice = function updatePrice({
  priceSAR,
  city = null,
  recordedBy = null,
  sourceAr = '',
}) {
  const price = Number(priceSAR);
  if (!Number.isFinite(price) || price < 0) {
    throw new Error('السعر غير صحيح');
  }

  this.priceHistory.push({ priceSAR: price, city, recordedBy, sourceAr });

  // Keep the history bounded so documents don't grow without limit.
  if (this.priceHistory.length > 50) {
    this.priceHistory = this.priceHistory.slice(-50);
  }

  this.currentPriceSAR = price;
  this.priceUpdatedAt = new Date();
  return this;
};

/** Percentage change between the latest two recorded prices. */
materialSchema.virtual('priceTrendPercent').get(function priceTrendPercent() {
  const history = this.priceHistory || [];
  if (history.length < 2) return null;
  const latest = history[history.length - 1].priceSAR;
  const previous = history[history.length - 2].priceSAR;
  if (!previous) return null;
  return Math.round(((latest - previous) / previous) * 1000) / 10;
});

materialSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.models.Material || mongoose.model('Material', materialSchema);
