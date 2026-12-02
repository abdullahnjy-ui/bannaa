// src/domain/constants.js
// التعدادات والمسميات العربية لمنصة بنّاء — بناء التطبيقات بالذكاء الاصطناعي.
//
// ⚠️ هذا الملف هو المكان الوحيد الذي تُعرَّف فيه أسماء الأدوار وحدود الباقات.
//    عدّله هنا وسيتبعه باقي النظام (النماذج، المسارات، الواجهة).

// ---------------------------------------------------------------------------
// الأدوار
// منصتك ليس فيها أطراف متعددة (لا مقاولون ولا موردون)، فالأدوار بسيطة.
// ---------------------------------------------------------------------------

const ROLES = Object.freeze({
  USER: 'user', // مستخدم يبني تطبيقاته
  ADMIN: 'admin', // مشرف المنصة
});

const ROLE_LABELS_AR = Object.freeze({
  user: 'مستخدم',
  admin: 'مشرف',
});

// ---------------------------------------------------------------------------
// حدود الباقات
//
// هذه هي الأبعاد التي تُقاس عليها الباقة. غيّرها لتطابق ما تقيسه فعلاً،
// وستتبعها تلقائياً: النماذج، بوابة الاشتراك، صفحة الباقات، ولوحة المشرف.
//
// القيمة -1 تعني "غير محدود" في كل مكان.
// ---------------------------------------------------------------------------

const LIMIT_KEYS = Object.freeze({
  APPS: 'apps', // عدد التطبيقات التي يملكها المستخدم
  AI_CALLS_PER_MONTH: 'aiCallsPerMonth', // طلبات التوليد شهرياً
  DEPLOYMENTS_PER_MONTH: 'deploymentsPerMonth', // عمليات النشر شهرياً
  PROMPT_CHARS: 'promptChars', // أقصى طول للوصف (موقعك يعرض 0/5000)
  STORAGE_MB: 'storageMB', // مساحة ملفات التطبيقات
  TEAM_MEMBERS: 'teamMembers', // أعضاء يشاركون التطبيق
});

const LIMIT_LABELS_AR = Object.freeze({
  apps: 'التطبيقات',
  aiCallsPerMonth: 'طلبات التوليد شهرياً',
  deploymentsPerMonth: 'عمليات النشر شهرياً',
  promptChars: 'طول الوصف (حرف)',
  storageMB: 'مساحة التخزين (ميجابايت)',
  teamMembers: 'أعضاء الفريق',
});

/**
 * الحدود التي تُفرض عند *إنشاء* عنصر جديد (لها عدّاد استهلاك).
 * promptChars ليست منها: تُفرض كتحقق على طول النص، لا كعدّاد.
 */
const COUNTED_LIMITS = Object.freeze([
  LIMIT_KEYS.APPS,
  LIMIT_KEYS.AI_CALLS_PER_MONTH,
  LIMIT_KEYS.DEPLOYMENTS_PER_MONTH,
  LIMIT_KEYS.TEAM_MEMBERS,
]);

/**
 * الحدود التي تُصفَّر كل شهر. الباقي تراكمي.
 */
const MONTHLY_LIMITS = Object.freeze([
  LIMIT_KEYS.AI_CALLS_PER_MONTH,
  LIMIT_KEYS.DEPLOYMENTS_PER_MONTH,
]);

/**
 * الحدود التي تُعرض كشريط استهلاك في صفحة الباقات.
 * = الحدود المعدودة + التخزين (كمية مقيسة وإن لم تكن "إنشاء عنصر").
 *
 * promptChars مستثناة عن قصد: هي سقف تحقق على طول النص، وعرضها
 * كـ "0 / 5000" شريطَ استهلاك لا معنى له.
 */
const METERED_LIMITS = Object.freeze([...COUNTED_LIMITS, LIMIT_KEYS.STORAGE_MB]);

/**
 * حدود تُفرض كتحقق على المُدخَل، لا كعدّاد.
 */
const VALIDATION_LIMITS = Object.freeze([LIMIT_KEYS.PROMPT_CHARS]);

// ---------------------------------------------------------------------------
// مزايا تُفتح أو تُغلق بالباقة (ليست أرقاماً)
// ---------------------------------------------------------------------------

const FEATURE_KEYS = Object.freeze({
  CUSTOM_DOMAIN: 'customDomain', // نطاق خاص للتطبيق المنشور
  PRIVATE_APPS: 'privateApps', // تطبيقات غير عامة
  REMOVE_BRANDING: 'removeBranding', // إزالة علامة المنصة
  PRIORITY_QUEUE: 'priorityQueue', // أولوية في طابور التوليد
});

const FEATURE_LABELS_AR = Object.freeze({
  customDomain: 'نطاق خاص',
  privateApps: 'تطبيقات خاصة',
  removeBranding: 'إزالة علامة المنصة',
  priorityQueue: 'أولوية في التوليد',
});

// ---------------------------------------------------------------------------
// حالات الاشتراك — مطابقة لما في smart-construction (منطق مُختبر، غير مرتبط بمجال)
// ---------------------------------------------------------------------------

const SUBSCRIPTION_STATUS = Object.freeze({
  PENDING: 'pending', // بانتظار موافقة المشرف
  ACTIVE: 'active',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
  REJECTED: 'rejected',
});

const SUBSCRIPTION_STATUS_LABELS_AR = Object.freeze({
  pending: 'بانتظار التفعيل',
  active: 'نشط',
  expired: 'منتهي',
  cancelled: 'ملغي',
  rejected: 'مرفوض',
});

// ---------------------------------------------------------------------------
// الإشعارات
// ---------------------------------------------------------------------------

const NOTIFICATION_TYPES = Object.freeze({
  SUBSCRIPTION_ACTIVATED: 'subscription_activated',
  SUBSCRIPTION_EXPIRING: 'subscription_expiring',
  SUBSCRIPTION_REJECTED: 'subscription_rejected',
  QUOTA_WARNING: 'quota_warning', // قارب على استنفاد حد الباقة
  SYSTEM: 'system',
});

const UNLIMITED = -1;

function labelAr(map, value) {
  return (map && map[value]) || value || '';
}

function values(enumObject) {
  return Object.values(enumObject);
}

module.exports = {
  ROLES,
  ROLE_LABELS_AR,
  LIMIT_KEYS,
  LIMIT_LABELS_AR,
  COUNTED_LIMITS,
  MONTHLY_LIMITS,
  METERED_LIMITS,
  VALIDATION_LIMITS,
  FEATURE_KEYS,
  FEATURE_LABELS_AR,
  SUBSCRIPTION_STATUS,
  SUBSCRIPTION_STATUS_LABELS_AR,
  NOTIFICATION_TYPES,
  UNLIMITED,
  labelAr,
  values,
};
