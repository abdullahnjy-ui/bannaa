// src/models/User.js
const mongoose = require('mongoose');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const { ROLES, values } = require('../domain/constants');
const { normalizeSaudiMobile, isEmail } = require('../domain/validators');
const config = require('../config/env');

const BCRYPT_ROUNDS = 12;

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'الاسم مطلوب'],
      trim: true,
      minlength: [2, 'الاسم قصير جداً'],
      maxlength: [100, 'الاسم طويل جداً'],
    },

    email: {
      type: String,
      required: [true, 'البريد الإلكتروني مطلوب'],
      unique: true,
      lowercase: true,
      trim: true,
      validate: {
        validator: isEmail,
        message: 'صيغة البريد الإلكتروني غير صحيحة',
      },
    },

    password: {
      type: String,
      required: [true, 'كلمة المرور مطلوبة'],
      select: false, // excluded unless .select('+password')
    },

    phone: {
      type: String,
      default: null,
      // Stored normalized as +9665XXXXXXXX by the pre-save hook.
      validate: {
        validator: (v) => v === null || v === '' || normalizeSaudiMobile(v) !== null,
        message: 'رقم الجوال غير صحيح. الصيغة المتوقعة: 05XXXXXXXX',
      },
    },

    role: {
      type: String,
      enum: { values: values(ROLES), message: 'نوع الحساب غير صحيح' },
      default: ROLES.CLIENT,
    },

    city: { type: String, trim: true, default: null },
    companyName: { type: String, trim: true, default: null },

    // ----- Email verification -----
    isVerified: { type: Boolean, default: false },
    verificationTokenHash: { type: String, default: null },
    verificationTokenExpires: { type: Date, default: null },
    verificationEmailSentAt: { type: Date, default: null },
    verifiedAt: { type: Date, default: null },

    // ----- Password reset -----
    passwordResetTokenHash: { type: String, default: null },
    passwordResetExpires: { type: Date, default: null },
    passwordChangedAt: { type: Date, default: null },

    // ----- Account state -----
    // An admin can suspend an account without deleting its data.
    isSuspended: { type: Boolean, default: false },
    suspendedReason: { type: String, default: null },
    lastLoginAt: { type: Date, default: null },

    // Denormalized pointer to the currently effective subscription.
    activeSubscription: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Subscription',
      default: null,
    },
  },
  { timestamps: true }
);

// ---------------------------------------------------------------------------
// Indexes
// ---------------------------------------------------------------------------
// `email` already has a unique index from `unique: true`; declaring it again
// here would make Mongoose warn about a duplicate index.
userSchema.index({ verificationTokenHash: 1 }, { sparse: true });
userSchema.index({ passwordResetTokenHash: 1 }, { sparse: true });
userSchema.index({ role: 1, isVerified: 1 });
userSchema.index({ createdAt: -1 });

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

userSchema.pre('save', function normalizePhone(next) {
  if (this.isModified('phone') && this.phone) {
    const normalized = normalizeSaudiMobile(this.phone);
    if (normalized) this.phone = normalized;
  }
  next();
});

userSchema.pre('save', async function hashPassword(next) {
  if (!this.isModified('password')) return next();
  try {
    this.password = await bcrypt.hash(this.password, BCRYPT_ROUNDS);
    // Skip on first creation so freshly registered users aren't forced to
    // re-login by a token issued in the same second.
    if (!this.isNew) this.passwordChangedAt = new Date(Date.now() - 1000);
    return next();
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

userSchema.methods.comparePassword = function comparePassword(plain) {
  if (!this.password) {
    throw new Error(
      "comparePassword requires the password field: use .select('+password')"
    );
  }
  return bcrypt.compare(String(plain), this.password);
};

userSchema.statics.hashToken = function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
};

/** Returns the PLAIN token for the email link; stores only its hash. */
userSchema.methods.createVerificationToken = function createVerificationToken() {
  const rawToken = crypto.randomBytes(32).toString('hex');
  this.verificationTokenHash = this.constructor.hashToken(rawToken);
  this.verificationTokenExpires = new Date(
    Date.now() + config.verification.ttlHours * 60 * 60 * 1000
  );
  this.verificationEmailSentAt = new Date();
  return rawToken;
};

userSchema.methods.markVerified = function markVerified() {
  this.isVerified = true;
  this.verifiedAt = new Date();
  this.verificationTokenHash = null;
  this.verificationTokenExpires = null;
};

userSchema.methods.createPasswordResetToken = function createPasswordResetToken() {
  const rawToken = crypto.randomBytes(32).toString('hex');
  this.passwordResetTokenHash = this.constructor.hashToken(rawToken);
  this.passwordResetExpires = new Date(
    Date.now() + config.passwordReset.ttlMinutes * 60 * 1000
  );
  return rawToken;
};

userSchema.methods.clearPasswordReset = function clearPasswordReset() {
  this.passwordResetTokenHash = null;
  this.passwordResetExpires = null;
};

/** True when a JWT issued at `iat` predates the last password change. */
userSchema.methods.passwordChangedAfter = function passwordChangedAfter(jwtIssuedAtSeconds) {
  if (!this.passwordChangedAt) return false;
  const changedAtSeconds = Math.floor(this.passwordChangedAt.getTime() / 1000);
  return changedAtSeconds > Number(jwtIssuedAtSeconds);
};

// Never leak secrets through res.json(user)
userSchema.set('toJSON', {
  virtuals: true,
  transform(_doc, ret) {
    delete ret.password;
    delete ret.verificationTokenHash;
    delete ret.verificationTokenExpires;
    delete ret.verificationEmailSentAt;
    delete ret.passwordResetTokenHash;
    delete ret.passwordResetExpires;
    delete ret.passwordChangedAt;
    delete ret.__v;
    return ret;
  },
});

module.exports = mongoose.models.User || mongoose.model('User', userSchema);
