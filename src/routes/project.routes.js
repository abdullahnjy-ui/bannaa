// src/routes/project.routes.js

const express = require('express');

const ApiError = require('../utils/ApiError');
const { ok, created, paginated, parsePagination, parseSort } = require('../utils/response');
const asyncHandler = require('../middleware/asyncHandler');
const {
  requireAuth,
  requireVerified,
  requirePermission,
  assertCanOnResource,
} = require('../middleware/auth');
const {
  requireActiveSubscription,
  enforcePlanLimit,
} = require('../middleware/subscriptionGate');
const {
  validateBody,
  validateBodyPartial,
  validateQuery,
  validateParams,
  idParamRules,
} = require('../middleware/validate');
const { writeLimiter } = require('../middleware/rateLimit');

const {
  Project,
  Phase,
  Task,
  Tender,
  ProgressReport,
  PurchaseOrder,
  User,
  AuditLog,
  Notification,
} = require('../models');

const { ACTIONS, visibilityFilter } = require('../domain/permissions');
const {
  PROJECT_STATUS,
  PROJECT_TYPES,
  SAUDI_CITIES,
  values,
} = require('../domain/constants');
const progressDomain = require('../domain/progress');
const { escapeRegex } = require('../domain/validators');
const { budgetVariance } = require('../domain/pricing');

const router = express.Router();

// Every route below needs a signed-in, verified user.
router.use(requireAuth, requireVerified);

// ---------------------------------------------------------------------------
// Shared rules
// ---------------------------------------------------------------------------

const projectBodyRules = {
  nameAr: { type: 'string', required: true, min: 3, max: 200, labelAr: 'اسم المشروع' },
  descriptionAr: { type: 'string', max: 5000, labelAr: 'وصف المشروع' },
  type: {
    type: 'enum',
    values: values(PROJECT_TYPES),
    default: PROJECT_TYPES.RESIDENTIAL,
    labelAr: 'نوع المشروع',
  },
  city: { type: 'string', max: 60, labelAr: 'المدينة' },
  district: { type: 'string', max: 100, labelAr: 'الحي' },
  address: { type: 'string', max: 300, labelAr: 'العنوان' },
  location: {
    type: 'object',
    shape: {
      lat: { type: 'number', min: -90, max: 90 },
      lng: { type: 'number', min: -180, max: 180 },
    },
  },
  areaM2: { type: 'number', min: 0, max: 10_000_000, labelAr: 'المساحة' },
  floors: { type: 'integer', min: 0, max: 200, labelAr: 'عدد الأدوار' },
  unitsCount: { type: 'integer', min: 0, max: 100_000, labelAr: 'عدد الوحدات' },
  budget: {
    type: 'object',
    shape: {
      estimated: { type: 'number', min: 0 },
      approved: { type: 'number', min: 0 },
    },
  },
  startDate: { type: 'date', nullable: true, labelAr: 'تاريخ البداية' },
  expectedEndDate: { type: 'date', nullable: true, labelAr: 'تاريخ الانتهاء المتوقع' },
  contractor: { type: 'objectId', nullable: true, labelAr: 'المقاول' },
  engineer: { type: 'objectId', nullable: true, labelAr: 'المهندس' },
  tagsAr: { type: 'array', of: 'string', max: 15, labelAr: 'الوسوم' },
};

const listQueryRules = {
  page: { type: 'integer', min: 1 },
  limit: { type: 'integer', min: 1, max: 100 },
  status: { type: 'enum', values: values(PROJECT_STATUS) },
  type: { type: 'enum', values: values(PROJECT_TYPES) },
  city: { type: 'string', max: 60 },
  q: { type: 'string', max: 100 },
  sort: { type: 'string', max: 40 },
  archived: { type: 'boolean' },
};

/** Loads a project and enforces the action against it, or throws. */
async function loadProjectFor(req, action, { populate = false } = {}) {
  const query = Project.findById(req.params.id);
  if (populate) {
    query
      .populate('owner', 'name email phone role companyName')
      .populate('contractor', 'name email phone companyName')
      .populate('engineer', 'name email phone companyName')
      .populate('team.user', 'name email role');
  }

  const project = await query;
  if (!project) {
    throw ApiError.notFound('المشروع غير موجود.', 'PROJECT_NOT_FOUND');
  }

  assertCanOnResource(req.user, action, project);
  return project;
}

// ===========================================================================
// GET /api/projects
// ===========================================================================

router.get(
  '/',
  requirePermission(ACTIONS.PROJECT_READ),
  validateQuery(listQueryRules),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const sort = parseSort(req.query.sort, [
      'createdAt',
      'nameAr',
      'progressPercent',
      'expectedEndDate',
    ]);

    const visibility = visibilityFilter(req.user);

    const filter = { isArchived: req.query.archived === true };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.type) filter.type = req.query.type;
    if (req.query.city) filter.city = req.query.city;

    // Two independent $or groups (visibility and search) cannot live side by
    // side on one object, so they are combined under $and. Admins get an
    // empty visibility filter, which is simply omitted.
    const andClauses = [];
    if (Object.keys(visibility).length > 0) andClauses.push(visibility);

    if (req.query.q) {
      // Regex rather than $text: partial Arabic matching is more useful here,
      // and the input is escaped so it cannot inject a pattern.
      const pattern = new RegExp(escapeRegex(req.query.q), 'i');
      andClauses.push({
        $or: [{ nameAr: pattern }, { code: pattern }, { descriptionAr: pattern }],
      });
    }

    if (andClauses.length > 0) filter.$and = andClauses;

    const [items, total] = await Promise.all([
      Project.find(filter)
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .populate('owner', 'name companyName')
        .populate('contractor', 'name companyName')
        .lean(),
      Project.countDocuments(filter),
    ]);

    return paginated(res, { items, total, page, limit });
  })
);

// ===========================================================================
// POST /api/projects
// ===========================================================================

router.post(
  '/',
  writeLimiter,
  requirePermission(ACTIONS.PROJECT_CREATE),
  requireActiveSubscription,
  enforcePlanLimit('projects'),
  validateBody(projectBodyRules),
  asyncHandler(async (req, res) => {
    const project = await Project.create({
      ...req.body,
      owner: req.user._id,
      createdBy: req.user._id,
      status: PROJECT_STATUS.DRAFT,
    });

    await AuditLog.record({
      actor: req.user,
      action: 'project.create',
      entityType: 'Project',
      entityId: project._id,
      changes: { nameAr: { from: null, to: project.nameAr } },
      req,
    });

    return created(res, {
      code: 'PROJECT_CREATED',
      message: `تم إنشاء المشروع "${project.nameAr}" برمز ${project.code}.`,
      data: { project },
      meta: req.planLimitCheck
        ? { remaining: req.planLimitCheck.remaining, limit: req.planLimitCheck.limit }
        : undefined,
    });
  })
);

// ===========================================================================
// GET /api/projects/:id
// ===========================================================================

router.get(
  '/:id',
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const project = await loadProjectFor(req, ACTIONS.PROJECT_READ, { populate: true });

    const [phases, taskSummary, tendersCount] = await Promise.all([
      Phase.find({ project: project._id }).sort({ order: 1 }).lean(),
      Task.find({ project: project._id }).select('status dueDate progressPercent').lean(),
      Tender.countDocuments({ project: project._id }),
    ]);

    const weightCheck = progressDomain.validatePhaseWeights(phases);
    const health = progressDomain.projectHealth({
      progressPercent: project.progressPercent,
      startDate: project.startDate,
      endDate: project.expectedEndDate,
      status: project.status,
    });

    return ok(res, {
      data: {
        project,
        phases,
        phaseWeights: weightCheck,
        tasks: progressDomain.summarizeTasks(taskSummary),
        health,
        lagging: progressDomain.findLaggingPhases(phases),
        tendersCount,
        allowedNextStatuses: project.allowedNextStatuses(),
      },
    });
  })
);

// ===========================================================================
// PATCH /api/projects/:id
// ===========================================================================

router.patch(
  '/:id',
  writeLimiter,
  validateParams(idParamRules),
  validateBodyPartial(projectBodyRules),
  asyncHandler(async (req, res) => {
    const project = await loadProjectFor(req, ACTIONS.PROJECT_UPDATE);

    const before = project.toObject();
    Object.assign(project, req.body);
    await project.save();

    const changes = AuditLog.diff(before, project.toObject(), Object.keys(req.body));
    await AuditLog.record({
      actor: req.user,
      action: 'project.update',
      entityType: 'Project',
      entityId: project._id,
      changes,
      req,
    });

    return ok(res, {
      code: 'PROJECT_UPDATED',
      message: 'تم تحديث بيانات المشروع بنجاح.',
      data: { project },
    });
  })
);

// ===========================================================================
// PATCH /api/projects/:id/status
// ===========================================================================

router.patch(
  '/:id/status',
  writeLimiter,
  validateParams(idParamRules),
  validateBody({
    status: {
      type: 'enum',
      values: values(PROJECT_STATUS),
      required: true,
      labelAr: 'الحالة',
    },
  }),
  asyncHandler(async (req, res) => {
    const project = await loadProjectFor(req, ACTIONS.PROJECT_UPDATE);
    const nextStatus = req.body.status;

    if (!project.canTransitionTo(nextStatus)) {
      throw ApiError.badRequest(
        `لا يمكن نقل المشروع من "${project.status}" إلى "${nextStatus}".`,
        'INVALID_STATUS_TRANSITION',
        { from: project.status, to: nextStatus, allowed: project.allowedNextStatuses() }
      );
    }

    const previous = project.status;
    project.status = nextStatus;
    if (nextStatus === PROJECT_STATUS.COMPLETED && !project.actualEndDate) {
      project.actualEndDate = new Date();
    }
    await project.save();

    await AuditLog.record({
      actor: req.user,
      action: 'project.status_change',
      entityType: 'Project',
      entityId: project._id,
      changes: { status: { from: previous, to: nextStatus } },
      req,
    });

    return ok(res, {
      code: 'STATUS_UPDATED',
      message: 'تم تحديث حالة المشروع.',
      data: { status: project.status, allowedNextStatuses: project.allowedNextStatuses() },
    });
  })
);

// ===========================================================================
// DELETE /api/projects/:id   (archive, not a hard delete)
// ===========================================================================

router.delete(
  '/:id',
  writeLimiter,
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const project = await loadProjectFor(req, ACTIONS.PROJECT_DELETE);

    const openTenders = await Tender.countDocuments({
      project: project._id,
      status: 'open',
    });
    if (openTenders > 0) {
      throw ApiError.conflict(
        'لا يمكن أرشفة المشروع ولديه مناقصات مفتوحة. الرجاء إغلاق المناقصات أولاً.',
        'OPEN_TENDERS_EXIST',
        { openTenders }
      );
    }

    // Archiving keeps the history intact and frees a slot in the plan quota.
    project.isArchived = true;
    await project.save({ validateModifiedOnly: true });

    await AuditLog.record({
      actor: req.user,
      action: 'project.archive',
      entityType: 'Project',
      entityId: project._id,
      req,
    });

    return ok(res, {
      code: 'PROJECT_ARCHIVED',
      message: 'تم أرشفة المشروع. يمكنك استعادته في أي وقت من قائمة المشاريع المؤرشفة.',
    });
  })
);

// ===========================================================================
// POST /api/projects/:id/restore
// ===========================================================================

router.post(
  '/:id/restore',
  writeLimiter,
  validateParams(idParamRules),
  requireActiveSubscription,
  enforcePlanLimit('projects'),
  asyncHandler(async (req, res) => {
    const project = await loadProjectFor(req, ACTIONS.PROJECT_UPDATE);

    if (!project.isArchived) {
      throw ApiError.badRequest('هذا المشروع غير مؤرشف.', 'NOT_ARCHIVED');
    }

    project.isArchived = false;
    await project.save({ validateModifiedOnly: true });

    return ok(res, { code: 'PROJECT_RESTORED', message: 'تم استعادة المشروع.' });
  })
);

// ===========================================================================
// POST /api/projects/:id/team
// ===========================================================================

router.post(
  '/:id/team',
  writeLimiter,
  validateParams(idParamRules),
  requireActiveSubscription,
  validateBody({
    userId: { type: 'objectId', required: true, labelAr: 'المستخدم' },
    roleAr: { type: 'string', max: 60, labelAr: 'الدور في المشروع' },
  }),
  asyncHandler(async (req, res) => {
    const project = await loadProjectFor(req, ACTIONS.PROJECT_MANAGE_TEAM);

    const member = await User.findById(req.body.userId).select('name email role isVerified');
    if (!member) {
      throw ApiError.notFound('المستخدم غير موجود.', 'USER_NOT_FOUND');
    }
    if (!member.isVerified) {
      throw ApiError.badRequest(
        'لا يمكن إضافة مستخدم لم يؤكد بريده الإلكتروني بعد.',
        'MEMBER_NOT_VERIFIED'
      );
    }

    const already = (project.team || []).some(
      (entry) => String(entry.user) === String(member._id)
    );
    if (already) {
      throw ApiError.conflict('هذا المستخدم عضو في الفريق بالفعل.', 'ALREADY_MEMBER');
    }

    project.team.push({ user: member._id, roleAr: req.body.roleAr || '' });
    await project.save({ validateModifiedOnly: true });

    await Notification.notify({
      user: member._id,
      type: 'system',
      titleAr: 'تمت إضافتك إلى مشروع',
      bodyAr: `تمت إضافتك إلى فريق مشروع "${project.nameAr}".`,
      link: `/project.html?id=${project._id}`,
      entityType: 'Project',
      entityId: project._id,
    });

    await AuditLog.record({
      actor: req.user,
      action: 'project.team_add',
      entityType: 'Project',
      entityId: project._id,
      changes: { member: { from: null, to: member.email } },
      req,
    });

    return ok(res, {
      code: 'MEMBER_ADDED',
      message: `تمت إضافة ${member.name} إلى فريق المشروع.`,
      data: { team: project.team },
    });
  })
);

// ===========================================================================
// DELETE /api/projects/:id/team/:userId
// ===========================================================================

router.delete(
  '/:id/team/:userId',
  writeLimiter,
  validateParams({
    id: { type: 'objectId', required: true, labelAr: 'المشروع' },
    userId: { type: 'objectId', required: true, labelAr: 'المستخدم' },
  }),
  asyncHandler(async (req, res) => {
    const project = await loadProjectFor(req, ACTIONS.PROJECT_MANAGE_TEAM);

    const sizeBefore = (project.team || []).length;
    project.team = (project.team || []).filter(
      (entry) => String(entry.user) !== String(req.params.userId)
    );

    if (project.team.length === sizeBefore) {
      throw ApiError.notFound('هذا المستخدم ليس عضواً في الفريق.', 'NOT_A_MEMBER');
    }

    await project.save({ validateModifiedOnly: true });

    return ok(res, {
      code: 'MEMBER_REMOVED',
      message: 'تمت إزالة العضو من فريق المشروع.',
      data: { team: project.team },
    });
  })
);

// ===========================================================================
// GET /api/projects/:id/stats
// ===========================================================================

router.get(
  '/:id/stats',
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const project = await loadProjectFor(req, ACTIONS.PROJECT_READ);

    const [phases, tasks, reportsCount, pos] = await Promise.all([
      Phase.find({ project: project._id }).lean(),
      Task.find({ project: project._id }).select('status dueDate progressPercent').lean(),
      ProgressReport.countDocuments({ project: project._id }),
      PurchaseOrder.find({ project: project._id }).select('total status').lean(),
    ]);

    const procurementTotal = pos
      .filter((po) => po.status !== 'cancelled')
      .reduce((sum, po) => sum + (po.total || 0), 0);

    return ok(res, {
      data: {
        progress: {
          computed: progressDomain.computeProjectProgress(phases),
          stored: project.progressPercent,
          expected: progressDomain.expectedProgress({
            startDate: project.startDate,
            endDate: project.expectedEndDate,
          }),
        },
        health: progressDomain.projectHealth({
          progressPercent: project.progressPercent,
          startDate: project.startDate,
          endDate: project.expectedEndDate,
          status: project.status,
        }),
        phases: {
          total: phases.length,
          completed: phases.filter((p) => p.status === 'completed').length,
          weightCheck: progressDomain.validatePhaseWeights(phases),
        },
        tasks: progressDomain.summarizeTasks(tasks),
        reportsCount,
        budget: budgetVariance({
          approved: project.budget?.approved || 0,
          actual: project.budget?.spent || 0,
        }),
        procurement: { orders: pos.length, totalSAR: Math.round(procurementTotal * 100) / 100 },
      },
    });
  })
);

// ===========================================================================
// GET /api/projects/meta/options   (dropdown values for the dashboard)
// ===========================================================================

router.get('/meta/options', (_req, res) =>
  ok(res, {
    data: {
      types: values(PROJECT_TYPES),
      statuses: values(PROJECT_STATUS),
      cities: SAUDI_CITIES,
    },
  })
);

module.exports = router;
