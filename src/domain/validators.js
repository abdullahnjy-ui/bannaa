// src/domain/validators.js
// Pure, dependency-free validators. Every function here is unit-tested.
// Arabic error messages live next to the rule that produces them.

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

function isNonEmptyString(value, { min = 1, max = Infinity } = {}) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length >= min && trimmed.length <= max;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Strict numeric parse: rejects '', '12abc', null, [], {} — accepts '12.5'. */
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  // Reject anything that isn't a plain decimal number.
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function isPositiveNumber(value) {
  const n = toNumber(value);
  return n !== null && n > 0;
}

function isNonNegativeNumber(value) {
  const n = toNumber(value);
  return n !== null && n >= 0;
}

function isInRange(value, min, max) {
  const n = toNumber(value);
  return n !== null && n >= min && n <= max;
}

function clamp(value, min, max) {
  const n = toNumber(value);
  if (n === null) return min;
  return Math.min(Math.max(n, min), max);
}

function oneOf(value, allowed) {
  return Array.isArray(allowed) && allowed.includes(value);
}

/** Mongo ObjectId shape — avoids a CastError round-trip to the database. */
function isObjectId(value) {
  return typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value);
}

function isValidDate(value) {
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const d = new Date(value);
  return !Number.isNaN(d.getTime());
}

function toDate(value) {
  if (!isValidDate(value)) return null;
  return value instanceof Date ? value : new Date(value);
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;

function isEmail(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length > 254) return false;
  if (trimmed.includes('..')) return false;
  return EMAIL_RE.test(trimmed);
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

// ---------------------------------------------------------------------------
// Saudi mobile number
// Accepts: 0512345678 · 512345678 · +966512345678 · 00966512345678 · 966512345678
// Normalizes to: +966512345678
// ---------------------------------------------------------------------------

function normalizeSaudiMobile(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;

  // Strip spaces, dashes, parentheses, and convert Arabic-Indic digits.
  let digits = String(value)
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[^\d+]/g, '');

  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('00966')) digits = digits.slice(5);
  else if (digits.startsWith('966')) digits = digits.slice(3);
  else if (digits.startsWith('0')) digits = digits.slice(1);

  // What remains must be 9 digits beginning with 5.
  if (!/^5\d{8}$/.test(digits)) return null;
  return `+966${digits}`;
}

function isSaudiMobile(value) {
  return normalizeSaudiMobile(value) !== null;
}

// ---------------------------------------------------------------------------
// Saudi commercial registration (السجل التجاري) — exactly 10 digits
// ---------------------------------------------------------------------------

function isCRNumber(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  return /^\d{10}$/.test(String(value).trim());
}

// ---------------------------------------------------------------------------
// Saudi VAT number — 15 digits, starts and ends with 3
// ---------------------------------------------------------------------------

function isVatNumber(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const s = String(value).trim();
  return /^3\d{13}3$/.test(s);
}

// ---------------------------------------------------------------------------
// IBAN (Saudi: 24 characters) — full mod-97 checksum
// ---------------------------------------------------------------------------

function isIBAN(value, { country = null } = {}) {
  if (typeof value !== 'string') return false;

  const iban = value.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) return false;
  if (country && !iban.startsWith(country)) return false;
  if (country === 'SA' && iban.length !== 24) return false;

  // Move the first four characters to the end, then letters -> numbers.
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  const numeric = rearranged.replace(/[A-Z]/g, (ch) =>
    String(ch.charCodeAt(0) - 55)
  );

  // Piecewise mod 97 — the number is too large for Number arithmetic.
  let remainder = 0;
  for (const digit of numeric) {
    remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

function isSaudiIBAN(value) {
  return isIBAN(value, { country: 'SA' });
}

// ---------------------------------------------------------------------------
// Password strength
// ---------------------------------------------------------------------------

const COMMON_PASSWORDS = new Set([
  'password', '12345678', '123456789', '1234567890', 'qwerty123',
  'password1', 'password123', '11111111', 'abc12345', 'iloveyou',
  'admin123', 'welcome1', 'letmein1', '123123123',
]);

/**
 * @returns {{ok:boolean, score:number, issues:string[]}} score 0..4
 */
function checkPassword(value, { minLength = 8 } = {}) {
  const issues = [];

  if (typeof value !== 'string' || value.length === 0) {
    return { ok: false, score: 0, issues: ['كلمة المرور مطلوبة.'] };
  }
  if (value.length < minLength) {
    issues.push(`كلمة المرور يجب أن تكون ${minLength} أحرف على الأقل.`);
  }
  if (value.length > 128) {
    issues.push('كلمة المرور طويلة جداً (الحد الأقصى 128 حرفاً).');
  }
  if (!/[A-Za-z؀-ۿ]/.test(value)) {
    issues.push('كلمة المرور يجب أن تحتوي على حرف واحد على الأقل.');
  }
  if (!/\d/.test(value)) {
    issues.push('كلمة المرور يجب أن تحتوي على رقم واحد على الأقل.');
  }
  if (COMMON_PASSWORDS.has(value.toLowerCase())) {
    issues.push('كلمة المرور شائعة جداً وسهلة التخمين. الرجاء اختيار كلمة أقوى.');
  }
  if (/^(.)\1+$/.test(value)) {
    issues.push('كلمة المرور لا يمكن أن تكون حرفاً واحداً مُكرراً.');
  }

  // Score is informational (for a strength meter in the UI).
  let score = 0;
  if (value.length >= 8) score += 1;
  if (value.length >= 12) score += 1;
  if (/[a-z]/.test(value) && /[A-Z]/.test(value)) score += 1;
  if (/\d/.test(value) && /[^A-Za-z0-9]/.test(value)) score += 1;

  return { ok: issues.length === 0, score: Math.min(score, 4), issues };
}

// ---------------------------------------------------------------------------
// Text safety
// ---------------------------------------------------------------------------

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Trim, collapse whitespace, cap length. Returns '' for non-strings. */
function cleanText(value, { max = 5000 } = {}) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, max);
}

/**
 * Strip Mongo operators from user-supplied objects so a body like
 * { email: { $ne: null } } cannot reach a query. Recursive.
 */
function stripMongoOperators(input) {
  if (Array.isArray(input)) return input.map(stripMongoOperators);
  if (input && typeof input === 'object' && !(input instanceof Date)) {
    const clean = {};
    for (const [key, val] of Object.entries(input)) {
      if (key.startsWith('$') || key.includes('.')) continue;
      clean[key] = stripMongoOperators(val);
    }
    return clean;
  }
  return input;
}

/** Escape user input before putting it in a RegExp (search endpoints). */
function escapeRegex(value) {
  return String(value == null ? '' : value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = {
  isNonEmptyString,
  isFiniteNumber,
  toNumber,
  isPositiveNumber,
  isNonNegativeNumber,
  isInRange,
  clamp,
  oneOf,
  isObjectId,
  isValidDate,
  toDate,
  isEmail,
  normalizeEmail,
  isSaudiMobile,
  normalizeSaudiMobile,
  isCRNumber,
  isVatNumber,
  isIBAN,
  isSaudiIBAN,
  checkPassword,
  escapeHtml,
  cleanText,
  stripMongoOperators,
  escapeRegex,
};
