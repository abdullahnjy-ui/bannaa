// src/domain/schema.js
// A tiny, dependency-free validation engine with Arabic messages.
//
// Two jobs:
//   1. Reject malformed input with a per-field Arabic message.
//   2. Whitelist fields, so a client cannot mass-assign `role: "admin"`
//      or `isVerified: true` by adding them to a request body.
//
// Pure functions — unit-tested in __tests__/schema.test.js.

const v = require('./validators');

const TYPE_LABELS_AR = {
  string: 'نص',
  number: 'رقم',
  integer: 'رقم صحيح',
  boolean: 'قيمة صح/خطأ',
  date: 'تاريخ',
  objectId: 'مُعرّف',
  email: 'بريد إلكتروني',
  phone: 'رقم جوال',
  array: 'قائمة',
  object: 'كائن',
  enum: 'قيمة من قائمة محددة',
};

/**
 * Coerce and validate a single value against one rule.
 * @returns {{ok:true, value:*}|{ok:false, message:string}}
 */
function checkValue(raw, rule, labelAr) {
  const label = labelAr || rule.labelAr || 'هذا الحقل';
  const type = rule.type || 'string';

  switch (type) {
    case 'string': {
      if (typeof raw !== 'string' && typeof raw !== 'number') {
        return { ok: false, message: `${label} يجب أن يكون نصاً.` };
      }
      let value = String(raw);
      if (rule.trim !== false) value = value.trim();
      if (rule.lowercase) value = value.toLowerCase();

      if (rule.min !== undefined && value.length < rule.min) {
        return { ok: false, message: `${label} يجب أن يكون ${rule.min} أحرف على الأقل.` };
      }
      if (rule.max !== undefined && value.length > rule.max) {
        return { ok: false, message: `${label} يجب ألا يتجاوز ${rule.max} حرفاً.` };
      }
      if (rule.pattern && !rule.pattern.test(value)) {
        return { ok: false, message: rule.patternMessageAr || `صيغة ${label} غير صحيحة.` };
      }
      return { ok: true, value };
    }

    case 'number':
    case 'integer': {
      const num = v.toNumber(raw);
      if (num === null) {
        return { ok: false, message: `${label} يجب أن يكون رقماً صحيحاً.` };
      }
      if (type === 'integer' && !Number.isInteger(num)) {
        return { ok: false, message: `${label} يجب أن يكون رقماً صحيحاً بدون كسور.` };
      }
      if (rule.min !== undefined && num < rule.min) {
        return { ok: false, message: `${label} يجب ألا يقل عن ${rule.min}.` };
      }
      if (rule.max !== undefined && num > rule.max) {
        return { ok: false, message: `${label} يجب ألا يزيد عن ${rule.max}.` };
      }
      return { ok: true, value: num };
    }

    case 'boolean': {
      if (typeof raw === 'boolean') return { ok: true, value: raw };
      if (raw === 'true' || raw === '1' || raw === 1) return { ok: true, value: true };
      if (raw === 'false' || raw === '0' || raw === 0) return { ok: true, value: false };
      return { ok: false, message: `${label} يجب أن يكون صح أو خطأ.` };
    }

    case 'date': {
      const date = v.toDate(raw);
      if (!date) return { ok: false, message: `${label} يجب أن يكون تاريخاً صحيحاً.` };
      if (rule.future && date.getTime() <= Date.now()) {
        return { ok: false, message: `${label} يجب أن يكون في المستقبل.` };
      }
      if (rule.past && date.getTime() >= Date.now()) {
        return { ok: false, message: `${label} يجب أن يكون في الماضي.` };
      }
      return { ok: true, value: date };
    }

    case 'objectId': {
      if (!v.isObjectId(raw)) {
        return { ok: false, message: `${label} غير صحيح.` };
      }
      return { ok: true, value: String(raw) };
    }

    case 'email': {
      if (!v.isEmail(raw)) {
        return { ok: false, message: 'صيغة البريد الإلكتروني غير صحيحة.' };
      }
      return { ok: true, value: v.normalizeEmail(raw) };
    }

    case 'phone': {
      const normalized = v.normalizeSaudiMobile(raw);
      if (!normalized) {
        return {
          ok: false,
          message: 'رقم الجوال غير صحيح. الصيغة المتوقعة: 05XXXXXXXX',
        };
      }
      return { ok: true, value: normalized };
    }

    case 'enum': {
      const allowed = rule.values || [];
      if (!allowed.includes(raw)) {
        return {
          ok: false,
          message: `${label} غير صحيح. القيم المسموحة: ${allowed.join('، ')}.`,
        };
      }
      return { ok: true, value: raw };
    }

    case 'array': {
      if (!Array.isArray(raw)) {
        return { ok: false, message: `${label} يجب أن يكون قائمة.` };
      }
      if (rule.min !== undefined && raw.length < rule.min) {
        return { ok: false, message: `${label} يجب أن يحتوي على ${rule.min} عنصر على الأقل.` };
      }
      if (rule.max !== undefined && raw.length > rule.max) {
        return { ok: false, message: `${label} يجب ألا يتجاوز ${rule.max} عنصراً.` };
      }

      if (!rule.of) return { ok: true, value: raw };

      const items = [];
      for (const [index, item] of raw.entries()) {
        const itemRule = typeof rule.of === 'string' ? { type: rule.of } : rule.of;
        const result = checkValue(item, itemRule, `${label} (العنصر ${index + 1})`);
        if (!result.ok) return result;
        items.push(result.value);
      }
      return { ok: true, value: items };
    }

    case 'object': {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, message: `${label} يجب أن يكون كائناً.` };
      }
      if (rule.shape) {
        const nested = validateObject(raw, rule.shape, { stripUnknown: true });
        if (!nested.valid) return { ok: false, message: Object.values(nested.errors)[0] };
        return { ok: true, value: nested.data };
      }
      return { ok: true, value: v.stripMongoOperators(raw) };
    }

    default:
      return { ok: false, message: `نوع غير مدعوم للحقل ${label} (${type}).` };
  }
}

function isEmpty(value) {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '')
  );
}

/**
 * Validate an object against a rule set.
 *
 * @param {object} input
 * @param {object} rules  { field: { type, required, min, max, values, default, of, shape, custom, labelAr } }
 * @param {object} [opts]
 * @param {boolean} [opts.stripUnknown=true] drop fields not present in `rules`
 * @param {boolean} [opts.partial=false]     ignore `required` (for PATCH)
 * @returns {{valid:boolean, data:object, errors:object}}
 */
function validateObject(input, rules, { stripUnknown = true, partial = false } = {}) {
  const source =
    input && typeof input === 'object' && !Array.isArray(input)
      ? v.stripMongoOperators(input)
      : {};

  const data = {};
  const errors = {};

  for (const [field, rule] of Object.entries(rules || {})) {
    const label = rule.labelAr || field;
    const raw = source[field];

    if (isEmpty(raw)) {
      if (rule.required && !partial) {
        errors[field] = rule.requiredMessageAr || `${label} مطلوب.`;
        continue;
      }
      if (rule.default !== undefined && !partial) {
        data[field] = typeof rule.default === 'function' ? rule.default() : rule.default;
      } else if (rule.nullable && field in source) {
        data[field] = null;
      }
      continue;
    }

    const result = checkValue(raw, rule, label);
    if (!result.ok) {
      errors[field] = result.message;
      continue;
    }

    // Field-specific extra rule, e.g. password strength.
    if (typeof rule.custom === 'function') {
      const custom = rule.custom(result.value, source);
      if (custom !== true && custom !== undefined && custom !== null) {
        errors[field] = typeof custom === 'string' ? custom : `${label} غير صحيح.`;
        continue;
      }
    }

    data[field] = result.value;
  }

  // Carry through unknown fields only when explicitly asked to.
  if (!stripUnknown) {
    for (const [key, value] of Object.entries(source)) {
      if (!(key in rules) && !(key in data)) data[key] = value;
    }
  }

  return { valid: Object.keys(errors).length === 0, data, errors };
}

/** Ready-made rule for a password field. */
const passwordRule = {
  type: 'string',
  required: true,
  labelAr: 'كلمة المرور',
  trim: false,
  custom: (value) => {
    const check = v.checkPassword(value);
    return check.ok ? true : check.issues[0];
  },
};

module.exports = { validateObject, checkValue, passwordRule, TYPE_LABELS_AR };
