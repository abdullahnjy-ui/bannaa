// src/models/Project.js
const mongoose = require('mongoose');
const crypto = require('crypto');

const {
  PROJECT_STATUS,
  PROJECT_TYPES,
  PROJECT_STATUS_TRANSITIONS,
  values,
} = require('../domain/constants');

const attachmentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    url: { type: String, required: true, trim: true },
    mimeType: { type: String, default: null },
    sizeBytes: { type: Number, default: 0, min: 0 },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const teamMemberSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    roleAr: { type: String, default: '', trim: true }, // e.g. "مشرف موقع"
    addedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const projectSchema = new mongoose.Schema(
  {
    // Human-readable reference, auto-generated: PRJ-2026-A1B2C3
    code: { type: String, unique: true, trim: true, uppercase: true },

    nameAr: {
      type: String,
      required: [true, 'اسم المشروع مطلوب'],
      trim: true,
      minlength: [3, 'اسم المشروع قصير جداً'],
      maxlength: [200, 'اسم المشروع طويل جداً'],
    },

    descriptionAr: { type: String, default: '', trim: true, maxlength: 5000 },

    type: {
      type: String,
      enum: { values: values(PROJECT_TYPES), message: 'نوع المشروع غير صحيح' },
      default: PROJECT_TYPES.RESIDENTIAL,
    },

    status: {
      type: String,
      enum: { values: values(PROJECT_STATUS), message: 'حالة المشروع غير صحيحة' },
      default: PROJECT_STATUS.DRAFT,
    },

    // ----- Parties -----
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'مالك المشروع مطلوب'],
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    contractor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    engineer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    team: { type: [teamMemberSchema], default: [] },

    // ----- Location -----
    city: { type: String, trim: true, default: null },
    district: { type: String, trim: true, default: null },
    address: { type: String, trim: true, default: null },
    location: {
      lat: { type: Number, min: -90, max: 90, default: null },
      lng: { type: Number, min: -180, max: 180, default: null },
    },

    // ----- Physical -----
    areaM2: { type: Number, min: [0, 'المساحة لا يمكن أن تكون سالبة'], default: null },
    floors: { type: Number, min: 0, default: null },
    unitsCount: { type: Number, min: 0, default: null },

    // ----- Money (riyals) -----
    budget: {
      estimated: { type: Number, min: 0, default: 0 },
      approved: { type: Number, min: 0, default: 0 },
      spent: { type: Number, min: 0, default: 0 },
    },

    // ----- Schedule -----
    startDate: { type: Date, default: null },
    expectedEndDate: { type: Date, default: null },
    actualEndDate: { type: Date, default: null },

    // Recomputed from phases by the execution routes.
    progressPercent: { type: Number, min: 0, max: 100, default: 0 },
    progressUpdatedAt: { type: Date, default: null },

    attachments: { type: [attachmentSchema], default: [] },
    tagsAr: { type: [String], default: [] },

    isArchived: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// ---------------------------------------------------------------------------
// Indexes
// ---------------------------------------------------------------------------
projectSchema.index({ owner: 1, isArchived: 1, createdAt: -1 });
projectSchema.index({ contractor: 1 });
projectSchema.index({ engineer: 1 });
projectSchema.index({ 'team.user': 1 });
projectSchema.index({ status: 1 });
projectSchema.index({ city: 1, type: 1 });
// Text search across the Arabic name and description.
projectSchema.index({ nameAr: 'text', descriptionAr: 'text' });

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

projectSchema.pre('validate', function generateCode(next) {
  if (!this.code) {
    const year = new Date().getFullYear();
    const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    this.code = `PRJ-${year}-${suffix}`;
  }
  next();
});

projectSchema.pre('validate', function checkDates(next) {
  // invalidate() is the supported way to add a field error from a hook; it
  // surfaces through the normal ValidationError path the error handler reads.
  if (
    this.startDate &&
    this.expectedEndDate &&
    this.expectedEndDate.getTime() <= this.startDate.getTime()
  ) {
    this.invalidate(
      'expectedEndDate',
      'تاريخ الانتهاء المتوقع يجب أن يكون بعد تاريخ البداية'
    );
  }

  if (
    this.actualEndDate &&
    this.startDate &&
    this.actualEndDate.getTime() < this.startDate.getTime()
  ) {
    this.invalidate('actualEndDate', 'تاريخ الانتهاء الفعلي لا يمكن أن يكون قبل تاريخ البداية');
  }

  return next();
});

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

/** Guard against illegal status jumps (e.g. cancelled -> in_progress). */
projectSchema.methods.canTransitionTo = function canTransitionTo(nextStatus) {
  if (nextStatus === this.status) return true;
  const allowed = PROJECT_STATUS_TRANSITIONS[this.status] || [];
  return allowed.includes(nextStatus);
};

projectSchema.methods.allowedNextStatuses = function allowedNextStatuses() {
  return [...(PROJECT_STATUS_TRANSITIONS[this.status] || [])];
};

projectSchema.virtual('remainingBudget').get(function remainingBudget() {
  const approved = this.budget?.approved || 0;
  const spent = this.budget?.spent || 0;
  return Math.round((approved - spent) * 100) / 100;
});

projectSchema.virtual('memberIds').get(function memberIds() {
  const ids = [this.owner, this.contractor, this.engineer]
    .filter(Boolean)
    .map((v) => String(v._id || v));
  for (const member of this.team || []) {
    if (member?.user) ids.push(String(member.user._id || member.user));
  }
  return [...new Set(ids)];
});

projectSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.models.Project || mongoose.model('Project', projectSchema);
