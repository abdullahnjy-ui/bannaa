// src/domain/subscription.js
// Subscription state machine and plan-limit enforcement — pure functions,
// no database access, so the rules are unit-tested directly.
//
// Model: the admin activates subscriptions manually (no payment gateway).
//   requested -> pending -> active -> (grace) -> expired
//                      \-> rejected
//                          active -> cancelled

const { SUBSCRIPTION_STATUS, UNLIMITED } = require('./constants');

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

function asDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (value === null || value === undefined || value === '') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Add whole days to a date without mutating it. */
function addDays(date, days) {
  const base = asDate(date);
  if (!base) return null;
  const n = Number(days);
  if (!Number.isFinite(n)) return new Date(base.getTime());
  return new Date(base.getTime() + Math.round(n) * MS_PER_DAY);
}

/** End date of a subscription period. durationDays <= 0 means open-ended. */
function computeEndDate(startsAt, durationDays) {
  const start = asDate(startsAt);
  if (!start) return null;
  const days = Number(durationDays);
  if (!Number.isFinite(days) || days <= 0) return null; // lifetime
  return addDays(start, days);
}

/** Whole days from `from` to `to`, rounded up. Negative when `to` is past. */
function daysUntil(to, from = new Date()) {
  const target = asDate(to);
  const origin = asDate(from);
  if (!target || !origin) return null;
  return Math.ceil((target.getTime() - origin.getTime()) / MS_PER_DAY);
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

function isUnlimited(limit) {
  return limit === UNLIMITED || limit === Infinity || limit === null || limit === undefined;
}

/**
 * Can one more of this resource be created?
 *
 * @param {object} input
 * @param {number} input.limit   from the plan; -1 = unlimited
 * @param {number} input.current how many the user already has
 * @param {string} [input.resourceLabelAr]
 * @returns {{allowed:boolean, isUnlimited:boolean, limit:number, current:number, remaining:number, message:string}}
 */
function checkLimit({ limit, current, resourceLabelAr = 'العناصر' } = {}) {
  const cur = Number.isFinite(Number(current)) ? Math.max(Number(current), 0) : 0;

  if (isUnlimited(limit)) {
    return {
      allowed: true,
      isUnlimited: true,
      limit: UNLIMITED,
      current: cur,
      remaining: Infinity,
      message: '',
    };
  }

  const lim = Number(limit);
  const safeLimit = Number.isFinite(lim) && lim > 0 ? Math.floor(lim) : 0;
  const remaining = Math.max(safeLimit - cur, 0);
  const allowed = cur < safeLimit;

  return {
    allowed,
    isUnlimited: false,
    limit: safeLimit,
    current: cur,
    remaining,
    message: allowed
      ? ''
      : `لقد وصلت إلى الحد الأقصى في خطتك الحالية (${safeLimit} من ${resourceLabelAr}). ` +
        'الرجاء ترقية الاشتراك أو حذف عنصر قديم للمتابعة.',
  };
}

/** Build a UI-friendly usage summary for the subscription page. */
function describeUsage(planLimits = {}, usage = {}) {
  const labels = {
    projects: 'المشاريع',
    tenders: 'المناقصات',
    bidsPerMonth: 'عروض الأسعار شهرياً',
    teamMembers: 'أعضاء الفريق',
    purchaseOrders: 'أوامر الشراء',
    storageMB: 'مساحة التخزين (ميجابايت)',
  };

  return Object.keys(labels).map((key) => {
    const limit = planLimits[key];
    const current = Number(usage[key]) || 0;
    const check = checkLimit({ limit, current, resourceLabelAr: labels[key] });
    return {
      key,
      labelAr: labels[key],
      current,
      limit: check.isUnlimited ? UNLIMITED : check.limit,
      isUnlimited: check.isUnlimited,
      remaining: check.isUnlimited ? null : check.remaining,
      percentUsed: check.isUnlimited
        ? 0
        : check.limit === 0
          ? 100
          : Math.min(Math.round((current / check.limit) * 100), 100),
      exceeded: !check.allowed,
    };
  });
}

// ---------------------------------------------------------------------------
// Access evaluation
// ---------------------------------------------------------------------------

const STATE = Object.freeze({
  NO_SUBSCRIPTION: 'no_subscription',
  PENDING: 'pending',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
  ACTIVE: 'active',
  GRACE: 'grace',
  EXPIRED: 'expired',
});

const STATE_MESSAGES_AR = Object.freeze({
  no_subscription:
    'لا يوجد اشتراك مرتبط بحسابك. الرجاء اختيار خطة من صفحة الاشتراكات لتتمكن من استخدام هذه الخدمة.',
  pending:
    'طلب اشتراكك قيد المراجعة من قبل الإدارة. سنرسل لك إشعاراً بالبريد الإلكتروني بمجرد تفعيله.',
  rejected:
    'تم رفض طلب اشتراكك. الرجاء التواصل مع الدعم الفني لمعرفة السبب أو تقديم طلب جديد.',
  cancelled:
    'تم إلغاء اشتراكك. يمكنك تقديم طلب اشتراك جديد من صفحة الاشتراكات.',
  active: '',
  expired:
    'انتهت صلاحية اشتراكك. الرجاء تجديد الاشتراك لاستعادة الوصول إلى هذه الخدمة.',
});

/**
 * Decide whether a subscription currently grants access.
 *
 * @param {object} input
 * @param {object|null} input.subscription  { status, startsAt, endsAt }
 * @param {Date}   [input.now]
 * @param {number} [input.graceDays]        days of access after endsAt
 * @returns {{allowed:boolean, state:string, message:string, daysRemaining:number|null, inGrace:boolean, endsAt:Date|null}}
 */
function evaluateAccess({ subscription, now = new Date(), graceDays = 0 } = {}) {
  const current = asDate(now) || new Date();

  const base = {
    allowed: false,
    state: STATE.NO_SUBSCRIPTION,
    message: STATE_MESSAGES_AR.no_subscription,
    daysRemaining: null,
    inGrace: false,
    endsAt: null,
  };

  if (!subscription || typeof subscription !== 'object') return base;

  const status = subscription.status;

  if (status === SUBSCRIPTION_STATUS.PENDING) {
    return { ...base, state: STATE.PENDING, message: STATE_MESSAGES_AR.pending };
  }
  if (status === SUBSCRIPTION_STATUS.REJECTED) {
    return { ...base, state: STATE.REJECTED, message: STATE_MESSAGES_AR.rejected };
  }
  if (status === SUBSCRIPTION_STATUS.CANCELLED) {
    return { ...base, state: STATE.CANCELLED, message: STATE_MESSAGES_AR.cancelled };
  }

  const endsAt = asDate(subscription.endsAt);
  const startsAt = asDate(subscription.startsAt);

  // Activated but the period hasn't begun yet — treat as pending.
  if (startsAt && current.getTime() < startsAt.getTime()) {
    return {
      ...base,
      state: STATE.PENDING,
      endsAt,
      message: `اشتراكك سيبدأ في ${startsAt.toISOString().slice(0, 10)}.`,
    };
  }

  // Explicitly expired, or no end date at all (lifetime plan).
  if (status === SUBSCRIPTION_STATUS.EXPIRED && !endsAt) {
    return { ...base, state: STATE.EXPIRED, message: STATE_MESSAGES_AR.expired };
  }

  if (!endsAt) {
    // Lifetime / open-ended active subscription
    if (status === SUBSCRIPTION_STATUS.ACTIVE) {
      return {
        allowed: true,
        state: STATE.ACTIVE,
        message: '',
        daysRemaining: null,
        inGrace: false,
        endsAt: null,
      };
    }
    return base;
  }

  const remaining = daysUntil(endsAt, current);

  // Still inside the paid period
  if (current.getTime() <= endsAt.getTime()) {
    return {
      allowed: true,
      state: STATE.ACTIVE,
      message: '',
      daysRemaining: remaining,
      inGrace: false,
      endsAt,
    };
  }

  // Past the end date but inside the grace window
  const graceEnd = addDays(endsAt, Math.max(Number(graceDays) || 0, 0));
  if (graceEnd && current.getTime() <= graceEnd.getTime()) {
    const graceLeft = daysUntil(graceEnd, current);
    return {
      allowed: true,
      state: STATE.GRACE,
      message:
        `انتهت صلاحية اشتراكك. لديك ${Math.max(graceLeft, 0)} يوم كمهلة سماح ` +
        'قبل إيقاف الوصول — الرجاء التجديد.',
      daysRemaining: remaining,
      inGrace: true,
      endsAt,
    };
  }

  return {
    allowed: false,
    state: STATE.EXPIRED,
    message: STATE_MESSAGES_AR.expired,
    daysRemaining: remaining,
    inGrace: false,
    endsAt,
  };
}

/** True when an active subscription ends within `withinDays`. */
function isExpiringSoon(subscription, { now = new Date(), withinDays = 7 } = {}) {
  if (!subscription || subscription.status !== SUBSCRIPTION_STATUS.ACTIVE) return false;
  const endsAt = asDate(subscription.endsAt);
  if (!endsAt) return false;
  const remaining = daysUntil(endsAt, now);
  return remaining !== null && remaining >= 0 && remaining <= withinDays;
}

/**
 * Values to persist when an admin approves a pending subscription.
 * Keeps the date arithmetic in one tested place.
 */
function buildActivation({ plan, now = new Date(), adminId = null, note = '' } = {}) {
  const startsAt = asDate(now) || new Date();
  const durationDays = Number(plan?.durationDays);
  const endsAt = computeEndDate(startsAt, durationDays);

  return {
    status: SUBSCRIPTION_STATUS.ACTIVE,
    startsAt,
    endsAt,
    activatedAt: startsAt,
    activatedBy: adminId,
    activationNote: typeof note === 'string' ? note.slice(0, 500) : '',
  };
}

/** Which statuses may follow the current one. */
const SUBSCRIPTION_TRANSITIONS = Object.freeze({
  pending: ['active', 'rejected', 'cancelled'],
  active: ['cancelled', 'expired'],
  expired: ['active'], // renewal
  cancelled: ['active'],
  rejected: ['pending'],
});

function canTransition(from, to) {
  const allowed = SUBSCRIPTION_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

module.exports = {
  STATE,
  STATE_MESSAGES_AR,
  SUBSCRIPTION_TRANSITIONS,
  MS_PER_DAY,
  asDate,
  addDays,
  computeEndDate,
  daysUntil,
  isUnlimited,
  checkLimit,
  describeUsage,
  evaluateAccess,
  isExpiringSoon,
  buildActivation,
  canTransition,
};
