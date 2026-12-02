// src/domain/tender.js
// Tender and bid rules: eligibility, deadlines, ranking, statistics.
// Pure functions — unit-tested without a database.

const { TENDER_STATUS, BID_STATUS } = require('./constants');
const { idOf, sameId } = require('./permissions');
const { round2 } = require('./pricing');

function asDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (value === null || value === undefined || value === '') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Bids that still count as "in the running".
const LIVE_BID_STATUSES = Object.freeze([
  BID_STATUS.SUBMITTED,
  BID_STATUS.SHORTLISTED,
  BID_STATUS.AWARDED,
]);

// ---------------------------------------------------------------------------
// Deadlines
// ---------------------------------------------------------------------------

function isDeadlinePassed(tender, now = new Date()) {
  const deadline = asDate(tender?.submissionDeadline);
  if (!deadline) return false; // no deadline set = never closes on time
  const current = asDate(now) || new Date();
  return current.getTime() > deadline.getTime();
}

function hoursUntilDeadline(tender, now = new Date()) {
  const deadline = asDate(tender?.submissionDeadline);
  if (!deadline) return null;
  const current = asDate(now) || new Date();
  return Math.ceil((deadline.getTime() - current.getTime()) / (60 * 60 * 1000));
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

/** Is this draft tender complete enough to publish? */
function canPublishTender(tender, { now = new Date() } = {}) {
  if (!tender) {
    return { allowed: false, code: 'TENDER_NOT_FOUND', message: 'المناقصة غير موجودة.' };
  }
  if (tender.status !== TENDER_STATUS.DRAFT) {
    return {
      allowed: false,
      code: 'NOT_DRAFT',
      message: 'لا يمكن نشر هذه المناقصة لأنها ليست في حالة مسودة.',
    };
  }

  const missing = [];
  if (!tender.titleAr || String(tender.titleAr).trim().length < 3) missing.push('عنوان المناقصة');
  if (!tender.scopeOfWork || String(tender.scopeOfWork).trim().length < 20) {
    missing.push('نطاق العمل (20 حرفاً على الأقل)');
  }
  if (!tender.project) missing.push('المشروع المرتبط');

  const deadline = asDate(tender.submissionDeadline);
  if (!deadline) {
    missing.push('الموعد النهائي لتقديم العروض');
  } else if (deadline.getTime() <= (asDate(now) || new Date()).getTime()) {
    return {
      allowed: false,
      code: 'DEADLINE_IN_PAST',
      message: 'الموعد النهائي لتقديم العروض يجب أن يكون في المستقبل.',
    };
  }

  if (tender.type === 'invited' && (!Array.isArray(tender.invitedContractors) || tender.invitedContractors.length === 0)) {
    missing.push('قائمة المقاولين المدعوين');
  }

  if (missing.length > 0) {
    return {
      allowed: false,
      code: 'INCOMPLETE_TENDER',
      message: `لا يمكن نشر المناقصة. الحقول الناقصة: ${missing.join('، ')}.`,
      missing,
    };
  }

  return { allowed: true, code: 'OK', message: '' };
}

// ---------------------------------------------------------------------------
// Bidding eligibility
// ---------------------------------------------------------------------------

/**
 * May this contractor submit a bid right now?
 *
 * @param {object} input
 * @param {object} input.tender
 * @param {string|object} input.contractorId
 * @param {Date}   [input.now]
 * @param {object} [input.existingBid] the contractor's previous bid, if any
 * @returns {{allowed:boolean, code:string, message:string}}
 */
function canSubmitBid({ tender, contractorId, now = new Date(), existingBid = null } = {}) {
  if (!tender) {
    return { allowed: false, code: 'TENDER_NOT_FOUND', message: 'المناقصة غير موجودة.' };
  }

  const contractor = idOf(contractorId);
  if (!contractor) {
    return { allowed: false, code: 'NO_CONTRACTOR', message: 'لم يتم تحديد المقاول.' };
  }

  // Cannot bid on your own tender.
  if (sameId(tender.owner, contractor)) {
    return {
      allowed: false,
      code: 'OWN_TENDER',
      message: 'لا يمكنك تقديم عرض على مناقصة أنت صاحبها.',
    };
  }

  if (tender.status !== TENDER_STATUS.OPEN) {
    const labels = {
      draft: 'لم تُنشر بعد',
      closed: 'مغلقة',
      awarded: 'تمت ترسيتها',
      cancelled: 'ملغاة',
    };
    return {
      allowed: false,
      code: 'TENDER_NOT_OPEN',
      message: `لا يمكن تقديم عرض: المناقصة ${labels[tender.status] || 'غير مفتوحة'}.`,
    };
  }

  if (isDeadlinePassed(tender, now)) {
    return {
      allowed: false,
      code: 'DEADLINE_PASSED',
      message: 'انتهى الموعد النهائي لتقديم العروض على هذه المناقصة.',
    };
  }

  if (tender.type === 'invited') {
    const invited = Array.isArray(tender.invitedContractors) ? tender.invitedContractors : [];
    const isInvited = invited.some((entry) => sameId(entry, contractor));
    if (!isInvited) {
      return {
        allowed: false,
        code: 'NOT_INVITED',
        message: 'هذه مناقصة بالدعوة، ولم يتم دعوة حسابك للمشاركة فيها.',
      };
    }
  }

  if (existingBid && existingBid.status !== BID_STATUS.WITHDRAWN) {
    return {
      allowed: false,
      code: 'ALREADY_BID',
      message: 'لقد قدّمت عرضاً على هذه المناقصة بالفعل. يمكنك تعديله أو سحبه.',
    };
  }

  return { allowed: true, code: 'OK', message: '' };
}

/** May this bid still be edited or withdrawn? */
function canModifyBid({ bid, tender, now = new Date() } = {}) {
  if (!bid) {
    return { allowed: false, code: 'BID_NOT_FOUND', message: 'العرض غير موجود.' };
  }
  if (bid.status === BID_STATUS.AWARDED) {
    return {
      allowed: false,
      code: 'BID_AWARDED',
      message: 'لا يمكن تعديل عرض تمت ترسيته.',
    };
  }
  if (bid.status === BID_STATUS.WITHDRAWN) {
    return {
      allowed: false,
      code: 'BID_WITHDRAWN',
      message: 'هذا العرض مسحوب بالفعل.',
    };
  }
  if (tender && isDeadlinePassed(tender, now)) {
    return {
      allowed: false,
      code: 'DEADLINE_PASSED',
      message: 'انتهى الموعد النهائي، ولم يعد تعديل العروض متاحاً.',
    };
  }
  return { allowed: true, code: 'OK', message: '' };
}

// ---------------------------------------------------------------------------
// Awarding
// ---------------------------------------------------------------------------

function canAwardTender({ tender, bid } = {}) {
  if (!tender) {
    return { allowed: false, code: 'TENDER_NOT_FOUND', message: 'المناقصة غير موجودة.' };
  }
  if (tender.status === TENDER_STATUS.AWARDED) {
    return {
      allowed: false,
      code: 'ALREADY_AWARDED',
      message: 'تمت ترسية هذه المناقصة مسبقاً.',
    };
  }
  if (tender.status === TENDER_STATUS.CANCELLED) {
    return {
      allowed: false,
      code: 'TENDER_CANCELLED',
      message: 'لا يمكن ترسية مناقصة ملغاة.',
    };
  }
  if (![TENDER_STATUS.OPEN, TENDER_STATUS.CLOSED].includes(tender.status)) {
    return {
      allowed: false,
      code: 'TENDER_NOT_READY',
      message: 'يجب نشر المناقصة قبل ترسيتها.',
    };
  }
  if (!bid) {
    return { allowed: false, code: 'BID_NOT_FOUND', message: 'العرض المُراد ترسيته غير موجود.' };
  }
  if (!sameId(bid.tender, tender._id ?? tender)) {
    return {
      allowed: false,
      code: 'BID_TENDER_MISMATCH',
      message: 'هذا العرض لا ينتمي إلى هذه المناقصة.',
    };
  }
  if (bid.status === BID_STATUS.WITHDRAWN) {
    return {
      allowed: false,
      code: 'BID_WITHDRAWN',
      message: 'لا يمكن ترسية عرض مسحوب.',
    };
  }
  if (bid.status === BID_STATUS.REJECTED) {
    return {
      allowed: false,
      code: 'BID_REJECTED',
      message: 'لا يمكن ترسية عرض مرفوض. الرجاء إعادته إلى القائمة المختصرة أولاً.',
    };
  }
  return { allowed: true, code: 'OK', message: '' };
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

function liveBids(bids) {
  const list = Array.isArray(bids) ? bids : [];
  return list.filter((bid) => {
    const amount = Number(bid?.amountSAR);
    return (
      LIVE_BID_STATUSES.includes(bid?.status) &&
      Number.isFinite(amount) &&
      amount > 0
    );
  });
}

/** Cheapest live bid, or null. */
function lowestBid(bids) {
  const valid = liveBids(bids);
  if (valid.length === 0) return null;
  return valid.reduce((best, bid) =>
    Number(bid.amountSAR) < Number(best.amountSAR) ? bid : best
  );
}

/** Count / min / max / average / median / spread over live bids. */
function bidStatistics(bids) {
  const valid = liveBids(bids);
  const count = valid.length;

  if (count === 0) {
    return { count: 0, min: 0, max: 0, average: 0, median: 0, spread: 0, spreadPercent: 0 };
  }

  const amounts = valid.map((b) => Number(b.amountSAR)).sort((a, b) => a - b);
  const min = amounts[0];
  const max = amounts[count - 1];
  const sum = amounts.reduce((acc, n) => acc + n, 0);

  const mid = Math.floor(count / 2);
  const median = count % 2 === 0 ? (amounts[mid - 1] + amounts[mid]) / 2 : amounts[mid];

  return {
    count,
    min: round2(min),
    max: round2(max),
    average: round2(sum / count),
    median: round2(median),
    spread: round2(max - min),
    spreadPercent: min === 0 ? 0 : round2(((max - min) / min) * 100),
  };
}

/**
 * Score and rank bids on price and duration (lower is better for both).
 *
 * Scores are relative: the cheapest bid scores 1.0 on price, the fastest
 * scores 1.0 on duration. Final score = weighted sum, so 1.0 is the best
 * possible. Weights are normalised, so {5, 5} behaves like {0.5, 0.5}.
 *
 * @returns {Array<{bid:object, rank:number, score:number, priceScore:number, durationScore:number}>}
 */
function rankBids(bids, { weightPrice = 0.7, weightDuration = 0.3 } = {}) {
  const valid = liveBids(bids);
  if (valid.length === 0) return [];

  const durations = valid
    .map((b) => Number(b?.durationDays))
    .filter((n) => Number.isFinite(n) && n > 0);

  const hasDurations = durations.length > 0;
  const minDuration = hasDurations ? Math.min(...durations) : 0;
  const maxDuration = hasDurations ? Math.max(...durations) : 0;

  // Normalise the weights; drop the duration weight when no bid states one.
  let wPrice = Math.max(Number(weightPrice) || 0, 0);
  let wDuration = hasDurations ? Math.max(Number(weightDuration) || 0, 0) : 0;
  const totalWeight = wPrice + wDuration;
  if (totalWeight <= 0) {
    wPrice = 1;
    wDuration = 0;
  } else {
    wPrice /= totalWeight;
    wDuration /= totalWeight;
  }

  const amounts = valid.map((b) => Number(b.amountSAR));
  const minAmount = Math.min(...amounts);

  const scored = valid.map((bid) => {
    const amount = Number(bid.amountSAR);
    const priceScore = amount > 0 ? minAmount / amount : 0;

    let durationScore = 0;
    if (hasDurations) {
      const raw = Number(bid?.durationDays);
      // A bid with no stated duration is treated as the slowest.
      const duration = Number.isFinite(raw) && raw > 0 ? raw : maxDuration;
      durationScore = duration > 0 ? minDuration / duration : 0;
    }

    const score = wPrice * priceScore + wDuration * durationScore;

    return {
      bid,
      score: Math.round(score * 10000) / 10000,
      priceScore: Math.round(priceScore * 10000) / 10000,
      durationScore: Math.round(durationScore * 10000) / 10000,
    };
  });

  // Best score first; cheaper bid wins a tie.
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return Number(a.bid.amountSAR) - Number(b.bid.amountSAR);
  });

  return scored.map((entry, index) => ({ ...entry, rank: index + 1 }));
}

/** Flag bids that look abnormally low (possible under-pricing). */
function flagOutliers(bids, { thresholdPercent = 25 } = {}) {
  const stats = bidStatistics(bids);
  if (stats.count < 3) return [];

  const cutoff = stats.average * (1 - thresholdPercent / 100);

  return liveBids(bids)
    .filter((bid) => Number(bid.amountSAR) < cutoff)
    .map((bid) => ({
      bid,
      amount: round2(Number(bid.amountSAR)),
      average: stats.average,
      belowAveragePercent: round2(
        ((stats.average - Number(bid.amountSAR)) / stats.average) * 100
      ),
      message:
        'هذا العرض أقل من متوسط العروض بنسبة كبيرة — يُنصح بالتحقق من شموليته قبل الترسية.',
    }));
}

module.exports = {
  LIVE_BID_STATUSES,
  isDeadlinePassed,
  hoursUntilDeadline,
  canPublishTender,
  canSubmitBid,
  canModifyBid,
  canAwardTender,
  liveBids,
  lowestBid,
  bidStatistics,
  rankBids,
  flagOutliers,
};
