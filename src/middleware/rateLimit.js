// src/middleware/rateLimit.js
// Rate limiters with Arabic messages, in the standard response envelope.

const rateLimit = require('express-rate-limit');
const config = require('../config/env');

function buildHandler(messageAr) {
  return function limitHandler(req, res) {
    const retryAfterSeconds = Math.ceil(
      (req.rateLimit?.resetTime ? req.rateLimit.resetTime - Date.now() : 60_000) / 1000
    );
    return res.status(429).json({
      success: false,
      code: 'TOO_MANY_REQUESTS',
      message: messageAr,
      retryAfterSeconds: Math.max(retryAfterSeconds, 1),
    });
  };
}

const common = {
  standardHeaders: true,
  legacyHeaders: false,
  // Render runs behind a proxy; `app.set('trust proxy', 1)` makes req.ip the
  // real client address, which is what the default key generator uses.
  skip: () => !config.isProd && process.env.DISABLE_RATE_LIMIT === 'true',
};

/** Broad limiter applied to the whole API. */
const generalLimiter = rateLimit({
  ...common,
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.max,
  handler: buildHandler('عدد الطلبات كبير جداً. الرجاء المحاولة بعد قليل.'),
});

/**
 * Tight limiter for credential endpoints (login, register, reset).
 * Keyed by IP + email so one attacker cannot lock out a whole office NAT,
 * and so a single account cannot be brute-forced from many requests.
 */
const authLimiter = rateLimit({
  ...common,
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.authMax,
  keyGenerator: (req) => {
    const email = String(req.body?.email || '').toLowerCase().trim();
    return `${req.ip}:${email}`;
  },
  handler: buildHandler(
    'عدد محاولات تسجيل الدخول كبير جداً. الرجاء المحاولة بعد 15 دقيقة.'
  ),
});

/** Limiter for endpoints that send email, to avoid being used as a relay. */
const emailLimiter = rateLimit({
  ...common,
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => {
    const email = String(req.body?.email || '').toLowerCase().trim();
    return `${req.ip}:${email}`;
  },
  handler: buildHandler(
    'تم إرسال عدد كبير من الرسائل إلى هذا البريد. الرجاء المحاولة بعد ساعة.'
  ),
});

/** Limiter for write operations, keyed by authenticated user when available. */
const writeLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  max: 40,
  keyGenerator: (req) => (req.user ? `u:${req.user._id}` : `ip:${req.ip}`),
  handler: buildHandler('عدد العمليات كبير جداً. الرجاء الانتظار قليلاً.'),
});

module.exports = { generalLimiter, authLimiter, emailLimiter, writeLimiter };
