// src/middleware/subscriptionGate.js
// يفرض حالة الاشتراك وحدود الباقة، بالاعتماد على المنطق المُختبر في
// src/domain/subscription.js والعدّادات المُسجَّلة في src/domain/usage.js.

const config = require('../config/env');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('./asyncHandler');
const { Subscription, Plan } = require('../models');
const subDomain = require('../domain/subscription');
const usage = require('../domain/usage');
const {
  SUBSCRIPTION_STATUS,
  ROLES,
  UNLIMITED,
  LIMIT_LABELS_AR,
  LIMIT_KEYS,
} = require('../domain/constants');

/**
 * الاشتراك الذي يحكم المستخدم الآن: النشط إن وُجد، وإلا الأحدث
 * (حتى تظهر رسالة صحيحة لحالات "معلّق" و"منتهٍ").
 */
async function loadEffectiveSubscription(userId) {
  const active = await Subscription.findOne({
    user: userId,
    status: SUBSCRIPTION_STATUS.ACTIVE,
  })
    .sort({ endsAt: -1 })
    .populate('plan');

  if (active) return active;

  return Subscription.findOne({ user: userId }).sort({ createdAt: -1 }).populate('plan');
}

/** يُرفق الاشتراك وحالة الوصول بدون أن يحجب الطلب. */
const attachSubscription = asyncHandler(async (req, _res, next) => {
  if (!req.user) return next();

  const subscription = await loadEffectiveSubscription(req.user._id);
  req.subscription = subscription;
  req.subscriptionAccess = subDomain.evaluateAccess({
    subscription,
    now: new Date(),
    graceDays: config.business.subscriptionGraceDays,
  });

  return next();
});

/** يحجب الطلب إن لم يكن هناك اشتراك يمنح الوصول. المشرف يمرّ دائماً. */
const requireActiveSubscription = asyncHandler(async (req, _res, next) => {
  if (!req.user) {
    throw ApiError.unauthorized('الرجاء تسجيل الدخول للمتابعة.', 'NO_TOKEN');
  }
  if (req.user.role === ROLES.ADMIN) return next();

  if (!req.subscriptionAccess) {
    req.subscription = await loadEffectiveSubscription(req.user._id);
    req.subscriptionAccess = subDomain.evaluateAccess({
      subscription: req.subscription,
      now: new Date(),
      graceDays: config.business.subscriptionGraceDays,
    });
  }

  const access = req.subscriptionAccess;
  if (!access.allowed) {
    throw ApiError.forbidden(access.message, 'SUBSCRIPTION_REQUIRED', {
      subscriptionState: access.state,
      endsAt: access.endsAt,
      daysRemaining: access.daysRemaining,
    });
  }

  return next();
});

// ---------------------------------------------------------------------------
// حدود الباقة
// ---------------------------------------------------------------------------

/** الحدود من نسخة الخطة المحفوظة، وإلا من الخطة الحيّة، وإلا من الخطة الافتراضية. */
async function resolveLimits(subscription) {
  if (subscription?.planSnapshot?.limits) return subscription.planSnapshot.limits;
  if (subscription?.plan?.limits) return subscription.plan.limits;

  const defaultPlan = await Plan.findOne({ isDefault: true, isActive: true });
  return defaultPlan?.limits || {};
}

/** المزايا المفتوحة لهذا الاشتراك. */
async function resolveFeatures(subscription) {
  if (subscription?.planSnapshot?.features) return subscription.planSnapshot.features;
  if (subscription?.plan?.features) return subscription.plan.features;

  const defaultPlan = await Plan.findOne({ isDefault: true, isActive: true });
  return defaultPlan?.features || {};
}

/**
 * يمنع إنشاء عنصر جديد عند بلوغ حد الباقة.
 *
 *   router.post('/apps', requireActiveSubscription, enforcePlanLimit('apps'), handler)
 *
 * ملاحظة مهمة: إن لم يكن هناك عدّاد مُسجَّل لهذا البُعد في usage.js، فسيُحتسب
 * الاستهلاك صفراً — أي أن الحد **لن يُفرض فعلياً**. سكربت `npm run verify`
 * يخبرك بأي بُعد ناقص.
 */
function enforcePlanLimit(limitKey) {
  return asyncHandler(async (req, _res, next) => {
    if (!req.user) {
      throw ApiError.unauthorized('الرجاء تسجيل الدخول للمتابعة.', 'NO_TOKEN');
    }
    if (req.user.role === ROLES.ADMIN) return next();

    const subscription = req.subscription ?? (await loadEffectiveSubscription(req.user._id));
    const limits = await resolveLimits(subscription);
    const limit = limits?.[limitKey] ?? UNLIMITED;

    const current = await usage.count(limitKey, req.user._id);

    const check = subDomain.checkLimit({
      limit,
      current,
      resourceLabelAr: LIMIT_LABELS_AR[limitKey] || limitKey,
    });

    if (!check.allowed) {
      throw ApiError.forbidden(check.message, 'PLAN_LIMIT_REACHED', {
        resource: limitKey,
        limit: check.limit,
        current: check.current,
        enforced: usage.has(limitKey),
      });
    }

    req.planLimitCheck = check;
    return next();
  });
}

/**
 * يفرض سقف طول النص (promptChars) — حد تحقق لا عدّاد.
 * استخدمه على مسار التوليد:
 *
 *   router.post('/generate', requireActiveSubscription, enforcePromptLimit('prompt'), handler)
 */
function enforcePromptLimit(bodyField = 'prompt') {
  return asyncHandler(async (req, _res, next) => {
    if (!req.user) {
      throw ApiError.unauthorized('الرجاء تسجيل الدخول للمتابعة.', 'NO_TOKEN');
    }
    if (req.user.role === ROLES.ADMIN) return next();

    const text = req.body?.[bodyField];
    if (typeof text !== 'string') return next();

    const subscription = req.subscription ?? (await loadEffectiveSubscription(req.user._id));
    const limits = await resolveLimits(subscription);
    const max = limits?.[LIMIT_KEYS.PROMPT_CHARS];

    if (max === undefined || max === null || max === UNLIMITED) return next();

    if (text.length > max) {
      throw ApiError.badRequest(
        `طول الوصف (${text.length} حرفاً) يتجاوز حد باقتك (${max} حرفاً). ` +
          'يمكنك اختصار الوصف أو ترقية الباقة.',
        'PROMPT_TOO_LONG',
        { length: text.length, limit: max }
      );
    }

    return next();
  });
}

/**
 * يفرض ميزة مفتوحة بالباقة (نطاق خاص، تطبيقات خاصة، ...).
 *
 *   router.post('/apps/:id/domain', requireFeature('customDomain'), handler)
 */
function requireFeature(featureKey) {
  return asyncHandler(async (req, _res, next) => {
    if (!req.user) {
      throw ApiError.unauthorized('الرجاء تسجيل الدخول للمتابعة.', 'NO_TOKEN');
    }
    if (req.user.role === ROLES.ADMIN) return next();

    const subscription = req.subscription ?? (await loadEffectiveSubscription(req.user._id));
    const features = await resolveFeatures(subscription);

    if (!features?.[featureKey]) {
      const { FEATURE_LABELS_AR } = require('../domain/constants');
      throw ApiError.forbidden(
        `ميزة "${FEATURE_LABELS_AR[featureKey] || featureKey}" غير متاحة في باقتك الحالية.`,
        'FEATURE_NOT_IN_PLAN',
        { feature: featureKey }
      );
    }

    return next();
  });
}

/** الاستهلاك الحالي لكل الأبعاد — لصفحة الباقات. */
async function computeUsage(userId) {
  return usage.countAll(userId);
}

module.exports = {
  loadEffectiveSubscription,
  attachSubscription,
  requireActiveSubscription,
  enforcePlanLimit,
  enforcePromptLimit,
  requireFeature,
  computeUsage,
  resolveLimits,
  resolveFeatures,
};
