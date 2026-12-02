const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const p = require('../pricing');

describe('line totals', () => {
  test('multiplies quantity by unit price', () => {
    assert.equal(p.lineTotal(10, 25.5), 255);
    assert.equal(p.lineTotal(3, 33.33), 99.99);
  });

  test('applies and clamps a discount', () => {
    assert.equal(p.lineTotal(10, 100, 10), 900);
    assert.equal(p.lineTotal(10, 100, 150), 0, 'over 100% clamps to 100%');
    assert.equal(p.lineTotal(10, 100, -50), 1000, 'negative clamps to 0%');
  });

  test('rejects nonsense input instead of producing NaN', () => {
    assert.equal(p.lineTotal(0, 100), 0);
    assert.equal(p.lineTotal(-5, 100), 0);
    assert.equal(p.lineTotal(5, -100), 0);
    assert.equal(p.lineTotal('abc', 100), 0);
    assert.equal(p.lineTotal(null, undefined), 0);
  });
});

describe('float-safety (the reason for halalas)', () => {
  test('summing lines does not drift', () => {
    const naive = 0.1 * 3 + 0.1 * 3;
    assert.notEqual(naive, 0.6, 'plain float arithmetic does drift');

    const invoice = p.computeInvoice([
      { quantity: 3, unitPrice: 0.1 },
      { quantity: 3, unitPrice: 0.1 },
    ], { vatRate: 0 });
    assert.equal(invoice.subtotal, 0.6, 'halalas arithmetic is exact');
  });

  test('a hundred small lines still total exactly', () => {
    const items = Array.from({ length: 100 }, () => ({ quantity: 1, unitPrice: 0.07 }));
    assert.equal(p.computeInvoice(items, { vatRate: 0 }).subtotal, 7);
  });
});

describe('VAT', () => {
  test('adds 15% by default', () => {
    assert.deepEqual(p.applyVat(100), { net: 100, vat: 15, gross: 115, rate: 0.15 });
  });

  test('extracts VAT from a gross amount', () => {
    assert.deepEqual(p.removeVat(115), { net: 100, vat: 15, gross: 115, rate: 0.15 });
  });

  test('applyVat and removeVat round-trip', () => {
    assert.equal(p.removeVat(p.applyVat(1234.56).gross).net, 1234.56);
  });

  test('honours a custom rate', () => {
    assert.equal(p.applyVat(100, 0).vat, 0);
    assert.equal(p.applyVat(100, 0.05).gross, 105);
  });
});

describe('subscription invoice', () => {
  test('totals a single plan line with VAT', () => {
    const invoice = p.computeInvoice([
      { description: 'الباقة الاحترافية — شهر', quantity: 1, unitPrice: 149 },
    ]);
    assert.equal(invoice.subtotal, 149);
    assert.equal(invoice.vatAmount, 22.35);
    assert.equal(invoice.total, 171.35);
  });

  test('applies an overall discount before VAT, not after', () => {
    const invoice = p.computeInvoice([{ quantity: 1, unitPrice: 1000 }], { discountPercent: 10 });
    assert.equal(invoice.discountAmount, 100);
    assert.equal(invoice.netAmount, 900);
    assert.equal(invoice.vatAmount, 135, 'VAT on the discounted amount');
    assert.equal(invoice.total, 1035);
  });

  test('handles an empty or invalid list without throwing', () => {
    for (const input of [[], null, undefined, 'not an array']) {
      const invoice = p.computeInvoice(input);
      assert.equal(invoice.total, 0);
      assert.equal(invoice.itemCount, 0);
    }
  });

  test('skips invalid lines but keeps them visible', () => {
    const invoice = p.computeInvoice([
      { quantity: 2, unitPrice: 100 },
      { quantity: -1, unitPrice: 100 },
    ], { vatRate: 0 });
    assert.equal(invoice.subtotal, 200, 'only the valid line counts');
    assert.equal(invoice.lines.length, 2, 'both lines returned for display');
    assert.equal(invoice.lines[1].total, 0);
  });
});

describe('mid-cycle upgrade (proration)', () => {
  const period = {
    periodStart: '2026-06-01T00:00:00Z',
    periodEnd: '2026-07-01T00:00:00Z',
  };

  test('credits the unused part of the current plan', () => {
    const result = p.prorateUpgrade({
      ...period,
      currentPriceSAR: 49,
      newPriceSAR: 149,
      now: '2026-06-11T00:00:00Z', // 20 of 30 days left
    });

    assert.equal(result.daysTotal, 30);
    assert.equal(result.daysRemaining, 20);
    assert.equal(result.unusedCredit, 32.67, '49 × 20/30');
    assert.equal(result.amountBeforeVat, 116.33);
    assert.equal(result.vatAmount, 17.45);
    assert.equal(result.amountDue, 133.78);
    assert.equal(result.note, '');
  });

  test('never refunds cash when the credit exceeds the new price', () => {
    const result = p.prorateUpgrade({
      ...period,
      currentPriceSAR: 499,
      newPriceSAR: 49,
      now: '2026-06-11T00:00:00Z',
    });

    assert.equal(result.unusedCredit, 49, 'credit capped at the new price');
    assert.equal(result.amountDue, 0);
    assert.equal(result.vatAmount, 0, 'no VAT on a zero charge');
    assert.match(result.note, /لا يُرد الفرق نقداً/);
  });

  test('charges the full price once the period is over', () => {
    const result = p.prorateUpgrade({
      ...period,
      currentPriceSAR: 49,
      newPriceSAR: 149,
      now: '2026-08-01T00:00:00Z',
    });
    assert.equal(result.daysRemaining, 0);
    assert.equal(result.unusedCredit, 0);
    assert.equal(result.amountDue, 171.35);
  });

  test('charges the full price when the dates are unusable, and says so', () => {
    const result = p.prorateUpgrade({ currentPriceSAR: 49, newPriceSAR: 149 });
    assert.equal(result.amountDue, 171.35);
    assert.match(result.note, /لا توجد دورة اشتراك صالحة/);
  });

  test('an upgrade on the first day credits almost the whole period', () => {
    const result = p.prorateUpgrade({
      ...period,
      currentPriceSAR: 49,
      newPriceSAR: 149,
      now: '2026-06-01T00:00:00Z',
    });
    assert.equal(result.daysRemaining, 30);
    assert.equal(result.unusedCredit, 49, 'the entire current plan is unused');
  });
});

describe('formatting', () => {
  test('groups thousands and keeps two decimals', () => {
    assert.equal(p.formatSAR(1234567.5), '1,234,567.50 ر.س');
    assert.equal(p.formatSAR(0), '0.00 ر.س');
  });

  test('puts the minus sign before the number', () => {
    assert.equal(p.formatSAR(-100), '-100.00 ر.س');
  });

  test('can omit the symbol and the decimals', () => {
    assert.equal(p.formatSAR(1500, { withSymbol: false }), '1,500.00');
    assert.equal(p.formatSAR(1500, { decimals: 0 }), '1,500 ر.س');
  });

  test('treats invalid input as zero rather than NaN', () => {
    assert.equal(p.formatSAR(undefined), '0.00 ر.س');
    assert.equal(p.formatSAR('abc'), '0.00 ر.س');
  });

  test('formats percentages', () => {
    assert.equal(p.formatPercent(0.1567), '15.7%');
    assert.equal(p.formatPercent(45.67, { alreadyPercent: true }), '45.7%');
  });
});
