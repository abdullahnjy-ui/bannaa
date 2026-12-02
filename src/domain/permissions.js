// src/domain/permissions.js
// Role + ownership authorisation, as pure functions.
//
// Two layers:
//   1. Role layer  — may this ROLE ever perform this action?
//   2. Ownership   — for actions marked owner-scoped, does this specific
//                    user own (or belong to) the specific resource?
//
// Admin bypasses both.

const { ROLES } = require('./constants');

// ---------------------------------------------------------------------------
// Action catalogue — use these constants instead of raw strings, so a typo
// becomes an undefined reference instead of a silent "permission denied".
// ---------------------------------------------------------------------------

const ACTIONS = Object.freeze({
  // Projects
  PROJECT_CREATE: 'project:create',
  PROJECT_READ: 'project:read',
  PROJECT_UPDATE: 'project:update',
  PROJECT_DELETE: 'project:delete',
  PROJECT_MANAGE_TEAM: 'project:manage_team',

  // Tenders
  TENDER_CREATE: 'tender:create',
  TENDER_READ: 'tender:read',
  TENDER_UPDATE: 'tender:update',
  TENDER_PUBLISH: 'tender:publish',
  TENDER_AWARD: 'tender:award',
  TENDER_CANCEL: 'tender:cancel',

  // Bids
  BID_CREATE: 'bid:create',
  BID_READ: 'bid:read',
  BID_READ_ALL: 'bid:read_all', // see every bid on a tender
  BID_UPDATE: 'bid:update',
  BID_WITHDRAW: 'bid:withdraw',

  // Execution
  PHASE_MANAGE: 'phase:manage',
  TASK_MANAGE: 'task:manage',
  TASK_UPDATE_OWN: 'task:update_own',
  REPORT_CREATE: 'report:create',
  REPORT_READ: 'report:read',
  REPORT_APPROVE: 'report:approve',

  // Materials & procurement
  MATERIAL_READ: 'material:read',
  MATERIAL_MANAGE: 'material:manage',
  SUPPLIER_READ: 'supplier:read',
  SUPPLIER_MANAGE: 'supplier:manage',
  PO_CREATE: 'po:create',
  PO_READ: 'po:read',
  PO_UPDATE: 'po:update',
  PO_CONFIRM: 'po:confirm', // supplier confirms an order

  // Subscriptions
  SUBSCRIPTION_REQUEST: 'subscription:request',
  SUBSCRIPTION_READ_OWN: 'subscription:read_own',

  // Profile
  PROFILE_MANAGE: 'profile:manage',

  // Admin
  ADMIN_USERS: 'admin:users',
  ADMIN_SUBSCRIPTIONS: 'admin:subscriptions',
  ADMIN_STATS: 'admin:stats',
  ADMIN_AUDIT: 'admin:audit',
  ADMIN_PLANS: 'admin:plans',
});

const A = ACTIONS;

// ---------------------------------------------------------------------------
// Role -> allowed actions
// ---------------------------------------------------------------------------

const ROLE_ACTIONS = Object.freeze({
  [ROLES.ADMIN]: ['*'],

  // مالك المشروع: owns projects, runs tenders, awards work
  [ROLES.CLIENT]: Object.freeze([
    A.PROJECT_CREATE, A.PROJECT_READ, A.PROJECT_UPDATE, A.PROJECT_DELETE,
    A.PROJECT_MANAGE_TEAM,
    A.TENDER_CREATE, A.TENDER_READ, A.TENDER_UPDATE, A.TENDER_PUBLISH,
    A.TENDER_AWARD, A.TENDER_CANCEL,
    A.BID_READ, A.BID_READ_ALL,
    A.PHASE_MANAGE, A.TASK_MANAGE,
    A.REPORT_READ, A.REPORT_APPROVE,
    A.MATERIAL_READ, A.SUPPLIER_READ,
    A.PO_CREATE, A.PO_READ, A.PO_UPDATE,
    A.SUBSCRIPTION_REQUEST, A.SUBSCRIPTION_READ_OWN,
    A.PROFILE_MANAGE,
  ]),

  // مقاول: bids on tenders, executes awarded work
  [ROLES.CONTRACTOR]: Object.freeze([
    A.PROJECT_READ,
    A.TENDER_READ,
    A.BID_CREATE, A.BID_READ, A.BID_UPDATE, A.BID_WITHDRAW,
    A.PHASE_MANAGE, A.TASK_MANAGE, A.TASK_UPDATE_OWN,
    A.REPORT_CREATE, A.REPORT_READ,
    A.MATERIAL_READ, A.SUPPLIER_READ,
    A.PO_CREATE, A.PO_READ, A.PO_UPDATE,
    A.SUBSCRIPTION_REQUEST, A.SUBSCRIPTION_READ_OWN,
    A.PROFILE_MANAGE,
  ]),

  // مهندس استشاري: supervises, reports, approves progress
  [ROLES.ENGINEER]: Object.freeze([
    A.PROJECT_READ, A.PROJECT_UPDATE,
    A.TENDER_READ, A.BID_READ, A.BID_READ_ALL,
    A.PHASE_MANAGE, A.TASK_MANAGE, A.TASK_UPDATE_OWN,
    A.REPORT_CREATE, A.REPORT_READ, A.REPORT_APPROVE,
    A.MATERIAL_READ, A.SUPPLIER_READ, A.PO_READ,
    A.SUBSCRIPTION_REQUEST, A.SUBSCRIPTION_READ_OWN,
    A.PROFILE_MANAGE,
  ]),

  // مورّد: maintains own catalogue, confirms purchase orders
  [ROLES.SUPPLIER]: Object.freeze([
    A.MATERIAL_READ, A.MATERIAL_MANAGE,
    A.SUPPLIER_READ,
    A.PO_READ, A.PO_CONFIRM,
    A.SUBSCRIPTION_REQUEST, A.SUBSCRIPTION_READ_OWN,
    A.PROFILE_MANAGE,
  ]),
});

// Actions that additionally require owning / belonging to the resource.
const OWNERSHIP_SCOPED = new Set([
  A.PROJECT_UPDATE, A.PROJECT_DELETE, A.PROJECT_MANAGE_TEAM,
  A.TENDER_UPDATE, A.TENDER_PUBLISH, A.TENDER_AWARD, A.TENDER_CANCEL,
  A.BID_UPDATE, A.BID_WITHDRAW,
  A.REPORT_APPROVE,
  A.PO_UPDATE, A.PO_CONFIRM,
  A.MATERIAL_MANAGE,
]);

// Fields on a resource that may identify its owner.
const OWNER_FIELDS = Object.freeze([
  'owner', 'createdBy', 'user', 'contractor', 'supplier',
  'reportedBy', 'requestedBy', 'author',
]);

// ---------------------------------------------------------------------------
// Id helpers — resources may carry ObjectIds, strings, or populated docs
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

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

function isAdmin(user) {
  return !!user && user.role === ROLES.ADMIN;
}

/** Layer 1: does the role permit this action at all? */
function hasRoleAction(role, action) {
  const allowed = ROLE_ACTIONS[role];
  if (!allowed) return false;
  if (allowed.includes('*')) return true;
  return allowed.includes(action);
}

/** Does the user appear in any of the resource's owner fields? */
function isOwner(user, resource) {
  if (!user || !resource || typeof resource !== 'object') return false;
  const userId = idOf(user);
  if (!userId) return false;

  return OWNER_FIELDS.some((field) => {
    const value = resource[field];
    return value !== undefined && value !== null && sameId(value, userId);
  });
}

/** Is the user the client, contractor, engineer, or a team member? */
function isProjectMember(user, project) {
  if (!user || !project || typeof project !== 'object') return false;
  const userId = idOf(user);
  if (!userId) return false;

  if (sameId(project.owner, userId)) return true;
  if (sameId(project.contractor, userId)) return true;
  if (sameId(project.engineer, userId)) return true;
  if (sameId(project.createdBy, userId)) return true;

  if (Array.isArray(project.team)) {
    return project.team.some(
      (member) => sameId(member?.user ?? member, userId)
    );
  }
  return false;
}

/**
 * Main entry point.
 *
 * @param {object} user     { _id, role }
 * @param {string} action   one of ACTIONS
 * @param {object} [resource] required for ownership-scoped actions
 * @param {object} [opts]
 * @param {object} [opts.project] parent project, for membership checks
 * @returns {boolean}
 */
function can(user, action, resource = null, { project = null } = {}) {
  if (!user || typeof action !== 'string') return false;
  if (isAdmin(user)) return true;
  if (!hasRoleAction(user.role, action)) return false;

  if (!OWNERSHIP_SCOPED.has(action)) return true;

  // Ownership-scoped but no resource supplied: the caller is asking
  // "could this role ever do this?" — answer yes and let the route
  // re-check once the resource is loaded.
  if (!resource) return true;

  if (isOwner(user, resource)) return true;

  // Membership can come from the resource itself (when the resource IS the
  // project) or from its parent project (a tender, phase, report, ...).
  const parent = project || resource.project;
  const scopes = [resource];
  if (parent && typeof parent === 'object') scopes.push(parent);

  const isMember = scopes.some((scope) => isProjectMember(user, scope));

  if (isMember) {
    // Members may manage execution, but only the client/owner awards tenders,
    // deletes the project, or changes who is on the team.
    const ownerOnly = [
      A.PROJECT_DELETE, A.TENDER_AWARD, A.TENDER_CANCEL, A.PROJECT_MANAGE_TEAM,
    ];
    return !ownerOnly.includes(action);
  }

  return false;
}

/** Arabic explanation for a denial — used in API error messages. */
function denialMessage(user, action) {
  if (!user) return 'الرجاء تسجيل الدخول للمتابعة.';
  if (!hasRoleAction(user.role, action)) {
    return 'هذا الإجراء غير متاح لنوع حسابك.';
  }
  return 'ليس لديك صلاحية على هذا العنصر — فقط مالكه أو أعضاء المشروع يمكنهم تعديله.';
}

/** All actions a role can perform — handy for the dashboard to hide buttons. */
function actionsForRole(role) {
  const allowed = ROLE_ACTIONS[role];
  if (!allowed) return [];
  if (allowed.includes('*')) return Object.values(ACTIONS);
  return [...allowed];
}

/**
 * Base Mongo filter restricting a list query to what the user may see.
 * Admin gets everything; others get resources they own or belong to.
 */
function visibilityFilter(user, { ownerField = 'owner' } = {}) {
  if (isAdmin(user)) return {};
  const userId = idOf(user);
  if (!userId) return { _id: null }; // matches nothing

  return {
    $or: [
      { [ownerField]: userId },
      { createdBy: userId },
      { contractor: userId },
      { engineer: userId },
      { 'team.user': userId },
    ],
  };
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
  isProjectMember,
  can,
  denialMessage,
  actionsForRole,
  visibilityFilter,
};
