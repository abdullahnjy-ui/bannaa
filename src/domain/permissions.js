// src/domain/permissions.js
// الصلاحيات في منصة بنّاء: بسيطة بطبيعتها — المستخدم يملك تطبيقاته،
// والمشرف يرى كل شيء. لا توجد أطراف متعددة على نفس العنصر.

const { ROLES } = require('./constants');

const ACTIONS = Object.freeze({
  // التطبيقات (عناصر المستخدم — تُربط بنموذجك الحالي)
  APP_CREATE: 'app:create',
  APP_READ: 'app:read',
  APP_UPDATE: 'app:update',
  APP_DELETE: 'app:delete',
  APP_DEPLOY: 'app:deploy',

  // الاشتراك
  SUBSCRIPTION_REQUEST: 'subscription:request',
  SUBSCRIPTION_READ_OWN: 'subscription:read_own',

  // الحساب
  PROFILE_MANAGE: 'profile:manage',

  // الإدارة
  ADMIN_USERS: 'admin:users',
  ADMIN_SUBSCRIPTIONS: 'admin:subscriptions',
  ADMIN_PLANS: 'admin:plans',
  ADMIN_STATS: 'admin:stats',
  ADMIN_AUDIT: 'admin:audit',
});

const A = ACTIONS;

const ROLE_ACTIONS = Object.freeze({
  [ROLES.ADMIN]: ['*'],
  [ROLES.USER]: Object.freeze([
    A.APP_CREATE, A.APP_READ, A.APP_UPDATE, A.APP_DELETE, A.APP_DEPLOY,
    A.SUBSCRIPTION_REQUEST, A.SUBSCRIPTION_READ_OWN,
    A.PROFILE_MANAGE,
  ]),
});

// إجراءات تتطلب ملكية العنصر، لا مجرد امتلاك الدور.
const OWNERSHIP_SCOPED = new Set([
  A.APP_UPDATE, A.APP_DELETE, A.APP_DEPLOY,
]);

// الحقول التي قد تحمل مالك العنصر في نموذجك.
const OWNER_FIELDS = Object.freeze(['owner', 'user', 'createdBy', 'author']);

// ---------------------------------------------------------------------------

function idOf(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    if (value._id !== undefined && value._id !== null) return String(value._id);
    if (typeof value.toHexString === 'function') return value.toHexString();
  }
  const str = String(value);
  return str === '[object Object]' ? null : str;
}

function sameId(a, b) {
  const left = idOf(a);
  const right = idOf(b);
  return left !== null && right !== null && left === right;
}

function isAdmin(user) {
  return !!user && user.role === ROLES.ADMIN;
}

function hasRoleAction(role, action) {
  const allowed = ROLE_ACTIONS[role];
  if (!allowed) return false;
  if (allowed.includes('*')) return true;
  return allowed.includes(action);
}

/** هل يظهر المستخدم في أي من حقول الملكية؟ */
function isOwner(user, resource) {
  if (!user || !resource || typeof resource !== 'object') return false;
  const userId = idOf(user);
  if (!userId) return false;

  return OWNER_FIELDS.some((field) => {
    const value = resource[field];
    return value !== undefined && value !== null && sameId(value, userId);
  });
}

/**
 * @param {object} user  { _id, role }
 * @param {string} action
 * @param {object} [resource] مطلوب للإجراءات المرتبطة بالملكية
 */
function can(user, action, resource = null) {
  if (!user || typeof action !== 'string') return false;
  if (isAdmin(user)) return true;
  if (!hasRoleAction(user.role, action)) return false;

  if (!OWNERSHIP_SCOPED.has(action)) return true;

  // بدون عنصر: السؤال هو "هل يستطيع هذا الدور أصلاً؟" — الجواب نعم،
  // والمسار يعيد الفحص بعد تحميل العنصر.
  if (!resource) return true;

  return isOwner(user, resource);
}

function denialMessage(user, action) {
  if (!user) return 'الرجاء تسجيل الدخول للمتابعة.';
  if (!hasRoleAction(user.role, action)) return 'هذا الإجراء غير متاح لنوع حسابك.';
  return 'ليس لديك صلاحية على هذا العنصر — فقط مالكه يمكنه تعديله.';
}

function actionsForRole(role) {
  const allowed = ROLE_ACTIONS[role];
  if (!allowed) return [];
  if (allowed.includes('*')) return Object.values(ACTIONS);
  return [...allowed];
}

/** فلتر Mongo يقصر القائمة على ما يملكه المستخدم. */
function visibilityFilter(user, { ownerField = 'owner' } = {}) {
  if (isAdmin(user)) return {};
  const userId = idOf(user);
  if (!userId) return { _id: null }; // لا يطابق شيئاً
  return { [ownerField]: userId };
}

module.exports = {
  ACTIONS,
  ROLE_ACTIONS,
  OWNERSHIP_SCOPED,
  OWNER_FIELDS,
  idOf,
  sameId,
  isAdmin,
  hasRoleAction,
  isOwner,
  can,
  denialMessage,
  actionsForRole,
  visibilityFilter,
};
