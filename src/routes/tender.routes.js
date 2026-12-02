// src/routes/tender.routes.js
// Exports two routers: tenderRouter (/api/tenders) and bidRouter (/api/bids).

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
  Tender,
  Bid,
  Project,
  User,
  ContractorProfile,
  AuditLog,
  Notification,
} = require('../models');

const { ACTIONS, sameId } = require('../domain/permissions');
const {
  TENDER_STATUS,
  BID_STATUS,
  PROJECT_STATUS,
  UNITS,
  ROLES,
  values,
} = require('../domain/constants');
const tenderDomain = require('../domain/tender');
const { escapeRegex } = require('../domain/validators');
const { formatSAR } = require('../domain/pricing');
const mailer = require('../utils/mailer');
const config = require('../config/env');

const tenderRouter = express.Router();
const bidRouter = express.Router();

tenderRouter.use(requireAuth, requireVerified);
bidRouter.use(requireAuth, requireVerified);

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const tenderBodyRules = {
  project: { type: 'objectId', required: true, labelAr: 'المشروع' },
  titleAr: { type: 'string', required: true, min: 3, max: 250, labelAr: 'عنوان المناقصة' },
  descriptionAr: { type: 'string', max: 5000, labelAr: 'وصف المناقصة' },
  scopeOfWork: { type: 'string', max: 20000, labelAr: 'نطاق العمل' },
  type: { type: 'enum', values: ['open', 'invited'], default: 'open', labelAr: 'نوع المناقصة' },
  submissionDeadline: {
    type: 'date',
    required: true,
    future: true,
    labelAr: 'الموعد النهائي لتقديم العروض',
  },
  expectedDurationDays: { type: 'integer', min: 1, max: 10_000, labelAr: 'مدة التنفيذ المتوقعة' },
  expectedStartDate: { type: 'date', nullable: true, labelAr: 'تاريخ البدء المتوقع' },
  budgetRange: {
    type: 'object',
    shape: {
      min: { type: 'number', min: 0 },
      max: { type: 'number', min: 0 },
      isPublic: { type: 'boolean' },
    },
  },
  invitedContractors: { type: 'array', of: 'objectId', max: 50, labelAr: 'المقاولون المدعوون' },
  requirementsAr: { type: 'array', of: 'string', max: 30, labelAr: 'الشروط والمتطلبات' },
  minClassificationGrade: { type: 'integer', min: 1, max: 5, labelAr: 'درجة التصنيف المطلوبة' },
};

const bidBodyRules = {
  amountSAR: { type: 'number', required: true, min: 1, labelAr: 'قيمة العرض' },
  vatIncluded: { type: 'boolean', default: false, labelAr: 'شامل الضريبة' },
  durationDays: { type: 'integer', required: true, min: 1, max: 10_000, labelAr: 'مدة التنفيذ' },
  notesAr: { type: 'string', max: 5000, labelAr: 'ملاحظات' },
  paymentTermsAr: { type: 'string', max: 1000, labelAr: 'شروط الدفع' },
  warrantyMonths: { type: 'integer', min: 0, max: 600, labelAr: 'مدة الضمان' },
  proposedStartDate: { type: 'date', nullable: true, labelAr: 'تاريخ البدء المقترح' },
  breakdown: {
    type: 'array',
    max: 200,
    labelAr: 'تفاصيل البنود',
    of: {
      type: 'object',
      shape: {
        descriptionAr: { type: 'string', required: true, max: 300 },
        unit: { type: 'enum', values: values(UNITS), default: UNITS.LS },
        quantity: { type: 'number', required: true, min: 0.001 },
        unitPrice: { type: 'number', required: true, min: 0 },
      },
    },
  },
};

async function loadTenderFor(req, action, { populate = false } = {}) {
  const query = Tender.findById(req.params.id);
  if (populate) {
    query
      .populate('project', 'nameAr code city owner contractor engineer team status')
      .populate('owner', 'name companyName email')
      .populate('awardedTo', 'name companyName email');
  } else {
    query.populate('project', 'owner contractor engineer team');
  }

  const tender = await query;
  if (!tender) {
    throw ApiError.notFound('المناقصة غير موجودة.', 'TENDER_NOT_FOUND');
  }

  assertCanOnResource(req.user, action, tender, {
    project: typeof tender.project === 'object' ? tender.project : null,
  });
  return tender;
}

/** Can this user see the bids on this tender, or only their own? */
function canSeeAllBids(user, tender) {
  if (user.role === ROLES.ADMIN) return true;
  if (sameId(tender.owner, user._id)) return true;
  const project = tender.project;
  if (project && typeof project === 'object') {
    if (sameId(project.owner, user._id)) return true;
    if (sameId(project.engineer, user._id)) return true;
  }
  return false;
}

// ===========================================================================
// GET /api/tenders
// ===========================================================================

tenderRouter.get(
  '/',
  requirePermission(ACTIONS.TENDER_READ),
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 100 },
    status: { type: 'enum', values: values(TENDER_STATUS) },
    scope: { type: 'enum', values: ['mine', 'available', 'all'], default: 'available' },
    city: { type: 'string', max: 60 },
    q: { type: 'string', max: 100 },
    sort: { type: 'string', max: 40 },
  }),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const sort = parseSort(req.query.sort, [
      'createdAt',
      'submissionDeadline',
      'bidsCount',
    ]);

    const filter = {};
    const andClauses = [];

    if (req.query.status) filter.status = req.query.status;

    if (req.query.scope === 'mine') {
      filter.owner = req.user._id;
    } else if (req.query.scope === 'available') {
      // Open tenders a contractor may actually bid on: public ones, plus
      // invited ones they were invited to. Never their own.
      filter.status = filter.status || TENDER_STATUS.OPEN;
      filter.submissionDeadline = { $gt: new Date() };
      filter.owner = { $ne: req.user._id };
      andClauses.push({
        $or: [{ type: 'open' }, { type: 'invited', invitedContractors: req.user._id }],
      });
    } else if (req.user.role !== ROLES.ADMIN) {
      // 'all' is admin-only; everyone else falls back to their own tenders.
      filter.owner = req.user._id;
    }

    if (req.query.q) {
      const pattern = new RegExp(escapeRegex(req.query.q), 'i');
      andClauses.push({ $or: [{ titleAr: pattern }, { code: pattern }] });
    }

    if (andClauses.length > 0) filter.$and = andClauses;

    const [items, total] = await Promise.all([
      Tender.find(filter)
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .populate('project', 'nameAr code city type')
        .populate('owner', 'name companyName')
        .lean(),
      Tender.countDocuments(filter),
    ]);

    // Hide a private budget range from non-owners.
    const sanitized = items.map((tender) => {
      if (!tender.budgetRange?.isPublic && !sameId(tender.owner?._id, req.user._id)) {
        return { ...tender, budgetRange: { isPublic: false } };
      }
      return tender;
    });

    return paginated(res, { items: sanitized, total, page, limit });
  })
);

// ===========================================================================
// POST /api/tenders
// ===========================================================================

tenderRouter.post(
  '/',
  writeLimiter,
  requirePermission(ACTIONS.TENDER_CREATE),
  requireActiveSubscription,
  enforcePlanLimit('tenders'),
  validateBody(tenderBodyRules),
  asyncHandler(async (req, res) => {
    const project = await Project.findById(req.body.project);
    if (!project) {
      throw ApiError.notFound('المشروع غير موجود.', 'PROJECT_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.TENDER_CREATE, project);

    if (project.isArchived) {
      throw ApiError.badRequest(
        'لا يمكن إنشاء مناقصة على مشروع مؤرشف.',
        'PROJECT_ARCHIVED'
      );
    }

    if (req.body.type === 'invited' && (req.body.invitedContractors || []).length === 0) {
      throw ApiError.badRequest(
        'مناقصة بالدعوة تتطلب تحديد مقاول واحد على الأقل.',
        'NO_INVITEES'
      );
    }

    const tender = await Tender.create({
      ...req.body,
      owner: req.user._id,
      status: TENDER_STATUS.DRAFT,
    });

    await AuditLog.record({
      actor: req.user,
      action: 'tender.create',
      entityType: 'Tender',
      entityId: tender._id,
      changes: { titleAr: { from: null, to: tender.titleAr } },
      req,
    });

    return created(res, {
      code: 'TENDER_CREATED',
      message: `تم إنشاء المناقصة "${tender.titleAr}" كمسودة. الرجاء نشرها لتصبح متاحة للمقاولين.`,
      data: { tender },
    });
  })
);

// ===========================================================================
// GET /api/tenders/:id
// ===========================================================================

tenderRouter.get(
  '/:id',
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const tender = await loadTenderFor(req, ACTIONS.TENDER_READ, { populate: true });

    const isOwnerSide = canSeeAllBids(req.user, tender);
    const payload = tender.toObject();

    if (!payload.budgetRange?.isPublic && !isOwnerSide) {
      payload.budgetRange = { isPublic: false };
    }

    // What this contractor may do right now.
    let myBid = null;
    let eligibility = null;
    if (!isOwnerSide) {
      myBid = await Bid.findOne({ tender: tender._id, contractor: req.user._id });
      eligibility = tenderDomain.canSubmitBid({
        tender,
        contractorId: req.user._id,
        existingBid: myBid,
      });
    }

    return ok(res, {
      data: {
        tender: payload,
        isOwnerSide,
        myBid,
        eligibility,
        publishCheck: isOwnerSide ? tenderDomain.canPublishTender(tender) : null,
        hoursRemaining: tenderDomain.hoursUntilDeadline(tender),
      },
    });
  })
);

// ===========================================================================
// PATCH /api/tenders/:id
// ===========================================================================

tenderRouter.patch(
  '/:id',
  writeLimiter,
  validateParams(idParamRules),
  validateBodyPartial({ ...tenderBodyRules, project: { type: 'objectId' } }),
  asyncHandler(async (req, res) => {
    const tender = await loadTenderFor(req, ACTIONS.TENDER_UPDATE);

    if ([TENDER_STATUS.AWARDED, TENDER_STATUS.CANCELLED].includes(tender.status)) {
      throw ApiError.badRequest(
        'لا يمكن تعديل مناقصة تمت ترسيتها أو إلغاؤها.',
        'TENDER_LOCKED'
      );
    }

    // Once bids exist, changing the commercial terms would be unfair.
    if (tender.bidsCount > 0) {
      const locked = ['scopeOfWork', 'budgetRange', 'expectedDurationDays'].filter(
        (field) => field in req.body
      );
      if (locked.length > 0) {
        throw ApiError.conflict(
          'لا يمكن تعديل نطاق العمل أو الميزانية بعد استلام عروض. الرجاء إلغاء المناقصة وإنشاء واحدة جديدة.',
          'TENDER_HAS_BIDS',
          { lockedFields: locked, bidsCount: tender.bidsCount }
        );
      }
    }

    const before = tender.toObject();
    Object.assign(tender, req.body);
    await tender.save();

    await AuditLog.record({
      actor: req.user,
      action: 'tender.update',
      entityType: 'Tender',
      entityId: tender._id,
      changes: AuditLog.diff(before, tender.toObject(), Object.keys(req.body)),
      req,
    });

    return ok(res, {
      code: 'TENDER_UPDATED',
      message: 'تم تحديث المناقصة بنجاح.',
      data: { tender },
    });
  })
);

// ===========================================================================
// POST /api/tenders/:id/publish
// ===========================================================================

tenderRouter.post(
  '/:id/publish',
  writeLimiter,
  validateParams(idParamRules),
  requireActiveSubscription,
  asyncHandler(async (req, res) => {
    const tender = await loadTenderFor(req, ACTIONS.TENDER_PUBLISH);

    const check = tenderDomain.canPublishTender(tender);
    if (!check.allowed) {
      throw ApiError.badRequest(check.message, check.code, { missing: check.missing });
    }

    tender.status = TENDER_STATUS.OPEN;
    tender.publishedAt = new Date();
    await tender.save();

    // Move the project into its tendering phase, if that is a legal move.
    const project = await Project.findById(tender.project);
    if (project && project.canTransitionTo(PROJECT_STATUS.TENDERING)) {
      project.status = PROJECT_STATUS.TENDERING;
      await project.save({ validateModifiedOnly: true });
    }

    // Notify invitees (and email them).
    let invited = [];
    if (tender.type === 'invited' && tender.invitedContractors?.length) {
      invited = await User.find({ _id: { $in: tender.invitedContractors } }).select(
        'name email'
      );

      await Notification.notifyMany(
        invited.map((u) => u._id),
        {
          type: 'tender_invitation',
          titleAr: 'دعوة لتقديم عرض سعر',
          bodyAr: `تمت دعوتك لتقديم عرض على مناقصة "${tender.titleAr}".`,
          link: `/tender.html?id=${tender._id}`,
          entityType: 'Tender',
          entityId: tender._id,
        }
      );

      // Sent sequentially and never awaited as a group, so one bad address
      // does not abort the rest.
      for (const contractor of invited) {
        await mailer.sendTenderInvitationEmail({
          to: contractor.email,
          name: contractor.name,
          tenderTitleAr: tender.titleAr,
          deadline: tender.submissionDeadline,
          tenderUrl: new URL(
            `/tender.html?id=${tender._id}`,
            `${config.baseUrl}/`
          ).toString(),
        });
      }
    }

    await AuditLog.record({
      actor: req.user,
      action: 'tender.publish',
      entityType: 'Tender',
      entityId: tender._id,
      req,
    });

    return ok(res, {
      code: 'TENDER_PUBLISHED',
      message:
        tender.type === 'invited'
          ? `تم نشر المناقصة وإرسال الدعوات إلى ${invited.length} مقاول.`
          : 'تم نشر المناقصة وهي متاحة الآن لتلقي العروض.',
      data: { tender, invitedCount: invited.length },
    });
  })
);

// ===========================================================================
// POST /api/tenders/:id/close  &  /cancel
// ===========================================================================

tenderRouter.post(
  '/:id/close',
  writeLimiter,
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const tender = await loadTenderFor(req, ACTIONS.TENDER_UPDATE);

    if (tender.status !== TENDER_STATUS.OPEN) {
      throw ApiError.badRequest('يمكن إغلاق المناقصات المفتوحة فقط.', 'TENDER_NOT_OPEN');
    }

    tender.status = TENDER_STATUS.CLOSED;
    tender.closedAt = new Date();
    await tender.save();

    return ok(res, {
      code: 'TENDER_CLOSED',
      message: 'تم إغلاق المناقصة. لم يعد بإمكان المقاولين تقديم عروض جديدة.',
    });
  })
);

tenderRouter.post(
  '/:id/cancel',
  writeLimiter,
  validateParams(idParamRules),
  validateBody({ reasonAr: { type: 'string', max: 500, labelAr: 'سبب الإلغاء' } }),
  asyncHandler(async (req, res) => {
    const tender = await loadTenderFor(req, ACTIONS.TENDER_CANCEL);

    if (tender.status === TENDER_STATUS.AWARDED) {
      throw ApiError.badRequest(
        'لا يمكن إلغاء مناقصة تمت ترسيتها.',
        'ALREADY_AWARDED'
      );
    }

    tender.status = TENDER_STATUS.CANCELLED;
    tender.cancelledAt = new Date();
    tender.cancellationReason = req.body.reasonAr || '';
    await tender.save();

    // Tell every bidder their bid is no longer in play.
    const bidders = await Bid.find({ tender: tender._id }).select('contractor');
    await Notification.notifyMany(
      bidders.map((b) => b.contractor),
      {
        type: 'system',
        titleAr: 'تم إلغاء مناقصة',
        bodyAr: `تم إلغاء مناقصة "${tender.titleAr}"${req.body.reasonAr ? `: ${req.body.reasonAr}` : '.'}`,
        entityType: 'Tender',
        entityId: tender._id,
      }
    );

    await AuditLog.record({
      actor: req.user,
      action: 'tender.cancel',
      entityType: 'Tender',
      entityId: tender._id,
      changes: { reason: { from: null, to: req.body.reasonAr || '' } },
      req,
    });

    return ok(res, { code: 'TENDER_CANCELLED', message: 'تم إلغاء المناقصة.' });
  })
);

// ===========================================================================
// GET /api/tenders/:id/bids
// ===========================================================================

tenderRouter.get(
  '/:id/bids',
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const tender = await loadTenderFor(req, ACTIONS.TENDER_READ);
    const isOwnerSide = canSeeAllBids(req.user, tender);

    // A contractor sees only their own bid; the owner sees them all.
    const filter = isOwnerSide
      ? { tender: tender._id }
      : { tender: tender._id, contractor: req.user._id };

    const bids = await Bid.find(filter)
      .sort({ amountSAR: 1 })
      .populate('contractor', 'name companyName email phone');

    // Before the deadline, hide rival amounts even from the owner, so the
    // process cannot leak a competitor's number mid-tender.
    const deadlinePassed = tenderDomain.isDeadlinePassed(tender);
    const sealed = isOwnerSide && !deadlinePassed && tender.status === TENDER_STATUS.OPEN;

    return ok(res, {
      data: {
        bids: sealed
          ? bids.map((bid) => ({
              id: bid._id,
              contractor: bid.contractor,
              submittedAt: bid.submittedAt,
              status: bid.status,
              sealed: true,
            }))
          : bids,
        sealed,
        count: bids.length,
        message: sealed
          ? 'العروض مُغلقة حتى انتهاء الموعد النهائي، لضمان عدالة المنافسة.'
          : '',
      },
    });
  })
);

// ===========================================================================
// POST /api/tenders/:id/bids   (contractor submits)
// ===========================================================================

tenderRouter.post(
  '/:id/bids',
  writeLimiter,
  validateParams(idParamRules),
  requirePermission(ACTIONS.BID_CREATE),
  requireActiveSubscription,
  enforcePlanLimit('bidsPerMonth'),
  validateBody(bidBodyRules),
  asyncHandler(async (req, res) => {
    const tender = await Tender.findById(req.params.id);
    if (!tender) {
      throw ApiError.notFound('المناقصة غير موجودة.', 'TENDER_NOT_FOUND');
    }

    const existingBid = await Bid.findOne({
      tender: tender._id,
      contractor: req.user._id,
    });

    const eligibility = tenderDomain.canSubmitBid({
      tender,
      contractorId: req.user._id,
      existingBid,
    });
    if (!eligibility.allowed) {
      throw ApiError.forbidden(eligibility.message, eligibility.code);
    }

    // Classification requirement, when the owner set one.
    if (tender.minClassificationGrade) {
      const profile = await ContractorProfile.findOne({ user: req.user._id });
      const grade = profile?.classificationGrade;
      if (!grade || grade > tender.minClassificationGrade) {
        throw ApiError.forbidden(
          `هذه المناقصة تتطلب درجة تصنيف ${tender.minClassificationGrade} أو أفضل. ` +
            'الرجاء تحديث ملف شركتك ودرجة التصنيف.',
          'CLASSIFICATION_TOO_LOW',
          { required: tender.minClassificationGrade, yours: grade || null }
        );
      }
    }

    // A previously withdrawn bid is replaced rather than duplicated.
    if (existingBid && existingBid.status === BID_STATUS.WITHDRAWN) {
      await existingBid.deleteOne();
    }

    const bid = await Bid.create({
      ...req.body,
      tender: tender._id,
      project: tender.project,
      contractor: req.user._id,
      status: BID_STATUS.SUBMITTED,
      submittedAt: new Date(),
    });

    await Tender.updateOne({ _id: tender._id }, { $inc: { bidsCount: 1 } });

    await Notification.notify({
      user: tender.owner,
      type: 'bid_received',
      titleAr: 'عرض سعر جديد',
      bodyAr: `تم تقديم عرض جديد على مناقصة "${tender.titleAr}".`,
      link: `/tender.html?id=${tender._id}`,
      entityType: 'Bid',
      entityId: bid._id,
    });

    await AuditLog.record({
      actor: req.user,
      action: 'bid.submit',
      entityType: 'Bid',
      entityId: bid._id,
      changes: { amountSAR: { from: null, to: bid.amountSAR } },
      req,
    });

    return created(res, {
      code: 'BID_SUBMITTED',
      message: `تم تقديم عرضك بقيمة ${formatSAR(bid.amountSAR)} بنجاح.`,
      data: {
        bid,
        breakdownWarning:
          bid.breakdownMatchesAmount === false
            ? 'تنبيه: مجموع البنود لا يساوي قيمة العرض الإجمالية. الرجاء المراجعة.'
            : null,
      },
    });
  })
);

// ===========================================================================
// GET /api/tenders/:id/evaluation   (owner only)
// ===========================================================================

tenderRouter.get(
  '/:id/evaluation',
  validateParams(idParamRules),
  validateQuery({
    weightPrice: { type: 'number', min: 0, max: 1 },
    weightDuration: { type: 'number', min: 0, max: 1 },
  }),
  asyncHandler(async (req, res) => {
    const tender = await loadTenderFor(req, ACTIONS.BID_READ_ALL);

    if (!canSeeAllBids(req.user, tender)) {
      throw ApiError.forbidden(
        'تقييم العروض متاح لصاحب المناقصة والمهندس المشرف فقط.',
        'NOT_TENDER_OWNER'
      );
    }

    const bids = await Bid.find({ tender: tender._id }).populate(
      'contractor',
      'name companyName'
    );

    const ranked = tenderDomain.rankBids(bids, {
      weightPrice: req.query.weightPrice ?? 0.7,
      weightDuration: req.query.weightDuration ?? 0.3,
    });

    return ok(res, {
      data: {
        statistics: tenderDomain.bidStatistics(bids),
        ranking: ranked.map((entry) => ({
          rank: entry.rank,
          score: entry.score,
          priceScore: entry.priceScore,
          durationScore: entry.durationScore,
          bid: {
            id: entry.bid._id,
            contractor: entry.bid.contractor,
            amountSAR: entry.bid.amountSAR,
            amountFormatted: formatSAR(entry.bid.amountSAR),
            durationDays: entry.bid.durationDays,
            status: entry.bid.status,
            breakdownMatchesAmount: entry.bid.breakdownMatchesAmount,
          },
        })),
        lowest: tenderDomain.lowestBid(bids)?._id || null,
        outliers: tenderDomain.flagOutliers(bids),
      },
    });
  })
);

// ===========================================================================
// POST /api/tenders/:id/award
// ===========================================================================

tenderRouter.post(
  '/:id/award',
  writeLimiter,
  validateParams(idParamRules),
  validateBody({
    bidId: { type: 'objectId', required: true, labelAr: 'العرض' },
    noteAr: { type: 'string', max: 1000, labelAr: 'ملاحظة الترسية' },
  }),
  asyncHandler(async (req, res) => {
    const tender = await loadTenderFor(req, ACTIONS.TENDER_AWARD);
    const bid = await Bid.findById(req.body.bidId).populate('contractor', 'name email');

    const check = tenderDomain.canAwardTender({ tender, bid });
    if (!check.allowed) {
      throw ApiError.badRequest(check.message, check.code);
    }

    const now = new Date();

    // Award the winner, reject the rest.
    bid.status = BID_STATUS.AWARDED;
    bid.awardedAt = now;
    await bid.save();

    await Bid.updateMany(
      {
        tender: tender._id,
        _id: { $ne: bid._id },
        status: { $in: [BID_STATUS.SUBMITTED, BID_STATUS.SHORTLISTED] },
      },
      {
        $set: {
          status: BID_STATUS.REJECTED,
          rejectedAt: now,
          rejectionReasonAr: 'تمت ترسية المناقصة على عرض آخر.',
        },
      }
    );

    tender.status = TENDER_STATUS.AWARDED;
    tender.awardedBid = bid._id;
    tender.awardedTo = bid.contractor._id;
    tender.awardedAt = now;
    tender.awardNote = req.body.noteAr || '';
    await tender.save();

    // Attach the winning contractor to the project and start execution.
    const project = await Project.findById(tender.project);
    if (project) {
      project.contractor = bid.contractor._id;
      if (project.canTransitionTo(PROJECT_STATUS.IN_PROGRESS)) {
        project.status = PROJECT_STATUS.IN_PROGRESS;
        if (!project.startDate) project.startDate = now;
      }
      await project.save({ validateModifiedOnly: true });
    }

    await Notification.notify({
      user: bid.contractor._id,
      type: 'bid_awarded',
      titleAr: 'تمت ترسية المناقصة عليك',
      bodyAr: `تمت ترسية مناقصة "${tender.titleAr}" على عرضكم بقيمة ${formatSAR(bid.amountSAR)}.`,
      link: `/tender.html?id=${tender._id}`,
      entityType: 'Tender',
      entityId: tender._id,
    });

    await mailer.sendBidAwardedEmail({
      to: bid.contractor.email,
      name: bid.contractor.name,
      tenderTitleAr: tender.titleAr,
      amountSAR: formatSAR(bid.amountSAR, { withSymbol: false }),
      tenderUrl: new URL(`/tender.html?id=${tender._id}`, `${config.baseUrl}/`).toString(),
    });

    await AuditLog.record({
      actor: req.user,
      action: 'tender.award',
      entityType: 'Tender',
      entityId: tender._id,
      changes: {
        awardedTo: { from: null, to: bid.contractor.email },
        amountSAR: { from: null, to: bid.amountSAR },
      },
      req,
    });

    return ok(res, {
      code: 'TENDER_AWARDED',
      message: `تمت ترسية المناقصة على ${bid.contractor.name} بقيمة ${formatSAR(bid.amountSAR)}.`,
      data: { tender, awardedBid: bid },
    });
  })
);

// ===========================================================================
// POST /api/tenders/:id/bids/:bidId/shortlist
// ===========================================================================

tenderRouter.post(
  '/:id/bids/:bidId/shortlist',
  writeLimiter,
  validateParams({
    id: { type: 'objectId', required: true, labelAr: 'المناقصة' },
    bidId: { type: 'objectId', required: true, labelAr: 'العرض' },
  }),
  asyncHandler(async (req, res) => {
    const tender = await loadTenderFor(req, ACTIONS.TENDER_UPDATE);
    const bid = await Bid.findOne({ _id: req.params.bidId, tender: tender._id });

    if (!bid) {
      throw ApiError.notFound('العرض غير موجود في هذه المناقصة.', 'BID_NOT_FOUND');
    }
    if (bid.status !== BID_STATUS.SUBMITTED) {
      throw ApiError.badRequest(
        'يمكن ترشيح العروض المُقدَّمة فقط.',
        'BID_NOT_SUBMITTED',
        { status: bid.status }
      );
    }

    bid.status = BID_STATUS.SHORTLISTED;
    bid.shortlistedAt = new Date();
    await bid.save();

    return ok(res, {
      code: 'BID_SHORTLISTED',
      message: 'تم إضافة العرض إلى القائمة المختصرة.',
      data: { bid },
    });
  })
);

// ===========================================================================
// Bid router: /api/bids
// ===========================================================================

bidRouter.get(
  '/mine',
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 100 },
    status: { type: 'enum', values: values(BID_STATUS) },
  }),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { contractor: req.user._id };
    if (req.query.status) filter.status = req.query.status;

    const [items, total] = await Promise.all([
      Bid.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('tender', 'titleAr code status submissionDeadline')
        .lean(),
      Bid.countDocuments(filter),
    ]);

    return paginated(res, { items, total, page, limit });
  })
);

bidRouter.patch(
  '/:id',
  writeLimiter,
  validateParams(idParamRules),
  validateBodyPartial(bidBodyRules),
  asyncHandler(async (req, res) => {
    const bid = await Bid.findById(req.params.id);
    if (!bid) {
      throw ApiError.notFound('العرض غير موجود.', 'BID_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.BID_UPDATE, bid);

    const tender = await Tender.findById(bid.tender);
    const check = tenderDomain.canModifyBid({ bid, tender });
    if (!check.allowed) {
      throw ApiError.badRequest(check.message, check.code);
    }

    Object.assign(bid, req.body);
    bid.updatedByContractorAt = new Date();
    await bid.save();

    return ok(res, {
      code: 'BID_UPDATED',
      message: 'تم تحديث عرضك بنجاح.',
      data: { bid },
    });
  })
);

bidRouter.post(
  '/:id/withdraw',
  writeLimiter,
  validateParams(idParamRules),
  validateBody({ reasonAr: { type: 'string', max: 500, labelAr: 'سبب السحب' } }),
  asyncHandler(async (req, res) => {
    const bid = await Bid.findById(req.params.id);
    if (!bid) {
      throw ApiError.notFound('العرض غير موجود.', 'BID_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.BID_WITHDRAW, bid);

    const tender = await Tender.findById(bid.tender);
    const check = tenderDomain.canModifyBid({ bid, tender });
    if (!check.allowed) {
      throw ApiError.badRequest(check.message, check.code);
    }

    bid.status = BID_STATUS.WITHDRAWN;
    bid.withdrawnAt = new Date();
    bid.withdrawalReasonAr = req.body.reasonAr || '';
    await bid.save();

    if (tender) {
      await Tender.updateOne({ _id: tender._id }, { $inc: { bidsCount: -1 } });
      await Notification.notify({
        user: tender.owner,
        type: 'system',
        titleAr: 'تم سحب عرض',
        bodyAr: `تم سحب أحد العروض المقدمة على مناقصة "${tender.titleAr}".`,
        entityType: 'Tender',
        entityId: tender._id,
      });
    }

    await AuditLog.record({
      actor: req.user,
      action: 'bid.withdraw',
      entityType: 'Bid',
      entityId: bid._id,
      req,
    });

    return ok(res, {
      code: 'BID_WITHDRAWN',
      message: 'تم سحب عرضك. يمكنك تقديم عرض جديد ما لم ينتهِ الموعد النهائي.',
    });
  })
);

module.exports = { tenderRouter, bidRouter };
