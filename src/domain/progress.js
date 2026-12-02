// src/domain/progress.js
// Weighted project progress, schedule health, and task roll-ups.
// Pure functions — unit-tested without a database.

const {
  TASK_STATUS,
  PHASE_STATUS,
  PROJECT_STATUS,
  PROJECT_HEALTH,
} = require('./constants');

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function asDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (value === null || value === undefined || value === '') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(Math.max(n, 0), 100);
}

function round1(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10) / 10;
}

// ---------------------------------------------------------------------------
// Phase weights
// ---------------------------------------------------------------------------

/**
 * Phase weights should add up to 100. This reports whether they do,
 * so the API can warn the user instead of silently skewing progress.
 */
function validatePhaseWeights(phases) {
  const list = Array.isArray(phases) ? phases : [];

  if (list.length === 0) {
    return { valid: false, sum: 0, message: 'لا توجد مراحل مُعرَّفة لهذا المشروع.' };
  }

  const sum = list.reduce((acc, phase) => {
    const w = Number(phase?.weight);
    return acc + (Number.isFinite(w) && w > 0 ? w : 0);
  }, 0);

  const rounded = round1(sum);

  if (Math.abs(rounded - 100) < 0.05) {
    return { valid: true, sum: rounded, message: '' };
  }

  return {
    valid: false,
    sum: rounded,
    message:
      `مجموع أوزان المراحل يساوي ${rounded}% بدلاً من 100%. ` +
      'سيتم حساب نسبة الإنجاز نسبياً، لكن يُفضَّل تعديل الأوزان.',
  };
}

/** Rescale weights to total 100 without mutating the input. */
function normalizeWeights(phases) {
  const list = Array.isArray(phases) ? phases : [];
  const total = list.reduce((acc, p) => {
    const w = Number(p?.weight);
    return acc + (Number.isFinite(w) && w > 0 ? w : 0);
  }, 0);

  if (total <= 0) {
    // No usable weights — distribute equally.
    const even = list.length > 0 ? round1(100 / list.length) : 0;
    return list.map((p) => ({ ...p, weight: even }));
  }

  return list.map((p) => {
    const w = Number(p?.weight);
    const safe = Number.isFinite(w) && w > 0 ? w : 0;
    return { ...p, weight: round1((safe / total) * 100) };
  });
}

// ---------------------------------------------------------------------------
// Progress roll-up
// ---------------------------------------------------------------------------

/**
 * Weighted project progress from its phases.
 * Falls back to a plain average when no usable weights exist.
 * @returns {number} 0..100, one decimal
 */
function computeProjectProgress(phases) {
  const list = Array.isArray(phases) ? phases : [];
  if (list.length === 0) return 0;

  let weightedSum = 0;
  let totalWeight = 0;
  let plainSum = 0;

  for (const phase of list) {
    const progress = clampPercent(
      phase?.status === PHASE_STATUS.COMPLETED ? 100 : phase?.progressPercent
    );
    plainSum += progress;

    const w = Number(phase?.weight);
    if (Number.isFinite(w) && w > 0) {
      weightedSum += progress * w;
      totalWeight += w;
    }
  }

  if (totalWeight > 0) return round1(weightedSum / totalWeight);
  return round1(plainSum / list.length);
}

/**
 * Phase progress derived from its tasks.
 * A task's own progressPercent wins; otherwise it is inferred from status.
 */
const TASK_STATUS_PROGRESS = Object.freeze({
  [TASK_STATUS.TODO]: 0,
  [TASK_STATUS.BLOCKED]: 0,
  [TASK_STATUS.IN_PROGRESS]: 50,
  [TASK_STATUS.REVIEW]: 80,
  [TASK_STATUS.DONE]: 100,
});

function computePhaseProgressFromTasks(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (list.length === 0) return 0;

  let sum = 0;
  for (const task of list) {
    const explicit = Number(task?.progressPercent);
    if (Number.isFinite(explicit)) {
      sum += clampPercent(explicit);
    } else {
      sum += TASK_STATUS_PROGRESS[task?.status] ?? 0;
    }
  }
  return round1(sum / list.length);
}

/** Counts by status plus overdue/completion figures for a task list. */
function summarizeTasks(tasks, { now = new Date() } = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const current = asDate(now) || new Date();

  const byStatus = {
    todo: 0,
    in_progress: 0,
    review: 0,
    done: 0,
    blocked: 0,
  };

  let overdue = 0;

  for (const task of list) {
    if (Object.prototype.hasOwnProperty.call(byStatus, task?.status)) {
      byStatus[task.status] += 1;
    }
    const due = asDate(task?.dueDate);
    if (due && task?.status !== TASK_STATUS.DONE && due.getTime() < current.getTime()) {
      overdue += 1;
    }
  }

  const total = list.length;
  return {
    total,
    byStatus,
    overdue,
    completed: byStatus.done,
    completionPercent: total === 0 ? 0 : round1((byStatus.done / total) * 100),
  };
}

// ---------------------------------------------------------------------------
// Schedule health
// ---------------------------------------------------------------------------

/**
 * Where the project *should* be today, assuming linear progress.
 * @returns {number|null} 0..100, or null when dates are missing/invalid
 */
function expectedProgress({ startDate, endDate, now = new Date() } = {}) {
  const start = asDate(startDate);
  const end = asDate(endDate);
  const current = asDate(now) || new Date();

  if (!start || !end) return null;
  if (end.getTime() <= start.getTime()) return null;

  if (current.getTime() <= start.getTime()) return 0;
  if (current.getTime() >= end.getTime()) return 100;

  const elapsed = current.getTime() - start.getTime();
  const span = end.getTime() - start.getTime();
  return round1((elapsed / span) * 100);
}

/**
 * Compare actual vs expected progress and classify the project.
 *
 * Thresholds: within 5 points = on track, within 15 = at risk, beyond = delayed.
 */
function projectHealth({
  progressPercent,
  startDate,
  endDate,
  now = new Date(),
  status = null,
} = {}) {
  const actual = clampPercent(progressPercent);
  const current = asDate(now) || new Date();
  const start = asDate(startDate);

  if (status === PROJECT_STATUS.COMPLETED || actual >= 100) {
    return {
      health: PROJECT_HEALTH.COMPLETED,
      actual,
      expected: 100,
      delta: 0,
      daysRemaining: null,
      message: 'المشروع مكتمل.',
    };
  }

  if (start && current.getTime() < start.getTime()) {
    return {
      health: PROJECT_HEALTH.NOT_STARTED,
      actual,
      expected: 0,
      delta: actual,
      daysRemaining: null,
      message: 'لم يبدأ المشروع بعد حسب الجدول الزمني.',
    };
  }

  const expected = expectedProgress({ startDate, endDate, now: current });
  const end = asDate(endDate);
  const daysRemaining = end
    ? Math.ceil((end.getTime() - current.getTime()) / MS_PER_DAY)
    : null;

  if (expected === null) {
    return {
      health: actual > 0 ? PROJECT_HEALTH.ON_TRACK : PROJECT_HEALTH.NOT_STARTED,
      actual,
      expected: null,
      delta: null,
      daysRemaining,
      message: 'لا يمكن تقييم التقدم: الجدول الزمني غير مكتمل (تواريخ البداية والنهاية مطلوبة).',
    };
  }

  const delta = round1(actual - expected);

  let health;
  let message;
  if (delta >= -5) {
    health = PROJECT_HEALTH.ON_TRACK;
    message = 'المشروع يسير حسب الجدول الزمني.';
  } else if (delta >= -15) {
    health = PROJECT_HEALTH.AT_RISK;
    message = `المشروع متأخر بنحو ${Math.abs(delta)} نقطة عن الخطة — يحتاج متابعة.`;
  } else {
    health = PROJECT_HEALTH.DELAYED;
    message = `المشروع متأخر بشكل كبير (${Math.abs(delta)} نقطة عن الخطة).`;
  }

  return { health, actual, expected, delta, daysRemaining, message };
}

/** True when the planned end date has passed and work is unfinished. */
function isOverdue({ endDate, progressPercent, now = new Date() } = {}) {
  const end = asDate(endDate);
  if (!end) return false;
  const current = asDate(now) || new Date();
  return current.getTime() > end.getTime() && clampPercent(progressPercent) < 100;
}

/**
 * Critical-path-lite: phases that are behind and block the ones after them.
 * Returns phases sorted by how far behind they are.
 */
function findLaggingPhases(phases, { now = new Date(), threshold = 10 } = {}) {
  const list = Array.isArray(phases) ? phases : [];

  return list
    .map((phase) => {
      const expected = expectedProgress({
        startDate: phase?.plannedStart,
        endDate: phase?.plannedEnd,
        now,
      });
      if (expected === null) return null;
      const actual = clampPercent(
        phase?.status === PHASE_STATUS.COMPLETED ? 100 : phase?.progressPercent
      );
      const delta = round1(actual - expected);
      return delta < -threshold
        ? { nameAr: phase?.nameAr || '', order: phase?.order ?? 0, actual, expected, delta }
        : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.delta - b.delta);
}

module.exports = {
  TASK_STATUS_PROGRESS,
  clampPercent,
  round1,
  validatePhaseWeights,
  normalizeWeights,
  computeProjectProgress,
  computePhaseProgressFromTasks,
  summarizeTasks,
  expectedProgress,
  projectHealth,
  isOverdue,
  findLaggingPhases,
};
