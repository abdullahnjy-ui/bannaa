// src/models/PurchaseOrder.js
// Purchase order (أمر شراء) with VAT-correct totals computed by pricing.js.

const mongoose = require('mongoose');
const crypto = require('crypto');
const { PO_STATUS, UNITS, values } = require('../domain/constants');
const { computeBOQ, DEFAULT_VAT_RATE } = require('../domain/pricing');

const poItemSchema = new mongoose.Schema(
  {
    material: { type: mongoose.Schema.Types.ObjectId, ref: 'Material', default: null },
    descriptionAr: { type: String, required: true, trim: true, maxlength: 300 },
    unit: { type: String, enum: values(UNITS), default: UNITS.PCS },
    quantity: { type: Number, required: true, min: [0.001, 'الكمية يجب أن تكون أكبر من صفر'] },
    unitPrice: { type: Number, required: true, min: [0, 'السعر لا يمكن أن يكون سالباً'] },
    discountPercent: { type: Number, min: 0, max: 100, default: 0 },
    total: { type: Number, min: 0, default: 0 },

    // Partial deliveries
    quantityReceived: { type: Number, min: 0, default: 0 },
  },
  { _id: true }
);

const purchaseOrderSchema = new mongoose.Schema(
  {
    code: { type: String, unique: true, trim: true, uppercase: true },

    project: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Project',
      required: true,
    },

    phase: { type: mongoose.Schema.Types.ObjectId, ref: 'Phase', default: null },

    supplier: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Supplier',
      required: [true, 'المورّد مطلوب'],
    },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },

    items: {
      type: [poItemSchema],
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length > 0,
        message: 'أمر الشراء يجب أن يحتوي على بند واحد على الأقل',
      },
    },

    // ----- Totals: recomputed on every save, never trusted from the client -----
    subtotal: { type: Number, min: 0, default: 0 },
    discountPercent: { type: Number, min: 0, max: 100, default: 0 },
    discountAmount: { type: Number, min: 0, default: 0 },
    netAmount: { type: Number, min: 0, default: 0 },
    vatRate: { type: Number, min: 0, max: 1, default: DEFAULT_VAT_RATE },
    vatAmount: { type: Number, min: 0, default: 0 },
    total: { type: Number, min: 0, default: 0 },

    status: {
      type: String,
      enum: { values: values(PO_STATUS), message: 'حالة أمر الشراء غير صحيحة' },
      default: PO_STATUS.DRAFT,
    },

    expectedDeliveryDate: { type: Date, default: null },
    actualDeliveryDate: { type: Date, default: null },
    deliveryAddressAr: { type: String, default: '', maxlength: 500 },

    paymentTermsAr: { type: String, default: '', maxlength: 500 },
    notesAr: { type: String, default: '', maxlength: 2000 },

    sentAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    confirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    cancelledAt: { type: Date, default: null },
    cancellationReasonAr: { type: String, default: '', maxlength: 500 },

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

purchaseOrderSchema.index({ project: 1, status: 1 });
purchaseOrderSchema.index({ supplier: 1, createdAt: -1 });
purchaseOrderSchema.index({ createdBy: 1 });
purchaseOrderSchema.index({ status: 1, expectedDeliveryDate: 1 });

purchaseOrderSchema.pre('validate', function generateCode(next) {
  if (!this.code) {
    const year = new Date().getFullYear();
    const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    this.code = `PO-${year}-${suffix}`;
  }
  next();
});

/**
 * Totals are always derived from the line items — a client cannot post a
 * tampered `total` and have it stored.
 */
purchaseOrderSchema.pre('save', function recomputeTotals(next) {
  const boq = computeBOQ(
    (this.items || []).map((item) => ({
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      discountPercent: item.discountPercent,
    })),
    { vatRate: this.vatRate ?? DEFAULT_VAT_RATE, discountPercent: this.discountPercent || 0 }
  );

  (this.items || []).forEach((item, index) => {
    item.total = boq.lines[index]?.total ?? 0;
  });

  this.subtotal = boq.subtotal;
  this.discountAmount = boq.discountAmount;
  this.netAmount = boq.netAmount;
  this.vatAmount = boq.vatAmount;
  this.total = boq.total;

  next();
});

// Keep the delivery status honest about partial receipts.
purchaseOrderSchema.pre('save', function syncDeliveryStatus(next) {
  if (!this.isModified('items')) return next();
  if ([PO_STATUS.DRAFT, PO_STATUS.CANCELLED].includes(this.status)) return next();

  const items = this.items || [];
  if (items.length === 0) return next();

  const fullyReceived = items.every(
    (item) => (item.quantityReceived || 0) >= item.quantity
  );
  const anyReceived = items.some((item) => (item.quantityReceived || 0) > 0);

  if (fullyReceived) {
    this.status = PO_STATUS.RECEIVED;
    if (!this.actualDeliveryDate) this.actualDeliveryDate = new Date();
  } else if (anyReceived) {
    this.status = PO_STATUS.PARTIALLY_RECEIVED;
  }

  return next();
});

purchaseOrderSchema.virtual('receivedPercent').get(function receivedPercent() {
  const items = this.items || [];
  if (items.length === 0) return 0;
  const totalQty = items.reduce((sum, i) => sum + (i.quantity || 0), 0);
  if (totalQty === 0) return 0;
  const receivedQty = items.reduce(
    (sum, i) => sum + Math.min(i.quantityReceived || 0, i.quantity || 0),
    0
  );
  return Math.round((receivedQty / totalQty) * 1000) / 10;
});

purchaseOrderSchema.virtual('isOverdue').get(function isOverdue() {
  if (!this.expectedDeliveryDate) return false;
  if ([PO_STATUS.RECEIVED, PO_STATUS.CANCELLED].includes(this.status)) return false;
  return this.expectedDeliveryDate.getTime() < Date.now();
});

purchaseOrderSchema.set('toJSON', { virtuals: true });

module.exports =
  mongoose.models.PurchaseOrder || mongoose.model('PurchaseOrder', purchaseOrderSchema);
