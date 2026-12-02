// src/routes/admin.routes.js
// الإدارة: المستخدمون، تفعيل الاشتراكات، الباقات، الإحصاءات، سجل التدقيق.

const express = require('express');

const ApiError = require('../utils/ApiError');
const { ok, created, paginated, parsePagination } = require('../utils/response');
const asyncHandler = require('../middleware/asyncHandler');
const { requireAuth, requireVerified, requireAdmin } = require('../middleware/auth');
const {
  validateBody,
  validateBodyPartial,
  validateQuery,
  validateParams,
  idParamRules,
} = require('../middleware/validate');

const { User, Plan, Subscription, AuditLog, Notification } = require('../models');

const subDomain = require('../domain/subscription');
const usage = require('../domain/usage');
const {
  ROLES,
  SUBSCRIPTION_STATUS,
  LIMIT_KEYS,
  FEATURE_KEYS,
  values,
} = require('../domain/constants');
const { escapeRegex } = require('../domain/validators');
const { formatSAR } = require('../domain/pricing');
const mailer = require('../utils/mailer');
const config = require('../config/env');

const router = express.Router();
router.use(requireAuth, requireVerified, requireAdmin);

// ===========================================================================
// المستخدمون
// ===========================================================================

router.get(
  '/users',
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 100 },
    role: { type: 'enum', values: values(ROLES) },
    verified: { type: 'boolean' },
    suspended: { type: 'boolean' },
    q: { type: 'string', max: 100 },
  }),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);

    const filter = {};
    if (req.query.role) filter.role = req.query.role;
    if (req.query.verified !== undefined) filter.isVerified = req.query.verified;
    if (req.query.suspended !== undefined) filter.isSuspended = req.query.suspended;
    if (req.query.q) {
      const pattern = new RegExp(escapeRegex(req.query.q), 'i');
      filter.$or = [{ name: pattern }, { email: pattern }, { companyName: pattern }];
    }

    const [items, total] = await Promise.all([
      User.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .select('name email phone role city companyName isVerified isSuspended lastLoginAt createdAt')
        .lean(),
      User.countDocuments(filter),
    ]);

    return paginated(res, { items, total, page, limit });
  })
);

router.get(
  '/users/:id',
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);
    if (!user) throw ApiError.notFound('المستخدم غير موجود.', 'USER_NOT_FOUND');

    const [subscriptions, currentUsage] = await Promise.all([
      Subscription.find({ user: user._id })
        .sort({ createdAt: -1 })
        .populate('plan', 'nameAr code priceSAR'),
      usage.countAll(user._id),
    ]);

    return ok(res, { data: { user, subscriptions, usage: currentUsage } });
  })
);

router.post(
  '/users/:id/suspend',
  validateParams(idParamRules),
  validateBody({
    reasonAr: { type: 'string', required: true, min: 5, max: 500, labelAr: 'سبب الإيقاف' },
  }),
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);
    if (!user) throw ApiError.notFound('المستخدم غير موجود.', 'USER_NOT_FOUND');

    if (String(user._id) === String(req.user._id)) {
      throw ApiError.badRequest('لا يمكنك إيقاف حسابك الخاص.', 'CANNOT_SUSPEND_SELF');
    }
    if (user.role === ROLES.ADMIN) {
      throw ApiError.forbidden(
        'لا يمكن إيقاف حساب مشرف. الرجاء تغيير دوره أولاً.',
        'CANNOT_SUSPEND_ADMIN'
      );
    }

    user.isSuspended = true;
    user.suspendedReason = req.body.reasonAr;
    await user.save({ validateModifiedOnly: true });

    await AuditLog.record({
      actor: req.user,
      action: 'admin.user_suspend',
      entityType: 'User',
      entityId: user._id,
      changes: { isSuspended: { from: false, to: true }, reason: req.body.reasonAr },
      req,
    });

    return ok(res, { code: 'USER_SUSPENDED', message: `تم إيقاف حساب ${user.name}.` });
  })
);

router.post(
  '/users/:id/unsuspend',
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);
    if (!user) throw ApiError.notFound('المستخدم غير موجود.', 'USER_NOT_FOUND');

    user.isSuspended = false;
    user.suspendedReason = null;
    await user.save({ validateModifiedOnly: true });

    await AuditLog.record({
      actor: req.user,
      action: 'admin.user_unsuspend',
      entityType: 'User',
      entityId: user._id,
      req,
    });

    return ok(res, { code: 'USER_UNSUSPENDED', message: `تم إعادة تنشيط حساب ${user.name}.` });
  })
);

router.patch(
  '/users/:id/role',
  validateParams(idParamRules),
  validateBody({
    role: { type: 'enum', values: values(ROLES), required: true, labelAr: 'الدور' },
  }),
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);
    if (!user) throw ApiError.notFound('المستخدم غير موجود.', 'USER_NOT_FOUND');

    if (String(user._id) === String(req.user._id)) {
      throw ApiError.badRequest('لا يمكنك تغيير دورك الخاص.', 'CANNOT_CHANGE_OWN_ROLE');
    }

    // لا تترك المنصة بلا مشرف.
    if (user.role === ROLES.ADMIN && req.body.role !== ROLES.ADMIN) {
      const adminCount = await User.countDocuments({ role: ROLES.ADMIN });
      if (adminCount <= 1) {
        throw ApiError.conflict(
          'لا يمكن إزالة آخر مشرف في المنصة. الرجاء تعيين مشرف آخر أولاً.',
          'LAST_ADMIN'
        );
      }
    }

    const previous = user.role;
    user.role = req.body.role;
    await user.save({ validateModifiedOnly: true });

    await AuditLog.record({
      actor: req.user,
      action: 'admin.user_role_change',
      entityType: 'User',
      entityId: user._id,
      changes: { role: { from: previous, to: user.role } },
      req,
    });

    return ok(res, {
      code: 'ROLE_UPDATED',
      message: `تم تغيير دور ${user.name} إلى ${user.role}.`,
    });
  })
);

/** تأكيد البريد يدوياً، لمستخدم لم تصله الرسالة. */
router.post(
  '/users/:id/verify',
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);
    if (!user) throw ApiError.notFound('المستخدم غير موجود.', 'USER_NOT_FOUND');
    if (user.isVerified) {
      throw ApiError.badRequest('هذا الحساب مُنشَّط بالفعل.', 'ALREADY_VERIFIED');
    }

    user.markVerified();
    await user.save({ validateModifiedOnly: true });

    await AuditLog.record({
      actor: req.user,
      action: 'admin.user_manual_verify',
      entityType: 'User',
      entityId: user._id,
      req,
    });

    return ok(res, { code: 'USER_VERIFIED', message: `تم تأكيد بريد ${user.name} يدوياً.` });
  })
);

// ===========================================================================
// الاشتراكات
// ===========================================================================

router.get(
  '/subscriptions',
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 100 },
    status: { type: 'enum', values: values(SUBSCRIPTION_STATUS) },
  }),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);

    const filter = {};
    if (req.query.status) filter.status = req.query.status;

    const [items, total, pendingCount] = await Promise.all([
      Subscription.find(filter)
        .sort({ status: 1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('user', 'name email phone role companyName')
        .populate('plan', 'nameAr code priceSAR durationDays')
        .lean(),
      Subscription.countDocuments(filter),
      Subscription.countDocuments({ status: SUBSCRIPTION_STATUS.PENDING }),
    ]);

    return ok(res, {
      data: items,
      meta: { total, page, limit, pages: Math.ceil(total / limit), pendingCount },
    });
  })
);

router.post(
  '/subscriptions/:id/approve',
  validateParams(idParamRules),
  validateBody({
    noteAr: { type: 'string', max: 500, labelAr: 'ملاحظة التفعيل' },
    amountPaidSAR: { type: 'number', min: 0, labelAr: 'المبلغ المدفوع' },
    durationDaysOverride: { type: 'integer', min: 1, max: 3650, labelAr: 'مدة مخصصة' },
  }),
  asyncHandler(async (req, res) => {
    const subscription = await Subscription.findById(req.params.id)
      .populate('user', 'name email')
      .populate('plan');

    if (!subscription) {
      throw ApiError.notFound('الاشتراك غير موجود.', 'SUBSCRIPTION_NOT_FOUND');
    }
    if (!subDomain.canTransition(subscription.status, SUBSCRIPTION_STATUS.ACTIVE)) {
      throw ApiError.badRequest(
        `لا يمكن تفعيل اشتراك في حالة "${subscription.status}".`,
        'INVALID_TRANSITION',
        { from: subscription.status }
      );
    }

    // إنهاء أي اشتراك نشط آخر، حتى لا تتداخل فترتان.
    await Subscription.updateMany(
      {
        user: subscription.user._id,
        _id: { $ne: subscription._id },
        status: SUBSCRIPTION_STATUS.ACTIVE,
      },
      { $set: { status: SUBSCRIPTION_STATUS.EXPIRED } }
    );

    const durationDays =
      req.body.durationDaysOverride ??
      subscription.planSnapshot?.durationDays ??
      subscription.plan?.durationDays;

    const activation = subDomain.buildActivation({
      plan: { durationDays },
      now: new Date(),
      adminId: req.user._id,
      note: req.body.noteAr || '',
    });

    Object.assign(subscription, activation);
    if (req.body.amountPaidSAR !== undefined) {
      subscription.amountPaidSAR = req.body.amountPaidSAR;
    }
    await subscription.save();

    await User.updateOne(
      { _id: subscription.user._id },
      { $set: { activeSubscription: subscription._id } }
    );

    const planNameAr = subscription.planSnapshot?.nameAr || subscription.plan?.nameAr || '';

    await Notification.notify({
      user: subscription.user._id,
      type: 'subscription_activated',
      titleAr: 'تم تفعيل اشتراكك',
      bodyAr: `تم تفعيل اشتراكك في باقة ${planNameAr}.`,
      link: '/subscription.html',
      entityType: 'Subscription',
      entityId: subscription._id,
    });

    await mailer.sendSubscriptionActivatedEmail({
      to: subscription.user.email,
      name: subscription.user.name,
      planNameAr,
      endsAt: subscription.endsAt,
      dashboardUrl: new URL(config.app.dashboardUrl, `${config.baseUrl}/`).toString(),
    });

    await AuditLog.record({
      actor: req.user,
      action: 'subscription.approve',
      entityType: 'Subscription',
      entityId: subscription._id,
      changes: {
        status: { from: SUBSCRIPTION_STATUS.PENDING, to: SUBSCRIPTION_STATUS.ACTIVE },
        endsAt: { from: null, to: subscription.endsAt },
      },
      req,
    });

    return ok(res, {
      code: 'SUBSCRIPTION_APPROVED',
      message: `تم تفعيل اشتراك ${subscription.user.name} في باقة ${planNameAr}.`,
      data: { subscription, endsAt: subscription.endsAt, daysGranted: durationDays || null },
    });
  })
);

router.post(
  '/subscriptions/:id/reject',
  validateParams(idParamRules),
  validateBody({
    reasonAr: { type: 'string', required: true, min: 5, max: 500, labelAr: 'سبب الرفض' },
  }),
  asyncHandler(async (req, res) => {
    const subscription = await Subscription.findById(req.params.id).populate(
      'user',
      'name email'
    );
    if (!subscription) {
      throw ApiError.notFound('الاشتراك غير موجود.', 'SUBSCRIPTION_NOT_FOUND');
    }
    if (subscription.status !== SUBSCRIPTION_STATUS.PENDING) {
      throw ApiError.badRequest('يمكن رفض الطلبات المعلقة فقط.', 'NOT_PENDING', {
        status: subscription.status,
      });
    }

    subscription.status = SUBSCRIPTION_STATUS.REJECTED;
    subscription.rejectedAt = new Date();
    subscription.rejectionReason = req.body.reasonAr;
    await subscription.save();

    await Notification.notify({
      user: subscription.user._id,
      type: 'subscription_rejected',
      titleAr: 'بخصوص طلب اشتراكك',
      bodyAr: req.body.reasonAr,
      link: '/subscription.html',
      entityType: 'Subscription',
      entityId: subscription._id,
    });

    await mailer.sendSubscriptionRejectedEmail({
      to: subscription.user.email,
      name: subscription.user.name,
      reasonAr: req.body.reasonAr,
    });

    await AuditLog.record({
      actor: req.user,
      action: 'subscription.reject',
      entityType: 'Subscription',
      entityId: subscription._id,
      changes: { reason: { from: null, to: req.body.reasonAr } },
      req,
    });

    return ok(res, {
      code: 'SUBSCRIPTION_REJECTED',
      message: 'تم رفض طلب الاشتراك وإشعار المستخدم.',
    });
  })
);

// ===========================================================================
// الباقات
// ===========================================================================

const planBodyRules = {
  code: {
    type: 'string',
    required: true,
    max: 40,
    lowercase: true,
    pattern: /^[a-z0-9_-]+$/,
    patternMessageAr: 'رمز الباقة يجب أن يكون بالإنجليزية بدون مسافات.',
    labelAr: 'رمز الباقة',
  },
  nameAr: { type: 'string', required: true, min: 2, max: 100, labelAr: 'اسم الباقة' },
  descriptionAr: { type: 'string', max: 500, labelAr: 'وصف الباقة' },
  priceSAR: { type: 'number', required: true, min: 0, max: 1_000_000, labelAr: 'السعر' },
  billingCycle: {
    type: 'enum',
    values: ['monthly', 'quarterly', 'yearly', 'lifetime'],
    default: 'monthly',
    labelAr: 'دورة الفوترة',
  },
  durationDays: { type: 'integer', min: 0, max: 36500, default: 30, labelAr: 'المدة بالأيام' },
  limits: {
    type: 'object',
    shape: Object.fromEntries(
      Object.values(LIMIT_KEYS).map((key) => [key, { type: 'integer', min: -1 }])
    ),
  },
  features: {
    type: 'object',
    shape: Object.fromEntries(
      Object.values(FEATURE_KEYS).map((key) => [key, { type: 'boolean' }])
    ),
  },
  featuresAr: { type: 'array', of: 'string', max: 20, labelAr: 'المزايا المعروضة' },
  isActive: { type: 'boolean', default: true, labelAr: 'نشطة' },
  sortOrder: { type: 'integer', min: 0, max: 999, default: 0, labelAr: 'الترتيب' },
  badgeAr: { type: 'string', max: 40, nullable: true, labelAr: 'الشارة' },
};

router.get(
  '/plans',
  asyncHandler(async (_req, res) => {
    const plans = await Plan.find().sort({ sortOrder: 1 });

    const counts = await Subscription.aggregate([
      { $match: { status: SUBSCRIPTION_STATUS.ACTIVE } },
      { $group: { _id: '$plan', count: { $sum: 1 } } },
    ]);
    const byPlan = Object.fromEntries(counts.map((c) => [String(c._id), c.count]));

    return ok(res, {
      data: plans.map((plan) => ({
        ...plan.toJSON(),
        activeSubscribers: byPlan[String(plan._id)] || 0,
      })),
    });
  })
);

router.post(
  '/plans',
  validateBody(planBodyRules),
  asyncHandler(async (req, res) => {
    const plan = await Plan.create(req.body);
    await AuditLog.record({
      actor: req.user,
      action: 'admin.plan_create',
      entityType: 'Plan',
      entityId: plan._id,
      changes: { code: { from: null, to: plan.code } },
      req,
    });
    return created(res, {
      code: 'PLAN_CREATED',
      message: `تم إنشاء باقة "${plan.nameAr}".`,
      data: { plan },
    });
  })
);

router.patch(
  '/plans/:id',
  validateParams(idParamRules),
  validateBodyPartial({ ...planBodyRules, isDefault: { type: 'boolean' } }),
  asyncHandler(async (req, res) => {
    const plan = await Plan.findById(req.params.id);
    if (!plan) throw ApiError.notFound('الباقة غير موجودة.', 'PLAN_NOT_FOUND');

    if (req.body.isDefault === true) {
      await Plan.updateMany({ _id: { $ne: plan._id } }, { $set: { isDefault: false } });
    }

    const before = plan.toObject();
    Object.assign(plan, req.body);
    await plan.save();

    await AuditLog.record({
      actor: req.user,
      action: 'admin.plan_update',
      entityType: 'Plan',
      entityId: plan._id,
      changes: AuditLog.diff(before, plan.toObject(), Object.keys(req.body)),
      req,
    });

    return ok(res, {
      code: 'PLAN_UPDATED',
      message:
        'تم تحديث الباقة. التعديلات لا تؤثر على المشتركين الحاليين بسبب نسخة الباقة المحفوظة في اشتراكهم.',
      data: { plan },
    });
  })
);

// ===========================================================================
// الإحصاءات
// ===========================================================================

router.get(
  '/stats',
  asyncHandler(async (_req, res) => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [
      usersByRole,
      totalUsers,
      verifiedUsers,
      suspendedUsers,
      newUsers30d,
      subsByStatus,
      revenue,
      expiringSoon,
    ] = await Promise.all([
      User.aggregate([{ $group: { _id: '$role', count: { $sum: 1 } } }]),
      User.countDocuments(),
      User.countDocuments({ isVerified: true }),
      User.countDocuments({ isSuspended: true }),
      User.countDocuments({ createdAt: { $gte: thirtyDaysAgo } }),
      Subscription.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      Subscription.aggregate([
        { $match: { status: SUBSCRIPTION_STATUS.ACTIVE } },
        { $group: { _id: null, total: { $sum: '$amountPaidSAR' } } },
      ]),
      Subscription.countDocuments({
        status: SUBSCRIPTION_STATUS.ACTIVE,
        endsAt: { $gte: new Date(), $lte: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
      }),
    ]);

    const toMap = (rows) => Object.fromEntries(rows.map((r) => [r._id || 'unknown', r.count]));
    const totalRevenue = revenue[0]?.total || 0;
    const subs = toMap(subsByStatus);

    return ok(res, {
      data: {
        users: {
          total: totalUsers,
          verified: verifiedUsers,
          unverified: totalUsers - verifiedUsers,
          suspended: suspendedUsers,
          new30d: newUsers30d,
          byRole: toMap(usersByRole),
          verificationRate:
            totalUsers > 0 ? Math.round((verifiedUsers / totalUsers) * 1000) / 10 : 0,
        },
        subscriptions: {
          byStatus: subs,
          pending: subs[SUBSCRIPTION_STATUS.PENDING] || 0,
          active: subs[SUBSCRIPTION_STATUS.ACTIVE] || 0,
          expiringSoon,
        },
        revenue: { totalSAR: totalRevenue, totalFormatted: formatSAR(totalRevenue) },
        // أي بُعد هنا يعني أن حده غير مفروض فعلياً — راجع src/domain/usage.js
        unenforcedLimits: usage.missing(),
      },
    });
  })
);

// ===========================================================================
// سجل التدقيق
// ===========================================================================

router.get(
  '/audit',
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 100 },
    action: { type: 'string', max: 60 },
    actor: { type: 'objectId' },
    entityType: { type: 'string', max: 40 },
    status: { type: 'enum', values: ['success', 'failure'] },
  }),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);

    const filter = {};
    if (req.query.action) filter.action = new RegExp(escapeRegex(req.query.action), 'i');
    if (req.query.actor) filter.actor = req.query.actor;
    if (req.query.entityType) filter.entityType = req.query.entityType;
    if (req.query.status) filter.status = req.query.status;

    const [items, total] = await Promise.all([
      AuditLog.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('actor', 'name email role')
        .lean(),
      AuditLog.countDocuments(filter),
    ]);

    return paginated(res, { items, total, page, limit });
  })
);

// ===========================================================================
// صيانة
// ===========================================================================

router.post(
  '/maintenance/expire-subscriptions',
  asyncHandler(async (req, res) => {
    const result = await Subscription.updateMany(
      { status: SUBSCRIPTION_STATUS.ACTIVE, endsAt: { $ne: null, $lt: new Date() } },
      { $set: { status: SUBSCRIPTION_STATUS.EXPIRED } }
    );

    await AuditLog.record({
      actor: req.user,
      action: 'admin.expire_subscriptions',
      changes: { expired: { from: null, to: result.modifiedCount } },
      req,
    });

    return ok(res, {
      code: 'SUBSCRIPTIONS_EXPIRED',
      message: `تم تحديث حالة ${result.modifiedCount} اشتراك منتهي.`,
      data: { expiredCount: result.modifiedCount },
    });
  })
);

module.exports = router;
