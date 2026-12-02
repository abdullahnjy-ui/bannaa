// src/middleware/errorHandler.js
// Translates every kind of failure into the standard JSON envelope with an
// Arabic message. Must be registered AFTER all routes.

const ApiError = require('../utils/ApiError');
const config = require('../config/env');

// Arabic labels for duplicate-key conflicts, keyed by field name.
const FIELD_LABELS_AR = {
  email: 'البريد الإلكتروني',
  phone: 'رقم الجوال',
  code: 'الرمز',
  crNumber: 'رقم السجل التجاري',
  nameAr: 'الاسم',
  slug: 'المُعرّف',
};

function translateMongoError(err) {
  // Duplicate key
  if (err.code === 11000) {
    const field = Object.keys(err.keyPattern || err.keyValue || {})[0];
    const label = FIELD_LABELS_AR[field] || field || 'هذا الحقل';
    return ApiError.conflict(`${label} مُستخدم بالفعل. الرجاء استخدام قيمة أخرى.`, 'DUPLICATE_KEY', {
      field,
    });
  }

  // Schema validation
  if (err.name === 'ValidationError') {
    const fields = {};
    for (const [key, detail] of Object.entries(err.errors || {})) {
      fields[key] = detail.message;
    }
    const first = Object.values(fields)[0] || 'البيانات المُدخلة غير صحيحة.';
    return ApiError.badRequest(first, 'VALIDATION_ERROR', { fields });
  }

  // Malformed ObjectId — e.g. GET /api/projects/not-an-id
  if (err.name === 'CastError') {
    return ApiError.badRequest(
      'المُعرّف المُرسل غير صحيح.',
      'INVALID_ID',
      { field: err.path }
    );
  }

  return null;
}

function translateJwtError(err) {
  if (err.name === 'TokenExpiredError') {
    return ApiError.unauthorized(
      'انتهت صلاحية الجلسة. الرجاء تسجيل الدخول مرة أخرى.',
      'TOKEN_EXPIRED'
    );
  }
  if (err.name === 'JsonWebTokenError') {
    return ApiError.unauthorized(
      'جلسة غير صالحة. الرجاء تسجيل الدخول مرة أخرى.',
      'INVALID_TOKEN'
    );
  }
  return null;
}

// ---------------------------------------------------------------------------

function notFoundHandler(req, res, next) {
  // HTML requests outside /api get the Arabic 404 page.
  if (!req.path.startsWith('/api') && req.accepts('html')) {
    const { pages } = require('../utils/pages');
    return res.status(404).type('html').send(pages.notFound());
  }
  return next(
    ApiError.notFound(`المسار غير موجود: ${req.method} ${req.path}`, 'ROUTE_NOT_FOUND')
  );
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  let error = err;

  // JSON body parse failure from express.json()
  if (err instanceof SyntaxError && 'body' in err) {
    error = ApiError.badRequest('صيغة البيانات المُرسلة (JSON) غير صحيحة.', 'INVALID_JSON');
  }

  if (!(error instanceof ApiError)) {
    error = translateMongoError(err) || translateJwtError(err) || null;
  }

  if (!error) {
    // Genuinely unexpected — this is a bug worth loud logging.
    console.error('[errorHandler] UNHANDLED:', {
      method: req.method,
      path: req.originalUrl,
      message: err?.message,
      stack: err?.stack,
    });
    error = ApiError.internal();
  } else if (!error.isOperational) {
    console.error('[errorHandler]', error.code, error.message, err?.stack);
  } else if (!config.isProd) {
    console.warn(`[${error.status}] ${error.code}: ${error.message}`);
  }

  const body = {
    success: false,
    code: error.code,
    message: error.message,
    ...error.meta,
  };

  // Stack traces only outside production.
  if (!config.isProd && error.status >= 500) {
    body.stack = err?.stack;
  }

  return res.status(error.status).json(body);
}

module.exports = { errorHandler, notFoundHandler };
