// src/domain/pricing.js
// حساب الفواتير والضريبة والترقية بين الباقات.
//
// كل الحساب يجري بالهللات (أعداد صحيحة) ثم يُحوَّل للريالات في النهاية.
// جمع الأرقام العشرية مباشرة ينتج أخطاء مثل 0.1 + 0.2 = 0.30000000000000004
// تظهر كفروق في الفواتير. هذا مُختبر في __tests__/pricing.test.js.

const DEFAULT_VAT_RATE = 0.15; // ضريبة القيمة المضافة السعودية

function toHalalas(sar) {
  const n = Number(sar);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

function toSAR(halalas) {
  return Math.round(Number(halalas) || 0) / 100;
}

function round2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// ---------------------------------------------------------------------------
// بنود الفاتورة
// ---------------------------------------------------------------------------

/** إجمالي بند واحد، مع خصم اختياري بالنسبة المئوية. */
function lineTotal(quantity, unitPrice, discountPercent = 0) {
  const qty = Number(quantity);
  const price = Number(unitPrice);
  if (!Number.isFinite(qty) || !Number.isFinite(price)) return 0;
  if (qty <= 0 || price < 0) return 0;

  const gross = toHalalas(qty * price);
  const discount = Number(discountPercent);
  const pct = Number.isFinite(discount) ? Math.min(Math.max(discount, 0), 100) : 0;
  return toSAR(Math.round(gross * (1 - pct / 100)));
}

/**
 * فاتورة كاملة من بنود.
 * @param {Array<{quantity:number, unitPrice:number, discountPercent?:number, description?:string}>} items
 */
function computeInvoice(items, { vatRate = DEFAULT_VAT_RATE, discountPercent = 0 } = {}) {
  const list = Array.isArray(items) ? items : [];

  let subtotalHalalas = 0;
  const lines = [];

  for (const [index, item] of list.entries()) {
    const total = lineTotal(item?.quantity, item?.unitPrice, item?.discountPercent || 0);
    subtotalHalalas += toHalalas(total);

    lines.push({
      index,
      description: item?.description || '',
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
// الضريبة
// ---------------------------------------------------------------------------

/** إضافة الضريبة إلى مبلغ صافٍ. */
function applyVat(netAmount, rate = DEFAULT_VAT_RATE) {
  const net = toHalalas(netAmount);
  const vat = Math.round(net * rate);
  return { net: toSAR(net), vat: toSAR(vat), gross: toSAR(net + vat), rate };
}

/** فصل مبلغ شامل الضريبة إلى صافٍ + ضريبة. */
function removeVat(grossAmount, rate = DEFAULT_VAT_RATE) {
  const gross = toHalalas(grossAmount);
  const net = Math.round(gross / (1 + rate));
  return { net: toSAR(net), vat: toSAR(gross - net), gross: toSAR(gross), rate };
}

// ---------------------------------------------------------------------------
// الترقية في منتصف الدورة (proration)
//
// مستخدم على باقة شهرية مضى منها 10 أيام ويريد الترقية: يجب احتساب
// ما لم يُستهلك من الباقة الحالية وخصمه من سعر الباقة الجديدة.
// ---------------------------------------------------------------------------

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * @param {object} input
 * @param {number} input.currentPriceSAR  سعر الباقة الحالية للدورة الكاملة
 * @param {number} input.newPriceSAR      سعر الباقة الجديدة للدورة الكاملة
 * @param {Date|string} input.periodStart بداية الدورة الحالية
 * @param {Date|string} input.periodEnd   نهاية الدورة الحالية
 * @param {Date|string} [input.now]
 * @param {number} [input.vatRate]
 */
function prorateUpgrade({
  currentPriceSAR,
  newPriceSAR,
  periodStart,
  periodEnd,
  now = new Date(),
  vatRate = DEFAULT_VAT_RATE,
} = {}) {
  const start = new Date(periodStart);
  const end = new Date(periodEnd);
  const current = new Date(now);

  const invalid =
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    Number.isNaN(current.getTime()) ||
    end.getTime() <= start.getTime();

  if (invalid) {
    // بدون دورة صالحة لا يوجد ما يُحتسب: السعر الكامل.
    const full = applyVat(newPriceSAR, vatRate);
    return {
      daysTotal: 0,
      daysRemaining: 0,
      unusedCredit: 0,
      amountBeforeVat: full.net,
      vatAmount: full.vat,
      amountDue: full.gross,
      note: 'لا توجد دورة اشتراك صالحة — تم احتساب السعر الكامل.',
    };
  }

  const daysTotal = Math.round((end.getTime() - start.getTime()) / MS_PER_DAY);
  const daysRemaining = Math.max(
    0,
    Math.ceil((end.getTime() - current.getTime()) / MS_PER_DAY)
  );

  // رصيد ما لم يُستهلك من الباقة الحالية
  const currentHalalas = toHalalas(currentPriceSAR);
  const credit =
    daysTotal > 0 ? Math.round((currentHalalas * daysRemaining) / daysTotal) : 0;

  const newHalalas = toHalalas(newPriceSAR);
  // الرصيد لا يتجاوز سعر الباقة الجديدة (لا نُرجع نقداً)
  const appliedCredit = Math.min(credit, newHalalas);
  const netHalalas = newHalalas - appliedCredit;
  const vatHalalas = Math.round(netHalalas * vatRate);

  return {
    daysTotal,
    daysRemaining,
    unusedCredit: toSAR(appliedCredit),
    amountBeforeVat: toSAR(netHalalas),
    vatRate,
    vatAmount: toSAR(vatHalalas),
    amountDue: toSAR(netHalalas + vatHalalas),
    note:
      credit > newHalalas
        ? 'رصيد الباقة الحالية يتجاوز سعر الباقة الجديدة — لا يوجد مبلغ مستحق ولا يُرد الفرق نقداً.'
        : '',
  };
}

// ---------------------------------------------------------------------------
// التنسيق (ثابت، لا يعتمد على إعدادات النظام)
// ---------------------------------------------------------------------------

/** 1234567.5 → "1,234,567.50 ر.س" */
function formatSAR(amount, { decimals = 2, symbol = 'ر.س', withSymbol = true } = {}) {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? n : 0;
  const negative = safe < 0;
  const fixed = Math.abs(safe).toFixed(decimals);
  const [whole, frac] = fixed.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const bodyText = frac ? `${grouped}.${frac}` : grouped;
  const signed = negative ? `-${bodyText}` : bodyText;
  return withSymbol ? `${signed} ${symbol}` : signed;
}

/** 0.1567 → "15.7%" */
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
  lineTotal,
  computeInvoice,
  applyVat,
  removeVat,
  prorateUpgrade,
  formatSAR,
  formatPercent,
};
