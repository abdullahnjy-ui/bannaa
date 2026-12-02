// src/routes/execution.routes.js
// Phases, tasks and site progress reports. Mounted at /api, after the
// project router, so the paths read /api/projects/:projectId/phases etc.

const express = require('express');

const ApiError = require('../utils/ApiError');
const { ok, created, paginated, parsePagination } = require('../utils/response');
const asyncHandler = require('../middleware/asyncHandler');
const {
  requireAuth,
  requireVerified,
  assertCanOnResource,
} = require('../middleware/auth');
const { requireActiveSubscription } = require('../middleware/subscriptionGate');
const {
  validateBody,
  validateBodyPartial,
  validateQuery,
  validateParams,
} = require('../middleware/validate');
const { writeLimiter } = require('../middleware/rateLimit');

const {
  Project,
  Phase,
  Task,
  ProgressReport,
  AuditLog,
  Notification,
} = require('../models');

const { ACTIONS } = require('../domain/permissions');
const {
  PHASE_STATUS,
  TASK_STATUS,
  PRIORITY,
  values,
} = require('../domain/constants');
const progressDomain = require('../domain/progress');

const router = express.Router();
router.use(requireAuth, requireVerified);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const projectParamRules = {
  projectId: { type: 'objectId', required: true, labelAr: 'المشروع' },
};

async function loadProject(req, action) {
  const project = await Project.findById(req.params.projectId);
  if (!project) {
    throw ApiError.notFound('المشروع غير موجود.', 'PROJECT_NOT_FOUND');
  }
  assertCanOnResource(req.user, action, project);
  return project;
}

/**
 * Recalculates and stores the project's overall progress from its phases.
 * Called after anything that can move a phase.
 */
async function recomputeProjectProgress(projectId) {
  const phases = await Phase.find({ project: projectId }).select(
    'weight progressPercent status'
  );
  const computed = progressDomain.computeProjectProgress(phases);

  await Project.updateOne(
    { _id: projectId },
    { $set: { progressPercent: computed, progressUpdatedAt: new Date() } }
  );
  return computed;
}

// ===========================================================================
// PHASES
// ===========================================================================

const phaseBodyRules = {
  nameAr: { type: 'string', required: true, min: 2, max: 200, labelAr: 'اسم المرحلة' },
  descriptionAr: { type: 'string', max: 2000, labelAr: 'وصف المرحلة' },
  order: { type: 'integer', min: 0, max: 999, labelAr: 'الترتيب' },
  weight: { type: 'number', required: true, min: 0, max: 100, labelAr: 'الوزن' },
  plannedStart: { type: 'date', nullable: true, labelAr: 'تاريخ البداية المخطط' },
  plannedEnd: { type: 'date', nullable: true, labelAr: 'تاريخ النهاية المخطط' },
  budgetAllocated: { type: 'number', min: 0, labelAr: 'الميزانية المخصصة' },
};

router.get(
  '/projects/:projectId/phases',
  validateParams(projectParamRules),
  asyncHandler(async (req, res) => {
    const project = await loadProject(req, ACTIONS.PROJECT_READ);

    const phases = await Phase.find({ project: project._id }).sort({ order: 1 }).lean();

    // Task counts per phase, in one query rather than N.
    const taskCounts = await Task.aggregate([
      { $match: { project: project._id } },
      { $group: { _id: { phase: '$phase', status: '$status' }, count: { $sum: 1 } } },
    ]);

    const countsByPhase = {};
    for (const row of taskCounts) {
      const key = String(row._id.phase || 'none');
      countsByPhase[key] = countsByPhase[key] || {};
      countsByPhase[key][row._id.status] = row.count;
    }

    return ok(res, {
      data: {
        phases: phases.map((phase) => ({
          ...phase,
          taskCounts: countsByPhase[String(phase._id)] || {},
        })),
        weightCheck: progressDomain.validatePhaseWeights(phases),
        projectProgress: progressDomain.computeProjectProgress(phases),
        lagging: progressDomain.findLaggingPhases(phases),
      },
    });
  })
);

router.post(
  '/projects/:projectId/phases',
  writeLimiter,
  validateParams(projectParamRules),
  requireActiveSubscription,
  validateBody(phaseBodyRules),
  asyncHandler(async (req, res) => {
    const project = await loadProject(req, ACTIONS.PHASE_MANAGE);

    // Default the order to the end of the list.
    let order = req.body.order;
    if (order === undefined) {
      const last = await Phase.findOne({ project: project._id }).sort({ order: -1 });
      order = last ? last.order + 1 : 0;
    }

    const phase = await Phase.create({
      ...req.body,
      order,
      project: project._id,
      createdBy: req.user._id,
    });

    const phases = await Phase.find({ project: project._id }).lean();
    const weightCheck = progressDomain.validatePhaseWeights(phases);
    await recomputeProjectProgress(project._id);

    return created(res, {
      code: 'PHASE_CREATED',
      message: 'تمت إضافة المرحلة بنجاح.',
      data: { phase, weightCheck },
      // A weight total other than 100 is a warning, not an error.
      meta: weightCheck.valid ? undefined : { warning: weightCheck.message },
    });
  })
);

router.patch(
  '/phases/:id',
  writeLimiter,
  validateParams({ id: { type: 'objectId', required: true, labelAr: 'المرحلة' } }),
  validateBodyPartial({
    ...phaseBodyRules,
    status: { type: 'enum', values: values(PHASE_STATUS), labelAr: 'الحالة' },
    progressPercent: { type: 'number', min: 0, max: 100, labelAr: 'نسبة الإنجاز' },
    actualStart: { type: 'date', nullable: true, labelAr: 'تاريخ البداية الفعلي' },
    actualEnd: { type: 'date', nullable: true, labelAr: 'تاريخ النهاية الفعلي' },
    budgetSpent: { type: 'number', min: 0, labelAr: 'المصروف' },
  }),
  asyncHandler(async (req, res) => {
    const phase = await Phase.findById(req.params.id).populate(
      'project',
      'owner contractor engineer team'
    );
    if (!phase) {
      throw ApiError.notFound('المرحلة غير موجودة.', 'PHASE_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.PHASE_MANAGE, phase, { project: phase.project });

    const before = phase.toObject();
    Object.assign(phase, req.body);
    await phase.save();

    const projectId = phase.project?._id || phase.project;
    const projectProgress = await recomputeProjectProgress(projectId);

    await AuditLog.record({
      actor: req.user,
      action: 'phase.update',
      entityType: 'Phase',
      entityId: phase._id,
      changes: AuditLog.diff(before, phase.toObject(), Object.keys(req.body)),
      req,
    });

    return ok(res, {
      code: 'PHASE_UPDATED',
      message: 'تم تحديث المرحلة بنجاح.',
      data: { phase, projectProgress },
    });
  })
);

router.delete(
  '/phases/:id',
  writeLimiter,
  validateParams({ id: { type: 'objectId', required: true, labelAr: 'المرحلة' } }),
  asyncHandler(async (req, res) => {
    const phase = await Phase.findById(req.params.id).populate(
      'project',
      'owner contractor engineer team'
    );
    if (!phase) {
      throw ApiError.notFound('المرحلة غير موجودة.', 'PHASE_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.PHASE_MANAGE, phase, { project: phase.project });

    const taskCount = await Task.countDocuments({ phase: phase._id });
    if (taskCount > 0) {
      throw ApiError.conflict(
        `لا يمكن حذف المرحلة ولديها ${taskCount} مهمة مرتبطة. الرجاء حذف المهام أو نقلها أولاً.`,
        'PHASE_HAS_TASKS',
        { taskCount }
      );
    }

    const projectId = phase.project?._id || phase.project;
    await phase.deleteOne();
    const projectProgress = await recomputeProjectProgress(projectId);

    return ok(res, {
      code: 'PHASE_DELETED',
      message: 'تم حذف المرحلة.',
      data: { projectProgress },
    });
  })
);

/** Bulk reorder, so drag-and-drop in the UI is one request. */
router.post(
  '/projects/:projectId/phases/reorder',
  writeLimiter,
  validateParams(projectParamRules),
  validateBody({
    order: {
      type: 'array',
      required: true,
      of: 'objectId',
      min: 1,
      max: 200,
      labelAr: 'ترتيب المراحل',
    },
  }),
  asyncHandler(async (req, res) => {
    const project = await loadProject(req, ACTIONS.PHASE_MANAGE);

    const phases = await Phase.find({ project: project._id }).select('_id');
    const owned = new Set(phases.map((p) => String(p._id)));

    // Every id must belong to this project — otherwise a caller could
    // renumber another project's phases.
    const foreign = req.body.order.filter((id) => !owned.has(id));
    if (foreign.length > 0) {
      throw ApiError.badRequest(
        'بعض المراحل المُرسلة لا تنتمي إلى هذا المشروع.',
        'FOREIGN_PHASE_IDS',
        { foreign }
      );
    }

    await Phase.bulkWrite(
      req.body.order.map((id, index) => ({
        updateOne: { filter: { _id: id }, update: { $set: { order: index } } },
      }))
    );

    return ok(res, { code: 'PHASES_REORDERED', message: 'تم تحديث ترتيب المراحل.' });
  })
);

// ===========================================================================
// TASKS
// ===========================================================================

const taskBodyRules = {
  titleAr: { type: 'string', required: true, min: 2, max: 250, labelAr: 'عنوان المهمة' },
  descriptionAr: { type: 'string', max: 3000, labelAr: 'وصف المهمة' },
  phase: { type: 'objectId', nullable: true, labelAr: 'المرحلة' },
  assignedTo: { type: 'objectId', nullable: true, labelAr: 'المسؤول' },
  priority: { type: 'enum', values: values(PRIORITY), default: PRIORITY.MEDIUM, labelAr: 'الأولوية' },
  startDate: { type: 'date', nullable: true, labelAr: 'تاريخ البداية' },
  dueDate: { type: 'date', nullable: true, labelAr: 'تاريخ الاستحقاق' },
  estimatedHours: { type: 'number', min: 0, max: 100000, labelAr: 'الساعات المقدرة' },
  checklist: {
    type: 'array',
    max: 50,
    labelAr: 'قائمة التحقق',
    of: {
      type: 'object',
      shape: {
        textAr: { type: 'string', required: true, max: 300 },
        done: { type: 'boolean', default: false },
      },
    },
  },
};

router.get(
  '/projects/:projectId/tasks',
  validateParams(projectParamRules),
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 100 },
    status: { type: 'enum', values: values(TASK_STATUS) },
    phase: { type: 'objectId' },
    assignedTo: { type: 'objectId' },
    overdue: { type: 'boolean' },
  }),
  asyncHandler(async (req, res) => {
    const project = await loadProject(req, ACTIONS.PROJECT_READ);
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { project: project._id };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.phase) filter.phase = req.query.phase;
    if (req.query.assignedTo) filter.assignedTo = req.query.assignedTo;
    if (req.query.overdue === true) {
      filter.dueDate = { $lt: new Date() };
      filter.status = { $ne: TASK_STATUS.DONE };
    }

    const [items, total, allTasks] = await Promise.all([
      Task.find(filter)
        .sort({ dueDate: 1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('assignedTo', 'name email')
        .populate('phase', 'nameAr order')
        .lean(),
      Task.countDocuments(filter),
      Task.find({ project: project._id }).select('status dueDate progressPercent').lean(),
    ]);

    // The summary covers the whole project, not just the current page, so the
    // dashboard counters stay stable while paging.
    return ok(res, {
      data: items,
      meta: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
        hasNext: page * limit < total,
        hasPrev: page > 1,
        summary: progressDomain.summarizeTasks(allTasks),
      },
    });
  })
);

router.post(
  '/projects/:projectId/tasks',
  writeLimiter,
  validateParams(projectParamRules),
  requireActiveSubscription,
  validateBody(taskBodyRules),
  asyncHandler(async (req, res) => {
    const project = await loadProject(req, ACTIONS.TASK_MANAGE);

    // A task's phase must belong to the same project.
    if (req.body.phase) {
      const phase = await Phase.findOne({ _id: req.body.phase, project: project._id });
      if (!phase) {
        throw ApiError.badRequest(
          'المرحلة المحددة لا تنتمي إلى هذا المشروع.',
          'PHASE_NOT_IN_PROJECT'
        );
      }
    }

    // The assignee must be on the project.
    if (req.body.assignedTo) {
      const isMember = project.memberIds.includes(String(req.body.assignedTo));
      if (!isMember) {
        throw ApiError.badRequest(
          'لا يمكن إسناد المهمة إلى شخص ليس عضواً في فريق المشروع.',
          'ASSIGNEE_NOT_MEMBER'
        );
      }
    }

    const task = await Task.create({
      ...req.body,
      project: project._id,
      createdBy: req.user._id,
    });

    if (task.assignedTo && String(task.assignedTo) !== String(req.user._id)) {
      await Notification.notify({
        user: task.assignedTo,
        type: 'task_assigned',
        titleAr: 'مهمة جديدة مُسندة إليك',
        bodyAr: `تم إسناد مهمة "${task.titleAr}" إليك في مشروع "${project.nameAr}".`,
        link: `/project.html?id=${project._id}#tasks`,
        entityType: 'Task',
        entityId: task._id,
      });
    }

    return created(res, {
      code: 'TASK_CREATED',
      message: 'تمت إضافة المهمة بنجاح.',
      data: { task },
    });
  })
);

router.patch(
  '/tasks/:id',
  writeLimiter,
  validateParams({ id: { type: 'objectId', required: true, labelAr: 'المهمة' } }),
  validateBodyPartial({
    ...taskBodyRules,
    status: { type: 'enum', values: values(TASK_STATUS), labelAr: 'الحالة' },
    progressPercent: { type: 'number', min: 0, max: 100, nullable: true, labelAr: 'نسبة الإنجاز' },
    actualHours: { type: 'number', min: 0, max: 100000, labelAr: 'الساعات الفعلية' },
    blockedReasonAr: { type: 'string', max: 500, labelAr: 'سبب التعطيل' },
  }),
  asyncHandler(async (req, res) => {
    const task = await Task.findById(req.params.id).populate(
      'project',
      'owner contractor engineer team nameAr'
    );
    if (!task) {
      throw ApiError.notFound('المهمة غير موجودة.', 'TASK_NOT_FOUND');
    }

    // The assignee may always update their own task's progress; anyone else
    // needs full task-management rights on the project.
    const isAssignee = String(task.assignedTo || '') === String(req.user._id);
    if (!isAssignee) {
      assertCanOnResource(req.user, ACTIONS.TASK_MANAGE, task, { project: task.project });
    }

    Object.assign(task, req.body);
    await task.save();

    // Rolling a task up can move its phase, which moves the project.
    if (task.phase) {
      const phaseTasks = await Task.find({ phase: task.phase }).select(
        'status progressPercent'
      );
      const phaseProgress = progressDomain.computePhaseProgressFromTasks(phaseTasks);
      await Phase.updateOne(
        { _id: task.phase },
        { $set: { progressPercent: phaseProgress } }
      );
      await recomputeProjectProgress(task.project?._id || task.project);
    }

    return ok(res, {
      code: 'TASK_UPDATED',
      message: 'تم تحديث المهمة بنجاح.',
      data: { task },
    });
  })
);

router.delete(
  '/tasks/:id',
  writeLimiter,
  validateParams({ id: { type: 'objectId', required: true, labelAr: 'المهمة' } }),
  asyncHandler(async (req, res) => {
    const task = await Task.findById(req.params.id).populate(
      'project',
      'owner contractor engineer team'
    );
    if (!task) {
      throw ApiError.notFound('المهمة غير موجودة.', 'TASK_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.TASK_MANAGE, task, { project: task.project });

    const phaseId = task.phase;
    const projectId = task.project?._id || task.project;
    await task.deleteOne();

    if (phaseId) {
      const phaseTasks = await Task.find({ phase: phaseId }).select('status progressPercent');
      await Phase.updateOne(
        { _id: phaseId },
        { $set: { progressPercent: progressDomain.computePhaseProgressFromTasks(phaseTasks) } }
      );
      await recomputeProjectProgress(projectId);
    }

    return ok(res, { code: 'TASK_DELETED', message: 'تم حذف المهمة.' });
  })
);

// ===========================================================================
// PROGRESS REPORTS
// ===========================================================================

router.get(
  '/projects/:projectId/reports',
  validateParams(projectParamRules),
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 100 },
    phase: { type: 'objectId' },
    approved: { type: 'boolean' },
  }),
  asyncHandler(async (req, res) => {
    const project = await loadProject(req, ACTIONS.REPORT_READ);
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { project: project._id };
    if (req.query.phase) filter.phase = req.query.phase;
    if (req.query.approved !== undefined) filter.isApproved = req.query.approved;

    const [items, total] = await Promise.all([
      ProgressReport.find(filter)
        .sort({ reportDate: -1 })
        .skip(skip)
        .limit(limit)
        .populate('reportedBy', 'name companyName role')
        .populate('phase', 'nameAr order')
        .populate('approvedBy', 'name')
        .lean(),
      ProgressReport.countDocuments(filter),
    ]);

    return paginated(res, { items, total, page, limit });
  })
);

router.post(
  '/projects/:projectId/reports',
  writeLimiter,
  validateParams(projectParamRules),
  requireActiveSubscription,
  validateBody({
    phase: { type: 'objectId', nullable: true, labelAr: 'المرحلة' },
    reportDate: { type: 'date', labelAr: 'تاريخ التقرير' },
    progressPercent: { type: 'number', required: true, min: 0, max: 100, labelAr: 'نسبة الإنجاز' },
    workDoneAr: { type: 'string', required: true, min: 10, max: 5000, labelAr: 'الأعمال المنفذة' },
    issuesAr: { type: 'string', max: 3000, labelAr: 'المعوقات' },
    nextStepsAr: { type: 'string', max: 3000, labelAr: 'الخطوات القادمة' },
    weatherAr: { type: 'string', max: 60, labelAr: 'حالة الطقس' },
    manpowerCount: { type: 'integer', min: 0, max: 100000, labelAr: 'عدد العمالة' },
    equipmentUsedAr: { type: 'array', of: 'string', max: 30, labelAr: 'المعدات' },
    safetyIncidents: { type: 'integer', min: 0, max: 1000, labelAr: 'حوادث السلامة' },
    safetyNotesAr: { type: 'string', max: 2000, labelAr: 'ملاحظات السلامة' },
    materialsUsed: {
      type: 'array',
      max: 50,
      labelAr: 'المواد المستخدمة',
      of: {
        type: 'object',
        shape: {
          material: { type: 'objectId', nullable: true },
          nameAr: { type: 'string', required: true, max: 200 },
          unit: { type: 'string', max: 20 },
          quantity: { type: 'number', required: true, min: 0 },
        },
      },
    },
  }),
  asyncHandler(async (req, res) => {
    const project = await loadProject(req, ACTIONS.REPORT_CREATE);

    if (req.body.phase) {
      const phase = await Phase.findOne({ _id: req.body.phase, project: project._id });
      if (!phase) {
        throw ApiError.badRequest(
          'المرحلة المحددة لا تنتمي إلى هذا المشروع.',
          'PHASE_NOT_IN_PROJECT'
        );
      }
      // Progress must not go backwards without an explicit correction.
      if (req.body.progressPercent < phase.progressPercent) {
        throw ApiError.badRequest(
          `نسبة الإنجاز المُدخلة (${req.body.progressPercent}%) أقل من النسبة المسجلة حالياً ` +
            `للمرحلة (${phase.progressPercent}%). الرجاء المراجعة.`,
          'PROGRESS_REGRESSION',
          { current: phase.progressPercent, submitted: req.body.progressPercent }
        );
      }
    }

    let report;
    try {
      report = await ProgressReport.create({
        ...req.body,
        project: project._id,
        reportedBy: req.user._id,
      });
    } catch (err) {
      // The one-report-per-phase-per-day unique index.
      if (err.code === 11000) {
        throw ApiError.conflict(
          'يوجد تقرير مسجَّل لهذه المرحلة في نفس التاريخ. الرجاء تعديل التقرير الحالي.',
          'REPORT_ALREADY_EXISTS'
        );
      }
      throw err;
    }

    await Notification.notify({
      user: project.owner,
      type: 'report_submitted',
      titleAr: 'تقرير تقدم جديد',
      bodyAr: `تم تسجيل تقرير تقدم جديد في مشروع "${project.nameAr}" بنسبة ${req.body.progressPercent}%.`,
      link: `/project.html?id=${project._id}#reports`,
      entityType: 'ProgressReport',
      entityId: report._id,
    });

    return created(res, {
      code: 'REPORT_CREATED',
      message:
        'تم تسجيل تقرير التقدم بنجاح. سيتم تحديث نسبة إنجاز المرحلة بعد اعتماد التقرير.',
      data: { report },
    });
  })
);

router.post(
  '/reports/:id/approve',
  writeLimiter,
  validateParams({ id: { type: 'objectId', required: true, labelAr: 'التقرير' } }),
  validateBody({ notesAr: { type: 'string', max: 1000, labelAr: 'ملاحظات الاعتماد' } }),
  asyncHandler(async (req, res) => {
    const report = await ProgressReport.findById(req.params.id).populate(
      'project',
      'owner contractor engineer team nameAr'
    );
    if (!report) {
      throw ApiError.notFound('التقرير غير موجود.', 'REPORT_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.REPORT_APPROVE, report, {
      project: report.project,
    });

    if (report.isApproved) {
      throw ApiError.badRequest('هذا التقرير معتمد بالفعل.', 'ALREADY_APPROVED');
    }
    if (String(report.reportedBy) === String(req.user._id)) {
      throw ApiError.forbidden(
        'لا يمكنك اعتماد تقرير قمت بتسجيله بنفسك.',
        'CANNOT_SELF_APPROVE'
      );
    }

    report.isApproved = true;
    report.approvedBy = req.user._id;
    report.approvalNotesAr = req.body.notesAr || '';
    await report.save();

    // Approval is what moves the official progress figure.
    let projectProgress = null;
    if (report.phase) {
      await Phase.updateOne(
        { _id: report.phase },
        { $set: { progressPercent: report.progressPercent } }
      );
      projectProgress = await recomputeProjectProgress(
        report.project?._id || report.project
      );
    }

    await Notification.notify({
      user: report.reportedBy,
      type: 'system',
      titleAr: 'تم اعتماد تقريرك',
      bodyAr: `تم اعتماد تقرير التقدم الخاص بك في مشروع "${report.project?.nameAr || ''}".`,
      entityType: 'ProgressReport',
      entityId: report._id,
    });

    await AuditLog.record({
      actor: req.user,
      action: 'report.approve',
      entityType: 'ProgressReport',
      entityId: report._id,
      changes: { progressPercent: { from: null, to: report.progressPercent } },
      req,
    });

    return ok(res, {
      code: 'REPORT_APPROVED',
      message: 'تم اعتماد التقرير وتحديث نسبة الإنجاز.',
      data: { report, projectProgress },
    });
  })
);

router.post(
  '/reports/:id/reject',
  writeLimiter,
  validateParams({ id: { type: 'objectId', required: true, labelAr: 'التقرير' } }),
  validateBody({
    reasonAr: { type: 'string', required: true, min: 5, max: 1000, labelAr: 'سبب الرفض' },
  }),
  asyncHandler(async (req, res) => {
    const report = await ProgressReport.findById(req.params.id).populate(
      'project',
      'owner contractor engineer team nameAr'
    );
    if (!report) {
      throw ApiError.notFound('التقرير غير موجود.', 'REPORT_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.REPORT_APPROVE, report, {
      project: report.project,
    });

    report.isRejected = true;
    report.rejectionReasonAr = req.body.reasonAr;
    await report.save();

    await Notification.notify({
      user: report.reportedBy,
      type: 'system',
      titleAr: 'تم رفض تقرير التقدم',
      bodyAr: `تم رفض تقريرك: ${req.body.reasonAr}`,
      entityType: 'ProgressReport',
      entityId: report._id,
    });

    return ok(res, {
      code: 'REPORT_REJECTED',
      message: 'تم رفض التقرير وإشعار مُقدِّمه بالسبب.',
      data: { report },
    });
  })
);

module.exports = router;
