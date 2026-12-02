// src/config/env.js
// Single source of truth for configuration.
// Validates everything at boot so the app fails loudly instead of
// misbehaving silently in production.

require('dotenv').config();

const isProd = process.env.NODE_ENV === 'production';

function required(key, fallback) {
  const value = process.env[key];
  if (value === undefined || value === '') {
    if (fallback !== undefined) return fallback;
    if (isProd) {
      throw new Error(
        `[config] Missing required environment variable: ${key}. ` +
          'Add it in Render → your service → Environment.'
      );
    }
    console.warn(`⚠️  [config] ${key} is not set (dev mode — continuing).`);
    return undefined;
  }
  return value;
}

function num(key, fallback) {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (Number.isNaN(parsed)) {
    throw new Error(`[config] ${key} must be a number, got "${raw}"`);
  }
  return parsed;
}

function bool(key, fallback = false) {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

function list(key, fallback = []) {
  const raw = process.env[key];
  if (!raw) return fallback;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------

const baseUrlRaw = required('BASE_URL', 'http://localhost:3000');
const baseUrl = String(baseUrlRaw).replace(/\/+$/, '');

if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
  throw new Error(
    `[config] BASE_URL must start with http:// or https:// — got "${baseUrl}"`
  );
}

const jwtSecret = required('JWT_SECRET');
if (isProd && jwtSecret && jwtSecret.length < 32) {
  throw new Error(
    '[config] JWT_SECRET is too short for production. Use at least 32 characters:\n' +
      '  node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"'
  );
}

const config = {
  env: process.env.NODE_ENV || 'development',
  isProd,
  port: num('PORT', 3000),
  baseUrl,

  db: {
    uri: required('MONGODB_URI'),
    serverSelectionTimeoutMS: num('DB_TIMEOUT_MS', 15000),
  },

  jwt: {
    secret: jwtSecret,
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },

  mail: {
    apiKey: required('RESEND_API_KEY'),
    from: process.env.MAIL_FROM || 'Smart Construction <onboarding@resend.dev>',
    supportEmail: process.env.SUPPORT_EMAIL || null,
    // When false, emails are logged to the console instead of sent.
    enabled: bool('MAIL_ENABLED', true),
  },

  app: {
    nameAr: process.env.APP_NAME || 'منصة البناء الذكي',
    loginUrl: process.env.LOGIN_URL || '/login.html',
    dashboardUrl: process.env.DASHBOARD_URL || '/dashboard.html',
  },

  verification: {
    ttlHours: num('VERIFICATION_TOKEN_TTL_HOURS', 24),
    resendCooldownMs: num('VERIFICATION_RESEND_COOLDOWN_MS', 60_000),
  },

  passwordReset: {
    ttlMinutes: num('PASSWORD_RESET_TTL_MINUTES', 60),
  },

  cors: {
    origins: list('CORS_ORIGIN'),
  },

  rateLimit: {
    windowMs: num('RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000),
    max: num('RATE_LIMIT_MAX', 300),
    authMax: num('RATE_LIMIT_AUTH_MAX', 20),
  },

  business: {
    vatRate: num('VAT_RATE', 0.15), // Saudi VAT 15%
    currency: process.env.CURRENCY || 'SAR',
    // Grace period after a subscription expires before access is cut.
    subscriptionGraceDays: num('SUBSCRIPTION_GRACE_DAYS', 3),
  },

  uploads: {
    maxFileSizeMB: num('MAX_FILE_SIZE_MB', 10),
  },
};

module.exports = config;
