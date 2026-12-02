// src/models/AuditLog.js
// Append-only trail of consequential actions: who did what, to which record,
// and what changed. Admin-readable only.

const mongoose = require('mongoose');

const auditSchema = new mongoose.Schema(
  {
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    actorEmail: { type: String, default: null }, // kept even if the user is deleted
    actorRole: { type: String, default: null },

    action: {
      type: String,
      required: true,
      trim: true,
      // e.g. 'subscription.activate', 'app.deploy', 'user.suspend'
    },

    entityType: { type: String, default: null }, // 'Subscription', 'App', 'User', ...
    entityId: { type: mongoose.Schema.Types.ObjectId, default: null },

    // Only the fields that actually changed, never whole documents and
    // never secrets (see SENSITIVE_KEYS below).
    changes: { type: mongoose.Schema.Types.Mixed, default: null },

    ip: { type: String, default: null },
    userAgent: { type: String, default: null },

    status: {
      type: String,
      enum: ['success', 'failure'],
      default: 'success',
    },
    errorMessage: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

auditSchema.index({ createdAt: -1 });
auditSchema.index({ actor: 1, createdAt: -1 });
auditSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });
auditSchema.index({ action: 1, createdAt: -1 });

// Keep two years of history, then expire.
auditSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2 * 365 * 24 * 60 * 60 });

// Never write these into the trail, whatever the caller passes.
const SENSITIVE_KEYS = new Set([
  'password',
  'passwordConfirm',
  'token',
  'verificationTokenHash',
  'passwordResetTokenHash',
  'iban',
  'authorization',
]);

function redact(value, depth = 0) {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEYS.has(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redact(val, depth + 1);
    }
  }
  return out;
}

/**
 * Record an action. Never throws — an audit failure must not break the
 * request that triggered it.
 */
auditSchema.statics.record = async function record({
  actor = null,
  action,
  entityType = null,
  entityId = null,
  changes = null,
  req = null,
  status = 'success',
  errorMessage = null,
} = {}) {
  try {
    if (!action) return null;

    return await this.create({
      actor: actor?._id || actor || null,
      actorEmail: actor?.email || null,
      actorRole: actor?.role || null,
      action,
      entityType,
      entityId,
      changes: changes ? redact(changes) : null,
      ip: req?.ip || null,
      userAgent: req?.get ? String(req.get('user-agent') || '').slice(0, 300) : null,
      status,
      errorMessage,
    });
  } catch (err) {
    console.error('[AuditLog.record] failed:', err.message);
    return null;
  }
};

/** Shallow diff of two objects, limited to the keys given. */
auditSchema.statics.diff = function diff(before = {}, after = {}, keys = null) {
  const fields = keys || [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const changes = {};

  for (const key of fields) {
    const from = before?.[key];
    const to = after?.[key];
    const same =
      from instanceof Date && to instanceof Date
        ? from.getTime() === to.getTime()
        : JSON.stringify(from) === JSON.stringify(to);
    if (!same) changes[key] = { from, to };
  }

  return Object.keys(changes).length > 0 ? changes : null;
};

module.exports = mongoose.models.AuditLog || mongoose.model('AuditLog', auditSchema);
