// src/domain/pricing.js
// Money arithmetic for BOQ, purchase orders and payment certificates.
//
// All internal arithmetic is done in HALALAS (integers) and only converted
// back to riyals at the end. Summing floats directly produces errors like
// 0.1 + 0.2 = 0.30000000000000004, which turns into visible mismatches on
// an invoice once the lines are totalled.

const DEFAULT_VAT_RATE = 0.15; // Saudi VAT

/** Riyals -> halalas (integer). */
function toHalalas(sar) {
  const n = Number(sar);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

/** Halalas -> riyals, 2 decimals. */
function toSAR(halalas) {
  return Math.round(Number(halalas) || 0) / 100;
}

/** Round a riyal amount to 2 decimals, safely. */
function round2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/** Round to a whole number of riyals (used for display totals). */
function round0(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

/**
 * One BOQ / PO line total, with an optional discount percentage.
 * @returns {number} riyals, 2 decimals
 */
function lineTotal(quantity, unitPrice, discountPercent = 0) {
  const qty = Number(quantity);
  const price = Number(unitPrice);
  if (!Number.isFinite(qty) || !Number.isFinite(price)) return 0;
  if (qty <= 0 || price < 0) return 0;

  const gross = toHalalas(qty * price);
  const discount = Number(discountPercent);
  const pct = Number.isFinite(discount) ? Math.min(Math.max(discount, 0), 100) : 0;
  const net = Math.round(gross * (1 - pct / 100));
  return toSAR(net);
}

// ---------------------------------------------------------------------------
// VAT
// ---------------------------------------------------------------------------

/** Add VAT to a net amount. */
function applyVat(netAmount, rate = DEFAULT_VAT_RATE) {
  const net = toHalalas(netAmount);
  const vat = Math.round(net * rate);
  return {
    net: toSAR(net),
    vat: toSAR(vat),
    gross: toSAR(net + vat),
    rate,
  };
}

/** Split a VAT-inclusive amount back into net + VAT. */
function removeVat(grossAmount, rate = DEFAULT_VAT_RATE) {
  const gross = toHalalas(grossAmount);
  const net = Math.round(gross / (1 + rate));
  return {
    net: toSAR(net),
    vat: toSAR(gross - net),
    gross: toSAR(gross),
    rate,
  };
}

// ---------------------------------------------------------------------------
// Bill of quantities
// ---------------------------------------------------------------------------

/**
 * Total a bill of quantities.
 * @param {Array<{quantity:number, unitPrice:number, discountPercent?:number, description?:string, unit?:string}>} items
 * @param {object} [opts]
 * @param {number} [opts.vatRate]
 * @param {number} [opts.discountPercent] overall discount applied to the subtotal
 * @returns {{lines:Array, subtotal:number, discountAmount:number, netAmount:number, vatRate:number, vatAmount:number, total:number, itemCount:number}}
 */
function computeBOQ(items, { vatRate = DEFAULT_VAT_RATE, discountPercent = 0 } = {}) {
  const list = Array.isArray(items) ? items : [];

  let subtotalHalalas = 0;
  const lines = [];

  for (const [index, item] of list.entries()) {
    const total = lineTotal(
      item?.quantity,
      item?.unitPrice,
      item?.discountPercent || 0
    );
    subtotalHalalas += toHalalas(total);

    lines.push({
      index,
      description: item?.description || '',
      unit: item?.unit || '',
      quantity: Number(item?.quantity) || 0,
      unitPrice: round2(item?.unitPrice),
      discountPercent: Number(item?.discountPercent) || 0,
      total,
    });
  }

  const overallPct = Math.min(Math.max(Number(discountPercent) || 0, 0), 100);
  const discountHalalas = Math.round(subtotalHalalas * (overallPct / 100));
  const netHalalas = subtotalHalalas - discountHalalas;
  const vatHalalas = Math.round(netHalalas * vatRate);

  return {
    lines,
    itemCount: lines.length,
    subtotal: toSAR(subtotalHalalas),
    discountPercent: overallPct,
    discountAmount: toSAR(discountHalalas),
    netAmount: toSAR(netHalalas),
    vatRate,
    vatAmount: toSAR(vatHalalas),
    total: toSAR(netHalalas + vatHalalas),
  };
}

// ---------------------------------------------------------------------------
// Payment certificate (مستخلص)
// ---------------------------------------------------------------------------

/**
 * Build a progress payment certificate.
 *
 * @param {object} input
 * @param {number} input.contractValue      قيمة العقد (before VAT)
 * @param {number} input.progressPercent    نسبة الإنجاز التراكمية 0..100
 * @param {number} [input.previousPayments] إجمالي المستخلصات السابقة (net)
 * @param {number} [input.retentionPercent] نسبة المحتجزات (عادة 5% أو 10%)
 * @param {number} [input.advancePayment]   الدفعة المقدمة المصروفة
 * @param {number} [input.advanceRecoveryPercent] نسبة استرداد الدفعة المقدمة
 * @param {number} [input.vatRate]
 */
function paymentCertificate({
  contractValue,
  progressPercent,
  previousPayments = 0,
  retentionPercent = 5,
  advancePayment = 0,
  advanceRecoveryPercent = 0,
  vatRate = DEFAULT_VAT_RATE,
} = {}) {
  const contract = toHalalas(contractValue);
  const pct = Math.min(Math.max(Number(progressPercent) || 0, 0), 100);

  // Cumulative value of work executed to date
  const workExecuted = Math.round(contract * (pct / 100));

  // Retention is withheld from the cumulative value
  const retPct = Math.min(Math.max(Number(retentionPercent) || 0, 0), 100);
  const retention = Math.round(workExecuted * (retPct / 100));

  // Advance recovery, capped at what was actually advanced
  const recPct = Math.min(Math.max(Number(advanceRecoveryPercent) || 0, 0), 100);
  const advance = toHalalas(advancePayment);
  const advanceRecovery = Math.min(
    Math.round(workExecuted * (recPct / 100)),
    advance
  );

  const cumulativeNet = workExecuted - retention - advanceRecovery;
  const previous = toHalalas(previousPayments);
  const currentNet = cumulativeNet - previous;

  const vat = Math.round(Math.max(currentNet, 0) * vatRate);

  return {
    contractValue: toSAR(contract),
    progressPercent: pct,
    workExecuted: toSAR(workExecuted),
    retentionPercent: retPct,
    retentionAmount: toSAR(retention),
    advanceRecovery: toSAR(advanceRecovery),
    cumulativeNet: toSAR(cumulativeNet),
    previousPayments: toSAR(previous),
    currentNet: toSAR(currentNet),
    vatRate,
    vatAmount: toSAR(vat),
    amountDue: toSAR(Math.max(currentNet, 0) + vat),
    // Negative means the contractor was overpaid in previous certificates.
    isOverpaid: currentNet < 0,
  };
}

// ---------------------------------------------------------------------------
// Estimation helpers (rough order-of-magnitude costing)
// ---------------------------------------------------------------------------

/**
 * Quick built-up area estimate: area × floors × cost per m².
 * Deliberately simple — it is a budgeting aid, not a priced BOQ.
 */
function estimateByArea({ areaM2, floors = 1, costPerM2, contingencyPercent = 10 }) {
  const area = Number(areaM2);
  const lvl = Number(floors);
  const rate = Number(costPerM2);

  if (!Number.isFinite(area) || !Number.isFinite(rate) || area <= 0 || rate <= 0) {
    return { builtUpArea: 0, baseCost: 0, contingency: 0, total: 0 };
  }

  const levels = Number.isFinite(lvl) && lvl > 0 ? lvl : 1;
  const builtUp = area * levels;
  const base = toHalalas(builtUp * rate);
  const contPct = Math.min(Math.max(Number(contingencyPercent) || 0, 0), 100);
  const contingency = Math.round(base * (contPct / 100));

  return {
    builtUpArea: round2(builtUp),
    baseCost: toSAR(base),
    contingencyPercent: contPct,
    contingency: toSAR(contingency),
    total: toSAR(base + contingency),
  };
}

/** Budget variance: actual vs approved. */
function budgetVariance({ approved, actual }) {
  const a = toHalalas(approved);
  const b = toHalalas(actual);
  const diff = b - a;
  return {
    approved: toSAR(a),
    actual: toSAR(b),
    variance: toSAR(diff),
    variancePercent: a === 0 ? 0 : round2((diff / a) * 100),
    isOverBudget: diff > 0,
  };
}

// ---------------------------------------------------------------------------
// Formatting (deterministic — not locale dependent)
// ---------------------------------------------------------------------------

/** 1234567.5 -> "1,234,567.50 ر.س" */
function formatSAR(amount, { decimals = 2, symbol = 'ر.س', withSymbol = true } = {}) {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? n : 0;
  const negative = safe < 0;
  const fixed = Math.abs(safe).toFixed(decimals);
  const [whole, frac] = fixed.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const body = frac ? `${grouped}.${frac}` : grouped;
  const signed = negative ? `-${body}` : body;
  return withSymbol ? `${signed} ${symbol}` : signed;
}

/** 0.1567 -> "15.7%" */
function formatPercent(ratio, { decimals = 1, alreadyPercent = false } = {}) {
  const n = Number(ratio);
  const safe = Number.isFinite(n) ? n : 0;
  const pct = alreadyPercent ? safe : safe * 100;
  return `${pct.toFixed(decimals)}%`;
}

module.exports = {
  DEFAULT_VAT_RATE,
  toHalalas,
  toSAR,
  round2,
  round0,
  lineTotal,
  applyVat,
  removeVat,
  computeBOQ,
  paymentCertificate,
  estimateByArea,
  budgetVariance,
  formatSAR,
  formatPercent,
};
