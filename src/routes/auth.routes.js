// src/routes/auth.routes.js
// Exports two routers:
//   authRouter  -> mounted at /api/auth
//   pagesRouter -> mounted at /   (so the email link is ${BASE_URL}/verify-email)

const express = require('express');

const config = require('../config/env');
const ApiError = require('../utils/ApiError');
const { ok, created } = require('../utils/response');
const { pages } = require('../utils/pages');
const asyncHandler = require('../middleware/asyncHandler');
const { validateBody } = require('../middleware/validate');
const { authLimiter, emailLimiter } = require('../middleware/rateLimit');
const {
  signToken,
  requireAuth,
  requireVerified,
} = require('../middleware/auth');
const { attachSubscription, computeUsage } = require('../middleware/subscriptionGate');

const { User, Plan, Subscription, AuditLog, Notification } = require('../models');
const { passwordRule } = require('../domain/schema');
const { ROLES, SUBSCRIPTION_STATUS, values } = require('../domain/constants');
const mailer = require('../utils/mailer');
const subDomain = require('../domain/subscription');
const { actionsForRole } = require('../domain/permissions');

const authRouter = express.Router();
const pagesRouter = express.Router();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildUrl(path, params = {}) {
  const url = new URL(path, `${config.baseUrl}/`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: config.isProd,
  sameSite: 'lax',
  maxAge: 7 * 24 * 60 * 60 * 1000,
  path: '/',
};

function publicUser(user) {
  return {
    id: user._id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    city: user.city,
    companyName: user.companyName,
    isVerified: user.isVerified,
    createdAt: user.createdAt,
  };
}

/**
 * Give a brand-new user the default free plan immediately, so they are not
 * blocked behind a manual approval just to look around.
 */
async function grantDefaultPlan(user) {
  try {
    const plan = await Plan.findOne({ isDefault: true, isActive: true });
    if (!plan) return null;

    const now = new Date();
    const subscription = await Subscription.create({
      user: user._id,
      plan: plan._id,
      planSnapshot: {
        code: plan.code,
        nameAr: plan.nameAr,
        priceSAR: plan.priceSAR,
        durationDays: plan.durationDays,
        limits: plan.limits?.toObject ? plan.limits.toObject() : plan.limits,
      },
      status: SUBSCRIPTION_STATUS.ACTIVE,
      startsAt: now,
      endsAt: subDomain.computeEndDate(now, plan.durationDays),
      activatedAt: now,
      activationNote: 'تفعيل تلقائي للخطة المجانية عند التسجيل',
      paymentMethod: 'free',
      amountPaidSAR: 0,
    });

    user.activeSubscription = subscription._id;
    await user.save({ validateModifiedOnly: true });
    return subscription;
  } catch (err) {
    // Never block registration because the default plan could not be granted.
    console.error('[grantDefaultPlan] failed:', err.message);
    return null;
  }
}

// ===========================================================================
// POST /api/auth/register
// ===========================================================================

const registerRules = {
  name: { type: 'string', required: true, min: 2, max: 100, labelAr: 'الاسم' },
  email: { type: 'email', required: true, labelAr: 'البريد الإلكتروني' },
  password: passwordRule,
  phone: { type: 'phone', labelAr: 'رقم الجوال' },
  // `role` is accepted but admin is never assignable from a public endpoint.
  role: {
    type: 'enum',
    values: values(ROLES).filter((r) => r !== ROLES.ADMIN),
    default: ROLES.CLIENT,
    labelAr: 'نوع الحساب',
  },
  city: { type: 'string', max: 60, labelAr: 'المدينة' },
  companyName: { type: 'string', max: 200, labelAr: 'اسم الشركة' },
};

authRouter.post(
  '/register',
  authLimiter,
  validateBody(registerRules),
  asyncHandler(async (req, res) => {
    const { name, email, password, phone, role, city, companyName } = req.body;

    const existing = await User.findOne({ email });

    if (existing && existing.isVerified) {
      throw ApiError.conflict(
        'هذا البريد الإلكتروني مسجَّل بالفعل. يمكنك تسجيل الدخول أو استعادة كلمة المرور.',
        'EMAIL_IN_USE'
      );
    }

    // Registered before but never verified: refresh the account and resend.
    if (existing && !existing.isVerified) {
      existing.name = name;
      existing.password = password;
      if (phone) existing.phone = phone;
      if (city) existing.city = city;
      if (companyName) existing.companyName = companyName;

      const rawToken = existing.createVerificationToken();
      await existing.save();

      const mail = await mailer.sendVerificationEmail({
        to: existing.email,
        name: existing.name,
        verifyUrl: buildUrl('/verify-email', { token: rawToken }),
        ttlHours: config.verification.ttlHours,
      });

      return ok(res, {
        code: 'VERIFICATION_RESENT',
        message: mail.ok
          ? 'تم إرسال رابط تنشيط جديد إلى بريدك الإلكتروني. الرجاء التحقق من صندوق الوارد ومجلد البريد المزعج.'
          : 'تم تحديث حسابك، لكن تعذّر إرسال رسالة التنشيط حالياً. يمكنك طلب إعادة الإرسال بعد قليل.',
        data: { emailSent: mail.ok, user: publicUser(existing) },
      });
    }

    const user = new User({
      name,
      email,
      password,
      phone: phone || null,
      role,
      city: city || null,
      companyName: companyName || null,
      isVerified: false,
    });

    const rawToken = user.createVerificationToken();
    await user.save();

    await grantDefaultPlan(user);

    const mail = await mailer.sendVerificationEmail({
      to: user.email,
      name: user.name,
      verifyUrl: buildUrl('/verify-email', { token: rawToken }),
      ttlHours: config.verification.ttlHours,
    });

    await AuditLog.record({
      actor: user,
      action: 'user.register',
      entityType: 'User',
      entityId: user._id,
      changes: { role: { from: null, to: user.role } },
      req,
    });

    return created(res, {
      code: 'REGISTERED',
      message: mail.ok
        ? 'تم إنشاء حسابك بنجاح. أرسلنا رابط التنشيط إلى بريدك الإلكتروني، الرجاء تأكيده لتتمكن من تسجيل الدخول.'
        : 'تم إنشاء حسابك، لكن تعذّر إرسال رسالة التنشيط حالياً. يمكنك طلب إعادة الإرسال بعد قليل.',
      data: { emailSent: mail.ok, user: publicUser(user) },
    });
  })
);

// ===========================================================================
// GET /verify-email?token=...   (HTML — arrived here from the email)
// ===========================================================================

pagesRouter.get(
  '/verify-email',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');

    const token = req.query?.token;
    if (typeof token !== 'string' || token.trim() === '') {
      return res.status(400).type('html').send(pages.missingToken());
    }

    const user = await User.findOne({
      verificationTokenHash: User.hashToken(token.trim()),
    });

    if (!user) {
      // Either never existed or already consumed (the hash is wiped on success).
      return res.status(400).type('html').send(pages.invalidToken());
    }
    if (user.isVerified) {
      return res.status(200).type('html').send(pages.alreadyVerified());
    }
    if (
      user.verificationTokenExpires &&
      user.verificationTokenExpires.getTime() < Date.now()
    ) {
      return res.status(410).type('html').send(pages.expiredToken());
    }

    user.markVerified();
    await user.save({ validateModifiedOnly: true });

    await Notification.notify({
      user: user._id,
      type: 'system',
      titleAr: 'تم تأكيد بريدك الإلكتروني',
      bodyAr: 'حسابك مُنشَّط الآن ويمكنك استخدام جميع خدمات المنصة المتاحة في خطتك.',
      link: config.app.dashboardUrl,
    });

    await AuditLog.record({
      actor: user,
      action: 'user.verify_email',
      entityType: 'User',
      entityId: user._id,
      req,
    });

    return res.status(200).type('html').send(pages.verified(user.name));
  })
);

// JSON variant, for a frontend that renders its own confirmation screen.
authRouter.get(
  '/verify-email',
  asyncHandler(async (req, res) => {
    const token = req.query?.token;
    if (typeof token !== 'string' || !token.trim()) {
      throw ApiError.badRequest('رمز التحقق مفقود.', 'MISSING_TOKEN');
    }

    const user = await User.findOne({
      verificationTokenHash: User.hashToken(token.trim()),
    });

    if (!user) {
      throw ApiError.badRequest(
        'رابط التأكيد غير صالح أو تم استخدامه من قبل.',
        'INVALID_TOKEN'
      );
    }
    if (user.isVerified) {
      return ok(res, { code: 'ALREADY_VERIFIED', message: 'هذا الحساب مُنشَّط بالفعل.' });
    }
    if (
      user.verificationTokenExpires &&
      user.verificationTokenExpires.getTime() < Date.now()
    ) {
      throw ApiError.gone(
        'انتهت صلاحية رابط التأكيد. الرجاء طلب رابط جديد.',
        'TOKEN_EXPIRED'
      );
    }

    user.markVerified();
    await user.save({ validateModifiedOnly: true });

    return ok(res, {
      code: 'VERIFIED',
      message: 'تم تأكيد بريدك الإلكتروني بنجاح. يمكنك تسجيل الدخول الآن.',
    });
  })
);

// ===========================================================================
// POST /api/auth/login
// ===========================================================================

authRouter.post(
  '/login',
  authLimiter,
  validateBody({
    email: { type: 'email', required: true, labelAr: 'البريد الإلكتروني' },
    password: { type: 'string', required: true, trim: false, labelAr: 'كلمة المرور' },
  }),
  asyncHandler(async (req, res) => {
    const { email, password } = req.body;

    const user = await User.findOne({ email }).select('+password');

    // One identical message for "no such user" and "wrong password", so the
    // endpoint cannot be used to discover which emails are registered.
    if (!user || !(await user.comparePassword(password))) {
      throw ApiError.unauthorized(
        'البريد الإلكتروني أو كلمة المرور غير صحيحة.',
        'INVALID_CREDENTIALS'
      );
    }

    if (user.isSuspended) {
      throw ApiError.forbidden(
        'تم إيقاف هذا الحساب. الرجاء التواصل مع الدعم الفني.',
        'ACCOUNT_SUSPENDED',
        { reason: user.suspendedReason || null }
      );
    }

    // ----- The verification gate -----
    if (!user.isVerified) {
      throw ApiError.forbidden(
        'لم يتم تأكيد بريدك الإلكتروني بعد. الرجاء فتح رسالة التنشيط المُرسلة إلى بريدك ' +
          'والضغط على رابط التأكيد قبل تسجيل الدخول.',
        'EMAIL_NOT_VERIFIED',
        { needsVerification: true, email: user.email }
      );
    }

    user.lastLoginAt = new Date();
    await user.save({ validateModifiedOnly: true });

    const token = signToken(user);
    res.cookie('token', token, COOKIE_OPTIONS);

    return ok(res, {
      code: 'LOGGED_IN',
      message: `مرحباً بك ${user.name}، تم تسجيل الدخول بنجاح.`,
      data: {
        token,
        user: publicUser(user),
        permissions: actionsForRole(user.role),
      },
    });
  })
);

// ===========================================================================
// POST /api/auth/logout
// ===========================================================================

authRouter.post('/logout', (req, res) => {
  res.clearCookie('token', { ...COOKIE_OPTIONS, maxAge: undefined });
  return ok(res, { code: 'LOGGED_OUT', message: 'تم تسجيل الخروج بنجاح.' });
});

// ===========================================================================
// GET /api/auth/me
// ===========================================================================

authRouter.get(
  '/me',
  requireAuth,
  attachSubscription,
  asyncHandler(async (req, res) => {
    const usage = await computeUsage(req.user._id);
    const limits =
      req.subscription?.planSnapshot?.limits || req.subscription?.plan?.limits || {};

    return ok(res, {
      data: {
        user: publicUser(req.user),
        permissions: actionsForRole(req.user.role),
        subscription: req.subscription
          ? {
              id: req.subscription._id,
              status: req.subscription.status,
              planNameAr:
                req.subscription.planSnapshot?.nameAr || req.subscription.plan?.nameAr || null,
              startsAt: req.subscription.startsAt,
              endsAt: req.subscription.endsAt,
              daysRemaining: req.subscriptionAccess?.daysRemaining ?? null,
              state: req.subscriptionAccess?.state,
              allowed: req.subscriptionAccess?.allowed,
              warning: req.subscriptionAccess?.message || '',
            }
          : null,
        usage: subDomain.describeUsage(limits, usage),
      },
    });
  })
);

// ===========================================================================
// POST /api/auth/resend-verification
// ===========================================================================

authRouter.post(
  '/resend-verification',
  emailLimiter,
  validateBody({ email: { type: 'email', required: true, labelAr: 'البريد الإلكتروني' } }),
  asyncHandler(async (req, res) => {
    // Deliberately vague: never reveal whether an email is registered.
    const genericResponse = {
      code: 'RESEND_PROCESSED',
      message:
        'إذا كان هذا البريد مسجَّلاً وغير مُنشَّط، فقد أرسلنا إليه رابط تنشيط جديداً. ' +
        'الرجاء التحقق من صندوق الوارد ومجلد البريد المزعج.',
    };

    const user = await User.findOne({ email: req.body.email });
    if (!user || user.isVerified) return ok(res, genericResponse);

    const lastSent = user.verificationEmailSentAt?.getTime() || 0;
    const waitMs = config.verification.resendCooldownMs - (Date.now() - lastSent);
    if (waitMs > 0) {
      throw ApiError.tooMany(
        `الرجاء الانتظار ${Math.ceil(waitMs / 1000)} ثانية قبل طلب رسالة تنشيط جديدة.`,
        'RESEND_COOLDOWN',
        { retryAfterSeconds: Math.ceil(waitMs / 1000) }
      );
    }

    const rawToken = user.createVerificationToken();
    await user.save({ validateModifiedOnly: true });

    await mailer.sendVerificationEmail({
      to: user.email,
      name: user.name,
      verifyUrl: buildUrl('/verify-email', { token: rawToken }),
      ttlHours: config.verification.ttlHours,
    });

    return ok(res, genericResponse);
  })
);

// ===========================================================================
// POST /api/auth/forgot-password
// ===========================================================================

authRouter.post(
  '/forgot-password',
  emailLimiter,
  validateBody({ email: { type: 'email', required: true, labelAr: 'البريد الإلكتروني' } }),
  asyncHandler(async (req, res) => {
    const genericResponse = {
      code: 'RESET_PROCESSED',
      message:
        'إذا كان هذا البريد مسجَّلاً لدينا، فقد أرسلنا إليه رابط إعادة تعيين كلمة المرور.',
    };

    const user = await User.findOne({ email: req.body.email });
    if (!user || user.isSuspended) return ok(res, genericResponse);

    const rawToken = user.createPasswordResetToken();
    await user.save({ validateModifiedOnly: true });

    await mailer.sendPasswordResetEmail({
      to: user.email,
      name: user.name,
      resetUrl: buildUrl('/reset-password.html', { token: rawToken }),
      ttlMinutes: config.passwordReset.ttlMinutes,
    });

    return ok(res, genericResponse);
  })
);

// ===========================================================================
// POST /api/auth/reset-password
// ===========================================================================

authRouter.post(
  '/reset-password',
  authLimiter,
  validateBody({
    token: { type: 'string', required: true, labelAr: 'رمز إعادة التعيين' },
    password: passwordRule,
  }),
  asyncHandler(async (req, res) => {
    const user = await User.findOne({
      passwordResetTokenHash: User.hashToken(req.body.token.trim()),
    });

    if (!user) {
      throw ApiError.badRequest(
        'رابط إعادة التعيين غير صالح أو تم استخدامه من قبل.',
        'INVALID_RESET_TOKEN'
      );
    }
    if (user.passwordResetExpires && user.passwordResetExpires.getTime() < Date.now()) {
      throw ApiError.gone(
        'انتهت صلاحية رابط إعادة التعيين. الرجاء طلب رابط جديد.',
        'RESET_TOKEN_EXPIRED'
      );
    }

    user.password = req.body.password;
    user.clearPasswordReset();

    // A successful reset proves control of the inbox, so verify the account.
    if (!user.isVerified) user.markVerified();

    await user.save();

    await AuditLog.record({
      actor: user,
      action: 'user.reset_password',
      entityType: 'User',
      entityId: user._id,
      req,
    });

    return ok(res, {
      code: 'PASSWORD_RESET',
      message: 'تم تغيير كلمة المرور بنجاح. يمكنك تسجيل الدخول بكلمة المرور الجديدة.',
    });
  })
);

// ===========================================================================
// POST /api/auth/change-password
// ===========================================================================

authRouter.post(
  '/change-password',
  requireAuth,
  requireVerified,
  validateBody({
    currentPassword: { type: 'string', required: true, trim: false, labelAr: 'كلمة المرور الحالية' },
    newPassword: { ...passwordRule, labelAr: 'كلمة المرور الجديدة' },
  }),
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.user._id).select('+password');

    if (!(await user.comparePassword(req.body.currentPassword))) {
      throw ApiError.unauthorized('كلمة المرور الحالية غير صحيحة.', 'WRONG_PASSWORD');
    }
    if (req.body.currentPassword === req.body.newPassword) {
      throw ApiError.badRequest(
        'كلمة المرور الجديدة يجب أن تكون مختلفة عن الحالية.',
        'SAME_PASSWORD'
      );
    }

    user.password = req.body.newPassword;
    await user.save();

    res.clearCookie('token', { ...COOKIE_OPTIONS, maxAge: undefined });

    await AuditLog.record({
      actor: user,
      action: 'user.change_password',
      entityType: 'User',
      entityId: user._id,
      req,
    });

    return ok(res, {
      code: 'PASSWORD_CHANGED',
      message: 'تم تغيير كلمة المرور بنجاح. الرجاء تسجيل الدخول مرة أخرى.',
    });
  })
);

// ===========================================================================
// PATCH /api/auth/profile
// ===========================================================================

authRouter.patch(
  '/profile',
  requireAuth,
  requireVerified,
  validateBody(
    {
      name: { type: 'string', min: 2, max: 100, labelAr: 'الاسم' },
      phone: { type: 'phone', nullable: true, labelAr: 'رقم الجوال' },
      city: { type: 'string', max: 60, nullable: true, labelAr: 'المدينة' },
      companyName: { type: 'string', max: 200, nullable: true, labelAr: 'اسم الشركة' },
    },
    { partial: true }
  ),
  asyncHandler(async (req, res) => {
    // Only the whitelisted fields above can reach the document — `role`,
    // `isVerified` and `isSuspended` are not assignable here.
    Object.assign(req.user, req.body);
    await req.user.save({ validateModifiedOnly: true });

    return ok(res, {
      code: 'PROFILE_UPDATED',
      message: 'تم تحديث بياناتك بنجاح.',
      data: { user: publicUser(req.user) },
    });
  })
);

module.exports = { authRouter, pagesRouter, publicUser, buildUrl, COOKIE_OPTIONS };
