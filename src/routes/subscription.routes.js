// src/routes/subscription.routes.js
// Manual-activation subscription flow: the user requests a plan, an admin
// approves it (see admin.routes.js).

const express = require('express');

const config = require('../config/env');
const ApiError = require('../utils/ApiError');
const { ok, created, paginated, parsePagination } = require('../utils/response');
const asyncHandler = require('../middleware/asyncHandler');
const { requireAuth, requireVerified } = require('../middleware/auth');
const { validateBody, validateParams, idParamRules } = require('../middleware/validate');
const {
  attachSubscription,
  computeUsage,
  loadEffectiveSubscription,
} = require('../middleware/subscriptionGate');

const { Plan, Subscription, User, AuditLog, Notification } = require('../models');
const subDomain = require('../domain/subscription');
const { SUBSCRIPTION_STATUS, ROLES } = require('../domain/constants');

const router = express.Router();

// ===========================================================================
// GET /api/subscriptions/plans   (public — the pricing page)
// ===========================================================================

router.get(
  '/plans',
  asyncHandler(async (req, res) => {
    const plans = await Plan.find({ isActive: true }).sort({ sortOrder: 1, priceSAR: 1 });

    // Hide plans that are not offered to this user's role.
    const role = req.user?.role;
    const visible = plans.filter(
      (plan) =>
        !plan.availableForRoles?.length ||
        !role ||
        plan.availableForRoles.includes(role)
    );

    return ok(res, {
      data: visible.map((plan) => ({
        id: plan._id,
        code: plan.code,
        nameAr: plan.nameAr,
        descriptionAr: plan.descriptionAr,
        priceSAR: plan.priceSAR,
        billingCycle: plan.billingCycle,
        durationDays: plan.durationDays,
        monthlyEquivalent: plan.monthlyEquivalent,
        isFree: plan.isFree,
        limits: plan.limits,
        features: plan.features,
        featuresAr: plan.featuresAr,
        badgeAr: plan.badgeAr,
        isDefault: plan.isDefault,
      })),
    });
  })
);

// ===========================================================================
// GET /api/subscriptions/me
// ===========================================================================

router.get(
  '/me',
  requireAuth,
  attachSubscription,
  asyncHandler(async (req, res) => {
    const usage = await computeUsage(req.user._id);
    const limits =
      req.subscription?.planSnapshot?.limits || req.subscription?.plan?.limits || {};

    return ok(res, {
      data: {
        subscription: req.subscription
          ? {
              id: req.subscription._id,
              status: req.subscription.status,
              plan: {
                nameAr:
                  req.subscription.planSnapshot?.nameAr ||
                  req.subscription.plan?.nameAr ||
                  null,
                code:
                  req.subscription.planSnapshot?.code ||
                  req.subscription.plan?.code ||
                  null,
                priceSAR:
                  req.subscription.planSnapshot?.priceSAR ??
                  req.subscription.plan?.priceSAR ??
                  null,
              },
              requestedAt: req.subscription.requestedAt,
              startsAt: req.subscription.startsAt,
              endsAt: req.subscription.endsAt,
              paymentMethod: req.subscription.paymentMethod,
              paymentReference: req.subscription.paymentReference,
              rejectionReason: req.subscription.rejectionReason || null,
            }
          : null,
        access: req.subscriptionAccess,
        usage: subDomain.describeUsage(limits, usage),
        expiringSoon: subDomain.isExpiringSoon(req.subscription, { withinDays: 7 }),
      },
    });
  })
);

// ===========================================================================
// GET /api/subscriptions/history
// ===========================================================================

router.get(
  '/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);

    const [items, total] = await Promise.all([
      Subscription.find({ user: req.user._id })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('plan', 'nameAr code priceSAR'),
      Subscription.countDocuments({ user: req.user._id }),
    ]);

    return paginated(res, { items, total, page, limit });
  })
);

// ===========================================================================
// POST /api/subscriptions/request
// ===========================================================================

router.post(
  '/request',
  requireAuth,
  requireVerified,
  validateBody({
    planId: { type: 'objectId', required: true, labelAr: 'الخطة' },
    paymentMethod: {
      type: 'enum',
      values: ['bank_transfer', 'cash', 'cheque', 'other'],
      default: 'bank_transfer',
      labelAr: 'طريقة الدفع',
    },
    paymentReference: { type: 'string', max: 120, labelAr: 'رقم الحوالة' },
    notesAr: { type: 'string', max: 500, labelAr: 'ملاحظات' },
  }),
  asyncHandler(async (req, res) => {
    const plan = await Plan.findById(req.body.planId);
    if (!plan || !plan.isActive) {
      throw ApiError.notFound('الخطة المطلوبة غير متوفرة.', 'PLAN_NOT_FOUND');
    }

    if (plan.availableForRoles?.length && !plan.availableForRoles.includes(req.user.role)) {
      throw ApiError.forbidden(
        'هذه الخطة غير متاحة لنوع حسابك.',
        'PLAN_NOT_FOR_ROLE'
      );
    }

    // One pending request at a time (also enforced by a partial unique index).
    const pending = await Subscription.findOne({
      user: req.user._id,
      status: SUBSCRIPTION_STATUS.PENDING,
    });
    if (pending) {
      throw ApiError.conflict(
        'لديك طلب اشتراك قيد المراجعة بالفعل. الرجاء انتظار رد الإدارة أو إلغاء الطلب الحالي.',
        'PENDING_REQUEST_EXISTS',
        { subscriptionId: pending._id }
      );
    }

    const subscription = await Subscription.create({
      user: req.user._id,
      plan: plan._id,
      planSnapshot: {
        code: plan.code,
        nameAr: plan.nameAr,
        priceSAR: plan.priceSAR,
        durationDays: plan.durationDays,
        limits: plan.limits?.toObject ? plan.limits.toObject() : plan.limits,
        features: plan.features?.toObject ? plan.features.toObject() : plan.features,
      },
      status: SUBSCRIPTION_STATUS.PENDING,
      requestedAt: new Date(),
      paymentMethod: req.body.paymentMethod,
      paymentReference: req.body.paymentReference || null,
      activationNote: req.body.notesAr || '',
    });

    await AuditLog.record({
      actor: req.user,
      action: 'subscription.request',
      entityType: 'Subscription',
      entityId: subscription._id,
      changes: { plan: { from: null, to: plan.code } },
      req,
    });

    // Let every admin know there is something to approve.
    const admins = await User.find({ role: ROLES.ADMIN }).select('_id');
    await Notification.notifyMany(
      admins.map((a) => a._id),
      {
        type: 'system',
        titleAr: 'طلب اشتراك جديد',
        bodyAr: `طلب ${req.user.name} الاشتراك في خطة ${plan.nameAr}.`,
        link: '/admin.html#subscriptions',
        entityType: 'Subscription',
        entityId: subscription._id,
      }
    );

    return created(res, {
      code: 'SUBSCRIPTION_REQUESTED',
      message:
        'تم استلام طلب الاشتراك بنجاح. سيتم مراجعته من قبل الإدارة وسنرسل لك إشعاراً ' +
        'بالبريد الإلكتروني بمجرد التفعيل.',
      data: { subscriptionId: subscription._id, status: subscription.status },
    });
  })
);

// ===========================================================================
// POST /api/subscriptions/:id/cancel
// ===========================================================================

router.post(
  '/:id/cancel',
  requireAuth,
  requireVerified,
  validateParams(idParamRules),
  validateBody({ reasonAr: { type: 'string', max: 500, labelAr: 'سبب الإلغاء' } }),
  asyncHandler(async (req, res) => {
    const subscription = await Subscription.findById(req.params.id);

    if (!subscription) {
      throw ApiError.notFound('الاشتراك غير موجود.', 'SUBSCRIPTION_NOT_FOUND');
    }
    if (String(subscription.user) !== String(req.user._id) && req.user.role !== ROLES.ADMIN) {
      throw ApiError.forbidden('لا يمكنك إلغاء اشتراك لا يخصك.', 'NOT_YOUR_SUBSCRIPTION');
    }

    if (
      ![SUBSCRIPTION_STATUS.PENDING, SUBSCRIPTION_STATUS.ACTIVE].includes(subscription.status)
    ) {
      throw ApiError.badRequest(
        'لا يمكن إلغاء هذا الاشتراك في حالته الحالية.',
        'CANNOT_CANCEL',
        { status: subscription.status }
      );
    }

    const previousStatus = subscription.status;
    subscription.status = SUBSCRIPTION_STATUS.CANCELLED;
    subscription.cancelledAt = new Date();
    subscription.cancellationReason = req.body.reasonAr || '';
    await subscription.save();

    await AuditLog.record({
      actor: req.user,
      action: 'subscription.cancel',
      entityType: 'Subscription',
      entityId: subscription._id,
      changes: { status: { from: previousStatus, to: subscription.status } },
      req,
    });

    return ok(res, {
      code: 'SUBSCRIPTION_CANCELLED',
      message:
        previousStatus === SUBSCRIPTION_STATUS.PENDING
          ? 'تم إلغاء طلب الاشتراك.'
          : 'تم إلغاء اشتراكك. يمكنك تقديم طلب جديد في أي وقت.',
    });
  })
);

// ===========================================================================
// GET /api/subscriptions/usage   (lightweight, for a dashboard widget)
// ===========================================================================

router.get(
  '/usage',
  requireAuth,
  asyncHandler(async (req, res) => {
    const subscription = await loadEffectiveSubscription(req.user._id);
    const limits = subscription?.planSnapshot?.limits || subscription?.plan?.limits || {};
    const usage = await computeUsage(req.user._id);

    return ok(res, {
      data: {
        usage: subDomain.describeUsage(limits, usage),
        graceDays: config.business.subscriptionGraceDays,
      },
    });
  })
);

module.exports = router;
