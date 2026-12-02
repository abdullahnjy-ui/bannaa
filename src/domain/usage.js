// src/domain/usage.js
//
// ★ هذا هو ملف الربط الوحيد بين نظام الاشتراكات وقاعدة بياناتك الحالية.
//
// أنا لا أعرف أسماء مجموعاتك (collections) ولا حقولها، ولن أخمّنها مرة أخرى.
// لذلك كل عدّاد هنا دالة واحدة تُسجّلها أنت، والنظام يستدعيها عند الحاجة.
//
// الاستخدام في server.js أو src/app.js قبل الاستماع على المنفذ:
//
//   const usage = require('./src/domain/usage');
//   const App = require('./models/App');          // نموذجك الحالي
//   const Generation = require('./models/Generation');
//
//   usage.register({
//     apps:                  (userId) => App.countDocuments({ owner: userId }),
//     aiCallsPerMonth:       (userId) => Generation.countDocuments({
//                              user: userId, createdAt: { $gte: usage.startOfMonth() },
//                            }),
//     deploymentsPerMonth:   (userId) => App.countDocuments({
//                              owner: userId, publishedAt: { $gte: usage.startOfMonth() },
//                            }),
//     teamMembers:           async (userId) => 0,
//   });
//
// أي عدّاد لا تُسجّله يُعاد كصفر، ويُسجَّل تحذير مرة واحدة في السجل —
// فلا ينكسر النظام، لكنك تعرف أن الحد غير مفروض فعلياً.

const { COUNTED_LIMITS, LIMIT_LABELS_AR } = require('./constants');

/** @type {Record<string, (userId: any) => Promise<number>|number>} */
const counters = {};

const warned = new Set();

/** بداية الشهر الحالي بتوقيت UTC — للحدود الشهرية. */
function startOfMonth(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** بداية اليوم الحالي بتوقيت UTC. */
function startOfDay(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * تسجيل العدّادات. يمكن استدعاؤها عدة مرات (تُدمج).
 * @param {Record<string, Function>} map
 */
function register(map) {
  if (!map || typeof map !== 'object') {
    throw new Error('usage.register يحتاج كائناً من الدوال');
  }

  for (const [key, fn] of Object.entries(map)) {
    if (typeof fn !== 'function') {
      throw new Error(`العدّاد "${key}" يجب أن يكون دالة`);
    }
    if (!COUNTED_LIMITS.includes(key)) {
      // ليس خطأ قاتلاً: ربما أضفت بُعداً جديداً في constants.js
      console.warn(
        `[usage] العدّاد "${key}" غير مذكور في COUNTED_LIMITS — تأكد من إضافته في constants.js`
      );
    }
    counters[key] = fn;
  }

  return Object.keys(counters);
}

/** هل سُجِّل عدّاد لهذا البُعد؟ */
function has(key) {
  return typeof counters[key] === 'function';
}

/** أسماء الأبعاد التي لم تُسجَّل بعد — يستخدمها سكربت الفحص. */
function missing() {
  return COUNTED_LIMITS.filter((key) => !has(key));
}

/**
 * قراءة استهلاك بُعد واحد. لا ترمي استثناءً أبداً:
 * فشل العدّاد لا يجب أن يمنع المستخدم من استخدام المنصة.
 */
async function count(key, userId) {
  if (!has(key)) {
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(
        `[usage] لا يوجد عدّاد لـ "${LIMIT_LABELS_AR[key] || key}" — ` +
          'سيُحتسب صفراً ولن يُفرض هذا الحد. سجّله عبر usage.register().'
      );
    }
    return 0;
  }

  try {
    const result = await counters[key](userId);
    const n = Number(result);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  } catch (err) {
    console.error(`[usage] فشل العدّاد "${key}":`, err.message);
    return 0;
  }
}

/** قراءة كل الأبعاد المعدودة لمستخدم واحد، بالتوازي. */
async function countAll(userId) {
  const entries = await Promise.all(
    COUNTED_LIMITS.map(async (key) => [key, await count(key, userId)])
  );
  return Object.fromEntries(entries);
}

/** لأغراض الاختبار: إفراغ العدّادات المسجّلة. */
function reset() {
  for (const key of Object.keys(counters)) delete counters[key];
  warned.clear();
}

module.exports = {
  register,
  has,
  missing,
  count,
  countAll,
  reset,
  startOfMonth,
  startOfDay,
};
