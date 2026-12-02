// src/models/Notification.js
const mongoose = require('mongoose');
const { NOTIFICATION_TYPES, values } = require('../domain/constants');

const notificationSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    type: {
      type: String,
      enum: { values: values(NOTIFICATION_TYPES), message: 'نوع الإشعار غير صحيح' },
      required: true,
    },

    titleAr: { type: String, required: true, trim: true, maxlength: 200 },
    bodyAr: { type: String, default: '', maxlength: 1000 },

    // Where clicking the notification takes the user.
    link: { type: String, default: null },

    // Loose reference to whatever the notification is about.
    entityType: { type: String, default: null },
    entityId: { type: mongoose.Schema.Types.ObjectId, default: null },

    isRead: { type: Boolean, default: false },
    readAt: { type: Date, default: null },

    emailSent: { type: Boolean, default: false },
    emailSentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

notificationSchema.index({ user: 1, isRead: 1, createdAt: -1 });
notificationSchema.index({ user: 1, createdAt: -1 });

// Notifications are transient; drop them after 90 days so the collection
// does not grow without bound.
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

notificationSchema.pre('save', function stampRead(next) {
  if (this.isModified('isRead') && this.isRead && !this.readAt) {
    this.readAt = new Date();
  }
  next();
});

/** Create a notification without letting a failure break the caller's flow. */
notificationSchema.statics.notify = async function notify(payload) {
  try {
    return await this.create(payload);
  } catch (err) {
    console.error('[Notification.notify] failed:', err.message);
    return null;
  }
};

/** Fan out one notification to several users. */
notificationSchema.statics.notifyMany = async function notifyMany(userIds, payload) {
  const ids = [...new Set((userIds || []).filter(Boolean).map(String))];
  if (ids.length === 0) return [];
  try {
    return await this.insertMany(
      ids.map((user) => ({ ...payload, user })),
      { ordered: false }
    );
  } catch (err) {
    console.error('[Notification.notifyMany] failed:', err.message);
    return [];
  }
};

notificationSchema.set('toJSON', { virtuals: true });

module.exports =
  mongoose.models.Notification || mongoose.model('Notification', notificationSchema);
