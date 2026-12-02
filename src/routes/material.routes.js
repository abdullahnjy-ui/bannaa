// src/routes/material.routes.js
// Material catalogue, suppliers, purchase orders, and cost estimation.
// Exports three routers.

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
  Material,
  Supplier,
  PurchaseOrder,
  Project,
  AuditLog,
  Notification,
} = require('../models');

const { ACTIONS, sameId } = require('../domain/permissions');
const {
  UNITS,
  MATERIAL_CATEGORIES,
  PO_STATUS,
  ROLES,
  values,
} = require('../domain/constants');
const pricing = require('../domain/pricing');
const { escapeRegex } = require('../domain/validators');
const config = require('../config/env');

const materialRouter = express.Router();
const supplierRouter = express.Router();
const poRouter = express.Router();

for (const r of [materialRouter, supplierRouter, poRouter]) {
  r.use(requireAuth, requireVerified);
}

// A user sees the global catalogue (owner: null) plus their own entries.
function catalogueFilter(user) {
  if (user.role === ROLES.ADMIN) return {};
  return { $or: [{ owner: null }, { owner: user._id }] };
}

// ===========================================================================
// MATERIALS  /api/materials
// ===========================================================================

const materialBodyRules = {
  nameAr: { type: 'string', required: true, min: 2, max: 200, labelAr: 'اسم المادة' },
  nameEn: { type: 'string', max: 200, labelAr: 'الاسم بالإنجليزية' },
  category: {
    type: 'enum',
    values: values(MATERIAL_CATEGORIES),
    required: true,
    labelAr: 'التصنيف',
  },
  unit: { type: 'enum', values: values(UNITS), required: true, labelAr: 'وحدة القياس' },
  specificationAr: { type: 'string', max: 1000, labelAr: 'المواصفات' },
  brandAr: { type: 'string', max: 100, labelAr: 'الماركة' },
  currentPriceSAR: { type: 'number', min: 0, max: 100_000_000, labelAr: 'السعر' },
  notesAr: { type: 'string', max: 1000, labelAr: 'ملاحظات' },
};

materialRouter.get(
  '/',
  requirePermission(ACTIONS.MATERIAL_READ),
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 100 },
    category: { type: 'enum', values: values(MATERIAL_CATEGORIES) },
    q: { type: 'string', max: 100 },
    sort: { type: 'string', max: 40 },
  }),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const sort = parseSort(req.query.sort, ['nameAr', 'currentPriceSAR', 'priceUpdatedAt']);

    const filter = { isActive: true };
    const andClauses = [catalogueFilter(req.user)].filter(
      (clause) => Object.keys(clause).length > 0
    );

    if (req.query.category) filter.category = req.query.category;
    if (req.query.q) {
      const pattern = new RegExp(escapeRegex(req.query.q), 'i');
      andClauses.push({
        $or: [{ nameAr: pattern }, { nameEn: pattern }, { brandAr: pattern }],
      });
    }
    if (andClauses.length > 0) filter.$and = andClauses;

    const [items, total] = await Promise.all([
      Material.find(filter).sort(sort).skip(skip).limit(limit).lean(),
      Material.countDocuments(filter),
    ]);

    return paginated(res, {
      items: items.map((m) => ({ ...m, priceFormatted: pricing.formatSAR(m.currentPriceSAR) })),
      total,
      page,
      limit,
    });
  })
);

materialRouter.post(
  '/',
  writeLimiter,
  requirePermission(ACTIONS.MATERIAL_READ),
  requireActiveSubscription,
  validateBody(materialBodyRules),
  asyncHandler(async (req, res) => {
    const material = await Material.create({
      ...req.body,
      owner: req.user._id, // private to this user unless an admin creates it
      priceUpdatedAt: req.body.currentPriceSAR ? new Date() : null,
      priceHistory: req.body.currentPriceSAR
        ? [{ priceSAR: req.body.currentPriceSAR, recordedBy: req.user._id, sourceAr: 'إدخال يدوي' }]
        : [],
    });

    return created(res, {
      code: 'MATERIAL_CREATED',
      message: `تمت إضافة "${material.nameAr}" إلى قائمة المواد.`,
      data: { material },
    });
  })
);

materialRouter.patch(
  '/:id',
  writeLimiter,
  validateParams(idParamRules),
  validateBodyPartial(materialBodyRules),
  asyncHandler(async (req, res) => {
    const material = await Material.findById(req.params.id);
    if (!material) {
      throw ApiError.notFound('المادة غير موجودة.', 'MATERIAL_NOT_FOUND');
    }

    // Global catalogue entries are admin-only.
    if (!material.owner && req.user.role !== ROLES.ADMIN) {
      throw ApiError.forbidden(
        'هذه المادة من كتالوج المنصة العام ولا يمكن تعديلها. يمكنك إضافة مادة خاصة بك.',
        'GLOBAL_MATERIAL'
      );
    }
    if (material.owner) {
      assertCanOnResource(req.user, ACTIONS.MATERIAL_MANAGE, material);
    }

    const { currentPriceSAR, ...rest } = req.body;
    Object.assign(material, rest);

    if (currentPriceSAR !== undefined && currentPriceSAR !== material.currentPriceSAR) {
      material.updatePrice({
        priceSAR: currentPriceSAR,
        recordedBy: req.user._id,
        sourceAr: 'تحديث يدوي',
      });
    }

    await material.save();

    return ok(res, {
      code: 'MATERIAL_UPDATED',
      message: 'تم تحديث بيانات المادة.',
      data: { material, priceTrendPercent: material.priceTrendPercent },
    });
  })
);

materialRouter.get(
  '/:id/price-history',
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const material = await Material.findById(req.params.id).select(
      'nameAr unit currentPriceSAR priceHistory'
    );
    if (!material) {
      throw ApiError.notFound('المادة غير موجودة.', 'MATERIAL_NOT_FOUND');
    }

    return ok(res, {
      data: {
        nameAr: material.nameAr,
        unit: material.unit,
        currentPriceSAR: material.currentPriceSAR,
        history: material.priceHistory,
        trendPercent: material.priceTrendPercent,
      },
    });
  })
);

materialRouter.get('/meta/options', (_req, res) =>
  ok(res, {
    data: {
      categories: values(MATERIAL_CATEGORIES),
      units: values(UNITS),
    },
  })
);

// ===========================================================================
// COST ESTIMATION  /api/materials/estimate  (stateless calculators)
// ===========================================================================

materialRouter.post(
  '/estimate/area',
  validateBody({
    areaM2: { type: 'number', required: true, min: 1, max: 1_000_000, labelAr: 'المساحة' },
    floors: { type: 'integer', min: 1, max: 200, default: 1, labelAr: 'عدد الأدوار' },
    costPerM2: { type: 'number', required: true, min: 1, max: 100_000, labelAr: 'تكلفة المتر' },
    contingencyPercent: { type: 'number', min: 0, max: 100, default: 10, labelAr: 'نسبة الطوارئ' },
  }),
  (req, res) => {
    const estimate = pricing.estimateByArea(req.body);
    return ok(res, {
      data: {
        ...estimate,
        totalFormatted: pricing.formatSAR(estimate.total),
        withVat: pricing.applyVat(estimate.total, config.business.vatRate),
      },
      message:
        'هذا تقدير أولي للميزانية فقط، وليس بديلاً عن جدول كميات مُسعَّر من مقاول.',
    });
  }
);

materialRouter.post(
  '/estimate/boq',
  validateBody({
    items: {
      type: 'array',
      required: true,
      min: 1,
      max: 500,
      labelAr: 'البنود',
      of: {
        type: 'object',
        shape: {
          description: { type: 'string', max: 300 },
          unit: { type: 'string', max: 20 },
          quantity: { type: 'number', required: true, min: 0 },
          unitPrice: { type: 'number', required: true, min: 0 },
          discountPercent: { type: 'number', min: 0, max: 100 },
        },
      },
    },
    discountPercent: { type: 'number', min: 0, max: 100, default: 0, labelAr: 'خصم إجمالي' },
    vatRate: { type: 'number', min: 0, max: 1, labelAr: 'نسبة الضريبة' },
  }),
  (req, res) => {
    const boq = pricing.computeBOQ(req.body.items, {
      vatRate: req.body.vatRate ?? config.business.vatRate,
      discountPercent: req.body.discountPercent,
    });

    return ok(res, {
      data: {
        ...boq,
        subtotalFormatted: pricing.formatSAR(boq.subtotal),
        vatFormatted: pricing.formatSAR(boq.vatAmount),
        totalFormatted: pricing.formatSAR(boq.total),
      },
    });
  }
);

materialRouter.post(
  '/estimate/payment-certificate',
  validateBody({
    contractValue: { type: 'number', required: true, min: 1, labelAr: 'قيمة العقد' },
    progressPercent: { type: 'number', required: true, min: 0, max: 100, labelAr: 'نسبة الإنجاز' },
    previousPayments: { type: 'number', min: 0, default: 0, labelAr: 'المستخلصات السابقة' },
    retentionPercent: { type: 'number', min: 0, max: 100, default: 5, labelAr: 'نسبة المحتجزات' },
    advancePayment: { type: 'number', min: 0, default: 0, labelAr: 'الدفعة المقدمة' },
    advanceRecoveryPercent: { type: 'number', min: 0, max: 100, default: 0, labelAr: 'نسبة الاسترداد' },
  }),
  (req, res) => {
    const cert = pricing.paymentCertificate({
      ...req.body,
      vatRate: config.business.vatRate,
    });

    return ok(res, {
      data: {
        ...cert,
        amountDueFormatted: pricing.formatSAR(cert.amountDue),
      },
      message: cert.isOverpaid
        ? 'تنبيه: إجمالي المستخلصات السابقة يتجاوز قيمة الأعمال المنفذة. الرجاء المراجعة.'
        : '',
    });
  }
);

// ===========================================================================
// SUPPLIERS  /api/suppliers
// ===========================================================================

const supplierBodyRules = {
  nameAr: { type: 'string', required: true, min: 2, max: 200, labelAr: 'اسم المورّد' },
  crNumber: { type: 'string', max: 20, nullable: true, labelAr: 'السجل التجاري' },
  vatNumber: { type: 'string', max: 20, nullable: true, labelAr: 'الرقم الضريبي' },
  contact: {
    type: 'object',
    shape: {
      personAr: { type: 'string', max: 100 },
      phone: { type: 'phone', nullable: true },
      email: { type: 'email', nullable: true },
      whatsapp: { type: 'string', max: 25 },
    },
  },
  city: { type: 'string', max: 60, labelAr: 'المدينة' },
  address: { type: 'string', max: 300, labelAr: 'العنوان' },
  categories: {
    type: 'array',
    of: { type: 'enum', values: values(MATERIAL_CATEGORIES) },
    max: 12,
    labelAr: 'التصنيفات',
  },
  paymentTermsAr: { type: 'string', max: 500, labelAr: 'شروط الدفع' },
  deliveryDays: { type: 'integer', min: 0, max: 365, labelAr: 'مدة التوريد' },
  minimumOrderSAR: { type: 'number', min: 0, labelAr: 'الحد الأدنى للطلب' },
  notesAr: { type: 'string', max: 2000, labelAr: 'ملاحظات' },
};

supplierRouter.get(
  '/',
  requirePermission(ACTIONS.SUPPLIER_READ),
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 100 },
    city: { type: 'string', max: 60 },
    category: { type: 'enum', values: values(MATERIAL_CATEGORIES) },
    q: { type: 'string', max: 100 },
  }),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { isActive: true };
    const andClauses = [catalogueFilter(req.user)].filter(
      (clause) => Object.keys(clause).length > 0
    );

    if (req.query.city) filter.city = req.query.city;
    if (req.query.category) filter.categories = req.query.category;
    if (req.query.q) {
      andClauses.push({ nameAr: new RegExp(escapeRegex(req.query.q), 'i') });
    }
    if (andClauses.length > 0) filter.$and = andClauses;

    const [items, total] = await Promise.all([
      Supplier.find(filter).sort({ 'rating.average': -1, nameAr: 1 }).skip(skip).limit(limit).lean(),
      Supplier.countDocuments(filter),
    ]);

    return paginated(res, { items, total, page, limit });
  })
);

supplierRouter.post(
  '/',
  writeLimiter,
  requirePermission(ACTIONS.SUPPLIER_READ),
  requireActiveSubscription,
  validateBody(supplierBodyRules),
  asyncHandler(async (req, res) => {
    const supplier = await Supplier.create({ ...req.body, owner: req.user._id });
    return created(res, {
      code: 'SUPPLIER_CREATED',
      message: `تمت إضافة المورّد "${supplier.nameAr}".`,
      data: { supplier },
    });
  })
);

supplierRouter.patch(
  '/:id',
  writeLimiter,
  validateParams(idParamRules),
  validateBodyPartial(supplierBodyRules),
  asyncHandler(async (req, res) => {
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) {
      throw ApiError.notFound('المورّد غير موجود.', 'SUPPLIER_NOT_FOUND');
    }
    if (!supplier.owner && req.user.role !== ROLES.ADMIN) {
      throw ApiError.forbidden(
        'هذا المورّد من دليل المنصة العام ولا يمكن تعديله.',
        'GLOBAL_SUPPLIER'
      );
    }
    if (supplier.owner) {
      assertCanOnResource(req.user, ACTIONS.SUPPLIER_MANAGE, supplier);
    }

    Object.assign(supplier, req.body);
    await supplier.save();

    return ok(res, {
      code: 'SUPPLIER_UPDATED',
      message: 'تم تحديث بيانات المورّد.',
      data: { supplier },
    });
  })
);

supplierRouter.post(
  '/:id/rate',
  writeLimiter,
  validateParams(idParamRules),
  validateBody({
    stars: { type: 'integer', required: true, min: 1, max: 5, labelAr: 'التقييم' },
  }),
  asyncHandler(async (req, res) => {
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) {
      throw ApiError.notFound('المورّد غير موجود.', 'SUPPLIER_NOT_FOUND');
    }

    supplier.addRating(req.body.stars);
    await supplier.save();

    return ok(res, {
      code: 'SUPPLIER_RATED',
      message: 'تم تسجيل تقييمك. شكراً لمساهمتك.',
      data: { rating: supplier.rating },
    });
  })
);

// ===========================================================================
// PURCHASE ORDERS  /api/purchase-orders
// ===========================================================================

const poBodyRules = {
  project: { type: 'objectId', required: true, labelAr: 'المشروع' },
  phase: { type: 'objectId', nullable: true, labelAr: 'المرحلة' },
  supplier: { type: 'objectId', required: true, labelAr: 'المورّد' },
  items: {
    type: 'array',
    required: true,
    min: 1,
    max: 200,
    labelAr: 'البنود',
    of: {
      type: 'object',
      shape: {
        material: { type: 'objectId', nullable: true },
        descriptionAr: { type: 'string', required: true, max: 300 },
        unit: { type: 'enum', values: values(UNITS), default: UNITS.PCS },
        quantity: { type: 'number', required: true, min: 0.001 },
        unitPrice: { type: 'number', required: true, min: 0 },
        discountPercent: { type: 'number', min: 0, max: 100 },
      },
    },
  },
  discountPercent: { type: 'number', min: 0, max: 100, default: 0, labelAr: 'خصم إجمالي' },
  vatRate: { type: 'number', min: 0, max: 1, labelAr: 'نسبة الضريبة' },
  expectedDeliveryDate: { type: 'date', nullable: true, labelAr: 'تاريخ التوريد المتوقع' },
  deliveryAddressAr: { type: 'string', max: 500, labelAr: 'عنوان التوريد' },
  paymentTermsAr: { type: 'string', max: 500, labelAr: 'شروط الدفع' },
  notesAr: { type: 'string', max: 2000, labelAr: 'ملاحظات' },
};

poRouter.get(
  '/',
  requirePermission(ACTIONS.PO_READ),
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 100 },
    project: { type: 'objectId' },
    supplier: { type: 'objectId' },
    status: { type: 'enum', values: values(PO_STATUS) },
  }),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);

    const filter = {};
    if (req.query.project) filter.project = req.query.project;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.supplier) filter.supplier = req.query.supplier;

    if (req.user.role === ROLES.SUPPLIER) {
      // A supplier sees only orders addressed to their own supplier record.
      const own = await Supplier.find({ user: req.user._id }).select('_id');
      filter.supplier = { $in: own.map((s) => s._id) };
    } else if (req.user.role !== ROLES.ADMIN) {
      filter.createdBy = req.user._id;
    }

    const [items, total] = await Promise.all([
      PurchaseOrder.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('supplier', 'nameAr city contact')
        .populate('project', 'nameAr code')
        .lean(),
      PurchaseOrder.countDocuments(filter),
    ]);

    return paginated(res, { items, total, page, limit });
  })
);

poRouter.post(
  '/',
  writeLimiter,
  requirePermission(ACTIONS.PO_CREATE),
  requireActiveSubscription,
  enforcePlanLimit('purchaseOrders'),
  validateBody(poBodyRules),
  asyncHandler(async (req, res) => {
    const project = await Project.findById(req.body.project);
    if (!project) {
      throw ApiError.notFound('المشروع غير موجود.', 'PROJECT_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.PO_CREATE, project);

    const supplier = await Supplier.findById(req.body.supplier);
    if (!supplier || !supplier.isActive) {
      throw ApiError.notFound('المورّد غير موجود أو غير نشط.', 'SUPPLIER_NOT_FOUND');
    }

    // Totals are computed in the model's pre-save hook, never taken from the
    // client, so a tampered `total` in the body is ignored.
    const po = await PurchaseOrder.create({
      ...req.body,
      vatRate: req.body.vatRate ?? config.business.vatRate,
      createdBy: req.user._id,
      status: PO_STATUS.DRAFT,
    });

    if (supplier.minimumOrderSAR && po.total < supplier.minimumOrderSAR) {
      // A warning, not a rejection — the buyer may still want the order.
      return created(res, {
        code: 'PO_CREATED_BELOW_MINIMUM',
        message: `تم إنشاء أمر الشراء ${po.code}.`,
        data: { purchaseOrder: po },
        meta: {
          warning:
            `قيمة الأمر (${pricing.formatSAR(po.total)}) أقل من الحد الأدنى لهذا المورّد ` +
            `(${pricing.formatSAR(supplier.minimumOrderSAR)}).`,
        },
      });
    }

    return created(res, {
      code: 'PO_CREATED',
      message: `تم إنشاء أمر الشراء ${po.code} بقيمة ${pricing.formatSAR(po.total)}.`,
      data: { purchaseOrder: po },
    });
  })
);

poRouter.get(
  '/:id',
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const po = await PurchaseOrder.findById(req.params.id)
      .populate('supplier')
      .populate('project', 'nameAr code owner contractor engineer team')
      .populate('createdBy', 'name companyName email');

    if (!po) {
      throw ApiError.notFound('أمر الشراء غير موجود.', 'PO_NOT_FOUND');
    }

    const isSupplierSide =
      req.user.role === ROLES.SUPPLIER && sameId(po.supplier?.user, req.user._id);

    if (!isSupplierSide && req.user.role !== ROLES.ADMIN) {
      assertCanOnResource(req.user, ACTIONS.PO_READ, po, { project: po.project });
    }

    return ok(res, {
      data: {
        purchaseOrder: po,
        isSupplierSide,
        totalFormatted: pricing.formatSAR(po.total),
        receivedPercent: po.receivedPercent,
      },
    });
  })
);

poRouter.patch(
  '/:id',
  writeLimiter,
  validateParams(idParamRules),
  validateBodyPartial({
    ...poBodyRules,
    project: { type: 'objectId' },
    supplier: { type: 'objectId' },
    status: { type: 'enum', values: values(PO_STATUS), labelAr: 'الحالة' },
  }),
  asyncHandler(async (req, res) => {
    const po = await PurchaseOrder.findById(req.params.id).populate(
      'project',
      'owner contractor engineer team'
    );
    if (!po) {
      throw ApiError.notFound('أمر الشراء غير موجود.', 'PO_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.PO_UPDATE, po, { project: po.project });

    if ([PO_STATUS.RECEIVED, PO_STATUS.CANCELLED].includes(po.status)) {
      throw ApiError.badRequest(
        'لا يمكن تعديل أمر شراء مستلم بالكامل أو ملغي.',
        'PO_LOCKED'
      );
    }

    // Line items are frozen once the supplier has confirmed.
    if ('items' in req.body && po.status !== PO_STATUS.DRAFT) {
      throw ApiError.conflict(
        'لا يمكن تعديل البنود بعد إرسال الأمر للمورّد. الرجاء إلغاء الأمر وإنشاء أمر جديد.',
        'PO_ITEMS_LOCKED'
      );
    }

    Object.assign(po, req.body);
    await po.save();

    return ok(res, {
      code: 'PO_UPDATED',
      message: 'تم تحديث أمر الشراء.',
      data: { purchaseOrder: po, totalFormatted: pricing.formatSAR(po.total) },
    });
  })
);

poRouter.post(
  '/:id/send',
  writeLimiter,
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const po = await PurchaseOrder.findById(req.params.id)
      .populate('project', 'owner contractor engineer team nameAr')
      .populate('supplier', 'nameAr user');

    if (!po) {
      throw ApiError.notFound('أمر الشراء غير موجود.', 'PO_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.PO_UPDATE, po, { project: po.project });

    if (po.status !== PO_STATUS.DRAFT) {
      throw ApiError.badRequest('تم إرسال هذا الأمر مسبقاً.', 'ALREADY_SENT');
    }

    po.status = PO_STATUS.SENT;
    po.sentAt = new Date();
    await po.save();

    if (po.supplier?.user) {
      await Notification.notify({
        user: po.supplier.user,
        type: 'po_status_changed',
        titleAr: 'أمر شراء جديد',
        bodyAr: `وصلك أمر شراء ${po.code} بقيمة ${pricing.formatSAR(po.total)}.`,
        link: `/purchase-order.html?id=${po._id}`,
        entityType: 'PurchaseOrder',
        entityId: po._id,
      });
    }

    return ok(res, {
      code: 'PO_SENT',
      message: `تم إرسال أمر الشراء ${po.code} إلى ${po.supplier?.nameAr || 'المورّد'}.`,
      data: { purchaseOrder: po },
    });
  })
);

poRouter.post(
  '/:id/confirm',
  writeLimiter,
  requirePermission(ACTIONS.PO_CONFIRM),
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const po = await PurchaseOrder.findById(req.params.id).populate('supplier', 'user nameAr');
    if (!po) {
      throw ApiError.notFound('أمر الشراء غير موجود.', 'PO_NOT_FOUND');
    }

    // Only the supplier the order was addressed to may confirm it.
    if (req.user.role !== ROLES.ADMIN && !sameId(po.supplier?.user, req.user._id)) {
      throw ApiError.forbidden(
        'يمكن للمورّد المُرسَل إليه الأمر فقط تأكيده.',
        'NOT_ORDER_SUPPLIER'
      );
    }
    if (po.status !== PO_STATUS.SENT) {
      throw ApiError.badRequest(
        'يمكن تأكيد الأوامر المُرسَلة فقط.',
        'PO_NOT_SENT',
        { status: po.status }
      );
    }

    po.status = PO_STATUS.CONFIRMED;
    po.confirmedAt = new Date();
    po.confirmedBy = req.user._id;
    await po.save();

    await Notification.notify({
      user: po.createdBy,
      type: 'po_status_changed',
      titleAr: 'تم تأكيد أمر الشراء',
      bodyAr: `أكد المورّد أمر الشراء ${po.code}.`,
      entityType: 'PurchaseOrder',
      entityId: po._id,
    });

    return ok(res, {
      code: 'PO_CONFIRMED',
      message: 'تم تأكيد أمر الشراء.',
      data: { purchaseOrder: po },
    });
  })
);

poRouter.post(
  '/:id/receive',
  writeLimiter,
  validateParams(idParamRules),
  validateBody({
    received: {
      type: 'array',
      required: true,
      min: 1,
      max: 200,
      labelAr: 'الكميات المستلمة',
      of: {
        type: 'object',
        shape: {
          itemId: { type: 'objectId', required: true },
          quantityReceived: { type: 'number', required: true, min: 0 },
        },
      },
    },
  }),
  asyncHandler(async (req, res) => {
    const po = await PurchaseOrder.findById(req.params.id).populate(
      'project',
      'owner contractor engineer team'
    );
    if (!po) {
      throw ApiError.notFound('أمر الشراء غير موجود.', 'PO_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.PO_UPDATE, po, { project: po.project });

    if ([PO_STATUS.DRAFT, PO_STATUS.CANCELLED].includes(po.status)) {
      throw ApiError.badRequest(
        'لا يمكن تسجيل استلام على أمر مسودة أو ملغي.',
        'PO_NOT_RECEIVABLE'
      );
    }

    for (const entry of req.body.received) {
      const item = po.items.id(entry.itemId);
      if (!item) {
        throw ApiError.badRequest(
          'أحد البنود المُرسَلة غير موجود في هذا الأمر.',
          'ITEM_NOT_FOUND',
          { itemId: entry.itemId }
        );
      }
      if (entry.quantityReceived > item.quantity) {
        throw ApiError.badRequest(
          `الكمية المستلمة لبند "${item.descriptionAr}" أكبر من الكمية المطلوبة (${item.quantity}).`,
          'OVER_RECEIPT'
        );
      }
      item.quantityReceived = entry.quantityReceived;
    }

    // The pre-save hook moves the status to partially_received / received.
    po.markModified('items');
    await po.save();

    return ok(res, {
      code: 'PO_RECEIPT_RECORDED',
      message: 'تم تسجيل الكميات المستلمة.',
      data: {
        purchaseOrder: po,
        status: po.status,
        receivedPercent: po.receivedPercent,
      },
    });
  })
);

poRouter.post(
  '/:id/cancel',
  writeLimiter,
  validateParams(idParamRules),
  validateBody({ reasonAr: { type: 'string', max: 500, labelAr: 'سبب الإلغاء' } }),
  asyncHandler(async (req, res) => {
    const po = await PurchaseOrder.findById(req.params.id).populate(
      'project',
      'owner contractor engineer team'
    );
    if (!po) {
      throw ApiError.notFound('أمر الشراء غير موجود.', 'PO_NOT_FOUND');
    }
    assertCanOnResource(req.user, ACTIONS.PO_UPDATE, po, { project: po.project });

    if (po.status === PO_STATUS.RECEIVED) {
      throw ApiError.badRequest(
        'لا يمكن إلغاء أمر تم استلامه بالكامل.',
        'PO_ALREADY_RECEIVED'
      );
    }

    po.status = PO_STATUS.CANCELLED;
    po.cancelledAt = new Date();
    po.cancellationReasonAr = req.body.reasonAr || '';
    await po.save();

    await AuditLog.record({
      actor: req.user,
      action: 'purchase_order.cancel',
      entityType: 'PurchaseOrder',
      entityId: po._id,
      req,
    });

    return ok(res, { code: 'PO_CANCELLED', message: 'تم إلغاء أمر الشراء.' });
  })
);

module.exports = { materialRouter, supplierRouter, poRouter };
