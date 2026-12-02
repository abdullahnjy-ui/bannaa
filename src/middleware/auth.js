// src/middleware/auth.js
const jwt = require('jsonwebtoken');

const config = require('../config/env');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('./asyncHandler');
const { User } = require('../models');
const perms = require('../domain/permissions');

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

function signToken(user) {
  if (!config.jwt.secret) {
    throw new Error('[auth] JWT_SECRET is not configured.');
  }
  return jwt.sign(
    { sub: String(user._id), email: user.email, role: user.role },
    config.jwt.secret,
    { expiresIn: config.jwt.expiresIn }
  );
}

/** Bearer header first, then an httpOnly cookie (for the dashboard pages). */
function extractToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  if (req.cookies?.token) return req.cookies.token;
  return null;
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/**
 * Verifies the JWT and loads the user fresh from the database on every
 * request. The extra read is deliberate: it lets a suspension or a password
 * change take effect immediately instead of waiting for the token to expire.
 */
const requireAuth = asyncHandler(async (req, _res, next) => {
  // optionalAuth (or an outer router) may already have loaded and validated
  // the user. It runs the same suspension and password-change checks, so
  // re-reading the user here would only duplicate a database query.
  if (req.user) return next();

  const token = extractToken(req);
  if (!token) {
    throw ApiError.unauthorized('الرجاء تسجيل الدخول للمتابعة.', 'NO_TOKEN');
  }

  // Throws TokenExpiredError / JsonWebTokenError, translated by errorHandler.
  const payload = jwt.verify(token, config.jwt.secret);

  const user = await User.findById(payload.sub);
  if (!user) {
    throw ApiError.unauthorized(
      'الحساب غير موجود. الرجاء تسجيل الدخول مرة أخرى.',
      'USER_NOT_FOUND'
    );
  }

  if (user.isSuspended) {
    throw ApiError.forbidden(
      'تم إيقاف هذا الحساب. الرجاء التواصل مع الدعم الفني.',
      'ACCOUNT_SUSPENDED',
      { reason: user.suspendedReason || null }
    );
  }

  if (user.passwordChangedAfter(payload.iat)) {
    throw ApiError.unauthorized(
      'تم تغيير كلمة المرور. الرجاء تسجيل الدخول مرة أخرى.',
      'PASSWORD_CHANGED'
    );
  }

  req.user = user;
  req.tokenPayload = payload;
  return next();
});

/** Attaches req.user when a valid token is present, but never rejects. */
const optionalAuth = asyncHandler(async (req, _res, next) => {
  const token = extractToken(req);
  if (!token) return next();

  try {
    const payload = jwt.verify(token, config.jwt.secret);
    const user = await User.findById(payload.sub);
    if (user && !user.isSuspended && !user.passwordChangedAfter(payload.iat)) {
      req.user = user;
      req.tokenPayload = payload;
    }
  } catch {
    // An invalid token is simply treated as anonymous here.
  }
  return next();
});

/** Blocks unverified accounts. Must run after requireAuth. */
function requireVerified(req, _res, next) {
  if (!req.user) {
    return next(ApiError.unauthorized('الرجاء تسجيل الدخول للمتابعة.', 'NO_TOKEN'));
  }
  if (!req.user.isVerified) {
    return next(
      ApiError.forbidden(
        'لم يتم تأكيد بريدك الإلكتروني بعد. الرجاء تأكيد البريد أولاً للوصول إلى هذه الخدمة.',
        'EMAIL_NOT_VERIFIED',
        { needsVerification: true, email: req.user.email }
      )
    );
  }
  return next();
}

/** Restricts a route to specific roles. */
function requireRole(...allowedRoles) {
  const roles = allowedRoles.flat();
  return function roleGuard(req, _res, next) {
    if (!req.user) {
      return next(ApiError.unauthorized('الرجاء تسجيل الدخول للمتابعة.', 'NO_TOKEN'));
    }
    if (!roles.includes(req.user.role)) {
      return next(
        ApiError.forbidden('هذا الإجراء غير متاح لنوع حسابك.', 'ROLE_NOT_ALLOWED', {
          requiredRoles: roles,
          yourRole: req.user.role,
        })
      );
    }
    return next();
  };
}

/** Admin-only shorthand. */
const requireAdmin = requireRole('admin');

/**
 * Role-level permission check (no resource loaded yet). Routes that act on a
 * specific document should additionally call assertCanOnResource below, once
 * the document is in hand.
 */
function requirePermission(action) {
  return function permissionGuard(req, _res, next) {
    if (!req.user) {
      return next(ApiError.unauthorized('الرجاء تسجيل الدخول للمتابعة.', 'NO_TOKEN'));
    }
    if (!perms.can(req.user, action)) {
      return next(
        ApiError.forbidden(perms.denialMessage(req.user, action), 'PERMISSION_DENIED', {
          action,
        })
      );
    }
    return next();
  };
}

/**
 * Ownership check once the document is loaded. Throws instead of returning,
 * so route handlers read as straight-line code.
 */
function assertCanOnResource(user, action, resource, options = {}) {
  if (!perms.can(user, action, resource, options)) {
    throw ApiError.forbidden(perms.denialMessage(user, action), 'PERMISSION_DENIED', {
      action,
    });
  }
}

module.exports = {
  signToken,
  extractToken,
  requireAuth,
  optionalAuth,
  requireVerified,
  requireRole,
  requireAdmin,
  requirePermission,
  assertCanOnResource,
};
