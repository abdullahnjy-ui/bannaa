// src/middleware/subscriptionGate.js
// Enforces subscription state and plan limits, using the tested pure logic
// in src/domain/subscription.js.

const config = require('../config/env');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('./asyncHandler');
const { Subscription, Plan, Project, Tender, Bid, PurchaseOrder } = require('../models');
const subDomain = require('../domain/subscription');
const { SUBSCRIPTION_STATUS, ROLES, UNLIMITED } = require('../domain/constants');

/**
 * Finds the subscription that should govern this user right now: an active
 * one if it exists, otherwise the most recent record (so pending/expired
 * states produce the right message).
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

/**
 * Attaches req.subscription and req.subscriptionAccess without blocking.
 * Useful for dashboard endpoints that should render a renewal banner.
 */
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

/**
 * Blocks the request when no subscription grants access.
 * Admins always pass.
 */
const requireActiveSubscription = asyncHandler(async (req, _res, next) => {
  if (!req.user) {
    throw ApiError.unauthorized('الرجاء تسجيل الدخول للمتابعة.', 'NO_TOKEN');
  }

  if (req.user.role === ROLES.ADMIN) return next();

  if (!req.subscription && !req.subscriptionAccess) {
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
// Plan limits
// ---------------------------------------------------------------------------

const startOfMonth = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
};

// How to count current usage for each limited resource.
const USAGE_COUNTERS = {
  projects: (userId) => Project.countDocuments({ owner: userId, isArchived: false }),
  tenders: (userId) => Tender.countDocuments({ owner: userId, status: { $ne: 'cancelled' } }),
  bidsPerMonth: (userId) =>
    Bid.countDocuments({ contractor: userId, createdAt: { $gte: startOfMonth() } }),
  purchaseOrders: (userId) => PurchaseOrder.countDocuments({ createdBy: userId }),
  teamMembers: async (userId) => {
    // Largest team across the user's own projects.
    const projects = await Project.find({ owner: userId }).select('team').lean();
    return projects.reduce((max, p) => Math.max(max, (p.team || []).length), 0);
  },
};

const RESOURCE_LABELS_AR = {
  projects: 'المشاريع',
  tenders: 'المناقصات',
  bidsPerMonth: 'عروض الأسعار هذا الشهر',
  purchaseOrders: 'أوامر الشراء',
  teamMembers: 'أعضاء الفريق',
  storageMB: 'مساحة التخزين',
};

/** Limits from the subscription snapshot, else the live plan, else the default plan. */
async function resolveLimits(subscription) {
  if (subscription?.planSnapshot?.limits) return subscription.planSnapshot.limits;
  if (subscription?.plan?.limits) return subscription.plan.limits;

  const defaultPlan = await Plan.findOne({ isDefault: true, isActive: true });
  return defaultPlan?.limits || {};
}

/**
 * Blocks creation once the plan's cap for `resourceKey` is reached.
 * Run after requireActiveSubscription.
 *
 * Usage: router.post('/', requireActiveSubscription, enforcePlanLimit('projects'), handler)
 */
function enforcePlanLimit(resourceKey) {
  return asyncHandler(async (req, _res, next) => {
    if (!req.user) {
      throw ApiError.unauthorized('الرجاء تسجيل الدخول للمتابعة.', 'NO_TOKEN');
    }
    if (req.user.role === ROLES.ADMIN) return next();

    const counter = USAGE_COUNTERS[resourceKey];
    if (!counter) {
      // An unknown key is a programming error, not a user error.
      console.error(`[subscriptionGate] no usage counter for "${resourceKey}"`);
      return next();
    }

    const subscription = req.subscription ?? (await loadEffectiveSubscription(req.user._id));
    const limits = await resolveLimits(subscription);
    const limit = limits?.[resourceKey] ?? UNLIMITED;

    const current = await counter(req.user._id);

    const check = subDomain.checkLimit({
      limit,
      current,
      resourceLabelAr: RESOURCE_LABELS_AR[resourceKey] || resourceKey,
    });

    if (!check.allowed) {
      throw ApiError.forbidden(check.message, 'PLAN_LIMIT_REACHED', {
        resource: resourceKey,
        limit: check.limit,
        current: check.current,
      });
    }

    req.planLimitCheck = check;
    return next();
  });
}

/** Current usage across every limited resource — for the subscription page. */
async function computeUsage(userId) {
  const [projects, tenders, bidsPerMonth, purchaseOrders, teamMembers] = await Promise.all([
    USAGE_COUNTERS.projects(userId),
    USAGE_COUNTERS.tenders(userId),
    USAGE_COUNTERS.bidsPerMonth(userId),
    USAGE_COUNTERS.purchaseOrders(userId),
    USAGE_COUNTERS.teamMembers(userId),
  ]);

  return { projects, tenders, bidsPerMonth, purchaseOrders, teamMembers, storageMB: 0 };
}

module.exports = {
  loadEffectiveSubscription,
  attachSubscription,
  requireActiveSubscription,
  enforcePlanLimit,
  computeUsage,
  resolveLimits,
  RESOURCE_LABELS_AR,
};
