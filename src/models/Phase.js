// src/models/Phase.js
// A project phase (مرحلة). Weights across a project's phases should total 100;
// progress.js handles the case where they don't.

const mongoose = require('mongoose');
const { PHASE_STATUS, values } = require('../domain/constants');

const phaseSchema = new mongoose.Schema(
  {
    project: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Project',
      required: true,
    },

    nameAr: {
      type: String,
      required: [true, 'اسم المرحلة مطلوب'],
      trim: true,
      maxlength: 200,
    },

    descriptionAr: { type: String, default: '', maxlength: 2000 },

    order: { type: Number, required: true, min: 0, default: 0 },

    // Share of the whole project, in percent.
    weight: {
      type: Number,
      required: true,
      min: [0, 'الوزن لا يمكن أن يكون سالباً'],
      max: [100, 'وزن المرحلة لا يمكن أن يتجاوز 100'],
      default: 0,
    },

    status: {
      type: String,
      enum: { values: values(PHASE_STATUS), message: 'حالة المرحلة غير صحيحة' },
      default: PHASE_STATUS.NOT_STARTED,
    },

    progressPercent: { type: Number, min: 0, max: 100, default: 0 },

    plannedStart: { type: Date, default: null },
    plannedEnd: { type: Date, default: null },
    actualStart: { type: Date, default: null },
    actualEnd: { type: Date, default: null },

    budgetAllocated: { type: Number, min: 0, default: 0 },
    budgetSpent: { type: Number, min: 0, default: 0 },

    // Phases that must finish before this one starts.
    dependsOn: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Phase' }],

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

phaseSchema.index({ project: 1, order: 1 });
phaseSchema.index({ project: 1, status: 1 });

phaseSchema.pre('validate', function checkDates(next) {
  if (
    this.plannedStart &&
    this.plannedEnd &&
    this.plannedEnd.getTime() <= this.plannedStart.getTime()
  ) {
    this.invalidate('plannedEnd', 'تاريخ نهاية المرحلة يجب أن يكون بعد تاريخ بدايتها');
  }
  next();
});

// Keep status and progress from contradicting each other.
phaseSchema.pre('save', function syncStatus(next) {
  if (this.isModified('progressPercent')) {
    if (this.progressPercent >= 100) {
      this.status = PHASE_STATUS.COMPLETED;
      if (!this.actualEnd) this.actualEnd = new Date();
    } else if (this.progressPercent > 0 && this.status === PHASE_STATUS.NOT_STARTED) {
      this.status = PHASE_STATUS.IN_PROGRESS;
      if (!this.actualStart) this.actualStart = new Date();
    }
  }

  if (this.isModified('status') && this.status === PHASE_STATUS.COMPLETED) {
    this.progressPercent = 100;
    if (!this.actualEnd) this.actualEnd = new Date();
  }

  next();
});

phaseSchema.virtual('budgetRemaining').get(function budgetRemaining() {
  return Math.round(((this.budgetAllocated || 0) - (this.budgetSpent || 0)) * 100) / 100;
});

phaseSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.models.Phase || mongoose.model('Phase', phaseSchema);
