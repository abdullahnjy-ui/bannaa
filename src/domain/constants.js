// src/domain/constants.js
// Shared enums + Arabic labels. Models, routes and the dashboard all read
// from here, so a status is never spelled two different ways.

const ROLES = Object.freeze({
  CLIENT: 'client', // مالك المشروع
  CONTRACTOR: 'contractor', // مقاول
  ENGINEER: 'engineer', // مهندس / استشاري
  SUPPLIER: 'supplier', // مورّد
  ADMIN: 'admin', // مشرف المنصة
});

const ROLE_LABELS_AR = Object.freeze({
  client: 'مالك مشروع',
  contractor: 'مقاول',
  engineer: 'مهندس استشاري',
  supplier: 'مورّد',
  admin: 'مشرف',
});

const PROJECT_STATUS = Object.freeze({
  DRAFT: 'draft',
  PLANNING: 'planning',
  TENDERING: 'tendering',
  IN_PROGRESS: 'in_progress',
  ON_HOLD: 'on_hold',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
});

const PROJECT_STATUS_LABELS_AR = Object.freeze({
  draft: 'مسودة',
  planning: 'قيد التخطيط',
  tendering: 'في مرحلة المناقصة',
  in_progress: 'قيد التنفيذ',
  on_hold: 'متوقف مؤقتاً',
  completed: 'مكتمل',
  cancelled: 'ملغي',
});

// Which status changes are allowed. Prevents a cancelled project from
// silently going back to "in progress".
const PROJECT_STATUS_TRANSITIONS = Object.freeze({
  draft: ['planning', 'cancelled'],
  planning: ['tendering', 'in_progress', 'on_hold', 'cancelled'],
  tendering: ['in_progress', 'planning', 'cancelled'],
  in_progress: ['on_hold', 'completed', 'cancelled'],
  on_hold: ['in_progress', 'cancelled'],
  completed: [],
  cancelled: [],
});

const PROJECT_TYPES = Object.freeze({
  RESIDENTIAL: 'residential',
  COMMERCIAL: 'commercial',
  INDUSTRIAL: 'industrial',
  INFRASTRUCTURE: 'infrastructure',
  RENOVATION: 'renovation',
});

const PROJECT_TYPE_LABELS_AR = Object.freeze({
  residential: 'سكني',
  commercial: 'تجاري',
  industrial: 'صناعي',
  infrastructure: 'بنية تحتية',
  renovation: 'ترميم وتجديد',
});

const TENDER_STATUS = Object.freeze({
  DRAFT: 'draft',
  OPEN: 'open',
  CLOSED: 'closed',
  AWARDED: 'awarded',
  CANCELLED: 'cancelled',
});

const TENDER_STATUS_LABELS_AR = Object.freeze({
  draft: 'مسودة',
  open: 'مفتوحة',
  closed: 'مغلقة',
  awarded: 'تم الترسية',
  cancelled: 'ملغاة',
});

const BID_STATUS = Object.freeze({
  SUBMITTED: 'submitted',
  SHORTLISTED: 'shortlisted',
  AWARDED: 'awarded',
  REJECTED: 'rejected',
  WITHDRAWN: 'withdrawn',
});

const BID_STATUS_LABELS_AR = Object.freeze({
  submitted: 'مُقدَّم',
  shortlisted: 'في القائمة المختصرة',
  awarded: 'تمت الترسية',
  rejected: 'مرفوض',
  withdrawn: 'مسحوب',
});

const TASK_STATUS = Object.freeze({
  TODO: 'todo',
  IN_PROGRESS: 'in_progress',
  REVIEW: 'review',
  DONE: 'done',
  BLOCKED: 'blocked',
});

const TASK_STATUS_LABELS_AR = Object.freeze({
  todo: 'لم تبدأ',
  in_progress: 'قيد التنفيذ',
  review: 'قيد المراجعة',
  done: 'منجزة',
  blocked: 'معطّلة',
});

const PRIORITY = Object.freeze({
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  URGENT: 'urgent',
});

const PRIORITY_LABELS_AR = Object.freeze({
  low: 'منخفضة',
  medium: 'متوسطة',
  high: 'عالية',
  urgent: 'عاجلة',
});

const PHASE_STATUS = Object.freeze({
  NOT_STARTED: 'not_started',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  ON_HOLD: 'on_hold',
});

const PHASE_STATUS_LABELS_AR = Object.freeze({
  not_started: 'لم تبدأ',
  in_progress: 'قيد التنفيذ',
  completed: 'مكتملة',
  on_hold: 'متوقفة',
});

const PO_STATUS = Object.freeze({
  DRAFT: 'draft',
  SENT: 'sent',
  CONFIRMED: 'confirmed',
  PARTIALLY_RECEIVED: 'partially_received',
  RECEIVED: 'received',
  CANCELLED: 'cancelled',
});

const PO_STATUS_LABELS_AR = Object.freeze({
  draft: 'مسودة',
  sent: 'مُرسل للمورّد',
  confirmed: 'مؤكد',
  partially_received: 'مستلم جزئياً',
  received: 'مستلم بالكامل',
  cancelled: 'ملغي',
});

const SUBSCRIPTION_STATUS = Object.freeze({
  PENDING: 'pending', // في انتظار موافقة المشرف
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

// Units of measure used in BOQ / material pricing
const UNITS = Object.freeze({
  M: 'm', // متر طول
  M2: 'm2', // متر مربع
  M3: 'm3', // متر مكعب
  TON: 'ton',
  KG: 'kg',
  BAG: 'bag', // كيس (أسمنت)
  PCS: 'pcs', // عدد
  LS: 'ls', // مقطوعية
  HOUR: 'hour',
  DAY: 'day',
  TRUCK: 'truck', // نقلة
});

const UNIT_LABELS_AR = Object.freeze({
  m: 'متر طول',
  m2: 'متر مربع',
  m3: 'متر مكعب',
  ton: 'طن',
  kg: 'كجم',
  bag: 'كيس',
  pcs: 'عدد',
  ls: 'مقطوعية',
  hour: 'ساعة',
  day: 'يوم',
  truck: 'نقلة',
});

const MATERIAL_CATEGORIES = Object.freeze({
  CONCRETE: 'concrete',
  STEEL: 'steel',
  BLOCKS: 'blocks',
  CEMENT: 'cement',
  AGGREGATE: 'aggregate',
  FINISHES: 'finishes',
  ELECTRICAL: 'electrical',
  PLUMBING: 'plumbing',
  HVAC: 'hvac',
  DOORS_WINDOWS: 'doors_windows',
  INSULATION: 'insulation',
  OTHER: 'other',
});

const MATERIAL_CATEGORY_LABELS_AR = Object.freeze({
  concrete: 'خرسانة',
  steel: 'حديد تسليح',
  blocks: 'بلوك',
  cement: 'أسمنت',
  aggregate: 'ركام ورمل',
  finishes: 'تشطيبات',
  electrical: 'أعمال كهربائية',
  plumbing: 'أعمال سباكة',
  hvac: 'تكييف وتهوية',
  doors_windows: 'أبواب ونوافذ',
  insulation: 'عزل',
  other: 'أخرى',
});

const PROJECT_HEALTH = Object.freeze({
  ON_TRACK: 'on_track',
  AT_RISK: 'at_risk',
  DELAYED: 'delayed',
  COMPLETED: 'completed',
  NOT_STARTED: 'not_started',
});

const PROJECT_HEALTH_LABELS_AR = Object.freeze({
  on_track: 'يسير حسب الخطة',
  at_risk: 'معرّض للتأخير',
  delayed: 'متأخر',
  completed: 'مكتمل',
  not_started: 'لم يبدأ',
});

const NOTIFICATION_TYPES = Object.freeze({
  SUBSCRIPTION_ACTIVATED: 'subscription_activated',
  SUBSCRIPTION_EXPIRING: 'subscription_expiring',
  SUBSCRIPTION_REJECTED: 'subscription_rejected',
  TENDER_PUBLISHED: 'tender_published',
  TENDER_INVITATION: 'tender_invitation',
  BID_RECEIVED: 'bid_received',
  BID_AWARDED: 'bid_awarded',
  BID_REJECTED: 'bid_rejected',
  TASK_ASSIGNED: 'task_assigned',
  REPORT_SUBMITTED: 'report_submitted',
  PO_STATUS_CHANGED: 'po_status_changed',
  SYSTEM: 'system',
});

// Default list used by the city dropdown in the dashboard.
const SAUDI_CITIES = Object.freeze([
  'الرياض', 'جدة', 'مكة المكرمة', 'المدينة المنورة', 'الدمام', 'الخبر',
  'الظهران', 'الطائف', 'بريدة', 'عنيزة', 'تبوك', 'حائل', 'أبها', 'خميس مشيط',
  'نجران', 'جيزان', 'الأحساء', 'الجبيل', 'ينبع', 'القطيف', 'عرعر', 'سكاكا',
  'الباحة', 'الخرج', 'الدوادمي', 'المجمعة', 'رابغ', 'الزلفي',
]);

// -1 means "no limit" everywhere in the subscription logic.
const UNLIMITED = -1;

/** Helper: get the Arabic label, falling back to the raw value. */
function labelAr(map, value) {
  return (map && map[value]) || value || '';
}

/** Helper: turn an enum object into an array of its values (for Mongoose enum). */
function values(enumObject) {
  return Object.values(enumObject);
}

module.exports = {
  ROLES,
  ROLE_LABELS_AR,
  PROJECT_STATUS,
  PROJECT_STATUS_LABELS_AR,
  PROJECT_STATUS_TRANSITIONS,
  PROJECT_TYPES,
  PROJECT_TYPE_LABELS_AR,
  TENDER_STATUS,
  TENDER_STATUS_LABELS_AR,
  BID_STATUS,
  BID_STATUS_LABELS_AR,
  TASK_STATUS,
  TASK_STATUS_LABELS_AR,
  PRIORITY,
  PRIORITY_LABELS_AR,
  PHASE_STATUS,
  PHASE_STATUS_LABELS_AR,
  PO_STATUS,
  PO_STATUS_LABELS_AR,
  SUBSCRIPTION_STATUS,
  SUBSCRIPTION_STATUS_LABELS_AR,
  UNITS,
  UNIT_LABELS_AR,
  MATERIAL_CATEGORIES,
  MATERIAL_CATEGORY_LABELS_AR,
  PROJECT_HEALTH,
  PROJECT_HEALTH_LABELS_AR,
  NOTIFICATION_TYPES,
  SAUDI_CITIES,
  UNLIMITED,
  labelAr,
  values,
};
