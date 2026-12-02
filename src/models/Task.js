// src/models/Task.js
const mongoose = require('mongoose');
const { TASK_STATUS, PRIORITY, values } = require('../domain/constants');

const checklistItemSchema = new mongoose.Schema(
  {
    textAr: { type: String, required: true, trim: true, maxlength: 300 },
    done: { type: Boolean, default: false },
    doneAt: { type: Date, default: null },
  },
  { _id: true }
);

const taskSchema = new mongoose.Schema(
  {
    project: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Project',
      required: true,
    },

    phase: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Phase',
      default: null,
    },

    titleAr: {
      type: String,
      required: [true, 'عنوان المهمة مطلوب'],
      trim: true,
      maxlength: 250,
    },

    descriptionAr: { type: String, default: '', maxlength: 3000 },

    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },

    status: {
      type: String,
      enum: { values: values(TASK_STATUS), message: 'حالة المهمة غير صحيحة' },
      default: TASK_STATUS.TODO,
    },

    priority: {
      type: String,
      enum: { values: values(PRIORITY), message: 'الأولوية غير صحيحة' },
      default: PRIORITY.MEDIUM,
    },

    // Optional explicit percentage; otherwise inferred from status.
    progressPercent: { type: Number, min: 0, max: 100, default: null },

    startDate: { type: Date, default: null },
    dueDate: { type: Date, default: null },
    completedAt: { type: Date, default: null },

    estimatedHours: { type: Number, min: 0, default: null },
    actualHours: { type: Number, min: 0, default: null },

    checklist: { type: [checklistItemSchema], default: [] },

    blockedReasonAr: { type: String, default: '', maxlength: 500 },

    tagsAr: { type: [String], default: [] },
  },
  { timestamps: true }
);

taskSchema.index({ project: 1, status: 1 });
taskSchema.index({ phase: 1, status: 1 });
taskSchema.index({ assignedTo: 1, status: 1, dueDate: 1 });
taskSchema.index({ dueDate: 1 });

taskSchema.pre('save', function syncCompletion(next) {
  if (this.isModified('status')) {
    if (this.status === TASK_STATUS.DONE) {
      if (!this.completedAt) this.completedAt = new Date();
      this.progressPercent = 100;
      this.blockedReasonAr = '';
    } else {
      // Moving a task out of "done" clears the completion stamp, otherwise
      // reopened tasks keep counting as finished in reports.
      this.completedAt = null;
      if (this.progressPercent === 100) this.progressPercent = null;
    }
  }
  next();
});

taskSchema.virtual('isOverdue').get(function isOverdue() {
  if (!this.dueDate || this.status === TASK_STATUS.DONE) return false;
  return this.dueDate.getTime() < Date.now();
});

taskSchema.virtual('checklistProgress').get(function checklistProgress() {
  const items = this.checklist || [];
  if (items.length === 0) return null;
  const done = items.filter((i) => i.done).length;
  return Math.round((done / items.length) * 1000) / 10;
});

taskSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.models.Task || mongoose.model('Task', taskSchema);
