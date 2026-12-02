// src/models/ProgressReport.js
// Daily / weekly site report (تقرير تقدم ميداني).

const mongoose = require('mongoose');

const reportSchema = new mongoose.Schema(
  {
    project: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Project',
      required: true,
    },

    phase: { type: mongoose.Schema.Types.ObjectId, ref: 'Phase', default: null },

    reportedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    reportDate: { type: Date, required: true, default: Date.now },

    // Cumulative phase progress claimed by this report.
    progressPercent: {
      type: Number,
      required: [true, 'نسبة الإنجاز مطلوبة'],
      min: [0, 'نسبة الإنجاز لا يمكن أن تكون سالبة'],
      max: [100, 'نسبة الإنجاز لا يمكن أن تتجاوز 100'],
    },

    workDoneAr: {
      type: String,
      required: [true, 'وصف الأعمال المنفذة مطلوب'],
      trim: true,
      maxlength: 5000,
    },

    issuesAr: { type: String, default: '', maxlength: 3000 },
    nextStepsAr: { type: String, default: '', maxlength: 3000 },

    // Site conditions
    weatherAr: { type: String, default: null },
    manpowerCount: { type: Number, min: 0, default: null },
    equipmentUsedAr: { type: [String], default: [] },

    // Materials consumed on site that day
    materialsUsed: {
      type: [
        new mongoose.Schema(
          {
            material: { type: mongoose.Schema.Types.ObjectId, ref: 'Material', default: null },
            nameAr: { type: String, required: true },
            unit: { type: String, default: null },
            quantity: { type: Number, min: 0, required: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },

    photos: {
      type: [
        new mongoose.Schema(
          {
            url: { type: String, required: true },
            captionAr: { type: String, default: '' },
            takenAt: { type: Date, default: Date.now },
          },
          { _id: true }
        ),
      ],
      default: [],
    },

    // Consultant / owner sign-off
    isApproved: { type: Boolean, default: false },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    approvedAt: { type: Date, default: null },
    approvalNotesAr: { type: String, default: '', maxlength: 1000 },

    isRejected: { type: Boolean, default: false },
    rejectionReasonAr: { type: String, default: '', maxlength: 1000 },

    // Safety
    safetyIncidents: { type: Number, min: 0, default: 0 },
    safetyNotesAr: { type: String, default: '', maxlength: 2000 },
  },
  { timestamps: true }
);

reportSchema.index({ project: 1, reportDate: -1 });
reportSchema.index({ phase: 1, reportDate: -1 });
reportSchema.index({ reportedBy: 1, createdAt: -1 });
reportSchema.index({ isApproved: 1, project: 1 });

// One report per phase per day keeps the progress history unambiguous.
reportSchema.index(
  { project: 1, phase: 1, reportDate: 1 },
  { unique: true, name: 'one_report_per_phase_per_day', sparse: true }
);

reportSchema.pre('validate', function normalizeDate(next) {
  // Collapse the report date to midnight UTC so the uniqueness index above
  // works per calendar day rather than per timestamp.
  if (this.reportDate) {
    const d = new Date(this.reportDate);
    d.setUTCHours(0, 0, 0, 0);
    this.reportDate = d;
  }

  if (this.reportDate && this.reportDate.getTime() > Date.now() + 24 * 3600 * 1000) {
    this.invalidate('reportDate', 'لا يمكن تسجيل تقرير بتاريخ مستقبلي');
  }

  next();
});

reportSchema.pre('save', function stampApproval(next) {
  if (this.isModified('isApproved') && this.isApproved) {
    if (!this.approvedAt) this.approvedAt = new Date();
    this.isRejected = false;
  }
  if (this.isModified('isRejected') && this.isRejected) {
    this.isApproved = false;
    this.approvedAt = null;
  }
  next();
});

reportSchema.virtual('photoCount').get(function photoCount() {
  return (this.photos || []).length;
});

reportSchema.virtual('reviewState').get(function reviewState() {
  if (this.isApproved) return 'approved';
  if (this.isRejected) return 'rejected';
  return 'pending';
});

reportSchema.set('toJSON', { virtuals: true });

module.exports =
  mongoose.models.ProgressReport || mongoose.model('ProgressReport', reportSchema);
