const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const p = require('../pricing');

describe('line totals', () => {
  test('multiplies quantity by unit price', () => {
    assert.equal(p.lineTotal(10, 25.5), 255);
    assert.equal(p.lineTotal(3, 33.33), 99.99);
    assert.equal(p.lineTotal(1, 0), 0);
  });

  test('applies a line discount', () => {
    assert.equal(p.lineTotal(10, 100, 10), 900);
    assert.equal(p.lineTotal(10, 100, 100), 0);
  });

  test('clamps an out-of-range discount instead of inverting the total', () => {
    assert.equal(p.lineTotal(10, 100, 150), 0, 'over 100% clamps to 100%');
    assert.equal(p.lineTotal(10, 100, -50), 1000, 'negative clamps to 0%');
  });

  test('rejects nonsense quantities and prices', () => {
    assert.equal(p.lineTotal(0, 100), 0);
    assert.equal(p.lineTotal(-5, 100), 0);
    assert.equal(p.lineTotal(5, -100), 0);
    assert.equal(p.lineTotal('abc', 100), 0);
    assert.equal(p.lineTotal(null, undefined), 0);
  });
});

describe('float-safety (the reason for halalas)', () => {
  test('summing lines does not drift', () => {
    // 0.1*3 + 0.1*3 in plain floats gives 0.6000000000000001
    const naive = 0.1 * 3 + 0.1 * 3;
    assert.notEqual(naive, 0.6, 'plain float arithmetic does drift');

    const boq = p.computeBOQ([
      { quantity: 3, unitPrice: 0.1 },
      { quantity: 3, unitPrice: 0.1 },
    ]);
    assert.equal(boq.subtotal, 0.6, 'halalas arithmetic is exact');
  });

  test('a hundred small lines still total exactly', () => {
    const items = Array.from({ length: 100 }, () => ({ quantity: 1, unitPrice: 0.07 }));
    assert.equal(p.computeBOQ(items, { vatRate: 0 }).subtotal, 7);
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
    const gross = p.applyVat(1234.56).gross;
    assert.equal(p.removeVat(gross).net, 1234.56);
  });

  test('honours a custom rate (e.g. zero-rated supply)', () => {
    assert.equal(p.applyVat(100, 0).vat, 0);
    assert.equal(p.applyVat(100, 0.05).gross, 105);
  });
});

describe('bill of quantities', () => {
  test('totals subtotal, VAT and grand total', () => {
    const boq = p.computeBOQ([
      { description: 'خرسانة مسلحة', unit: 'm3', quantity: 100, unitPrice: 250 },
      { description: 'حديد تسليح', unit: 'ton', quantity: 10, unitPrice: 3000 },
    ]);

    assert.equal(boq.itemCount, 2);
    assert.equal(boq.subtotal, 55000, '25000 + 30000');
    assert.equal(boq.vatAmount, 8250);
    assert.equal(boq.total, 63250);
  });

  test('applies an overall discount before VAT', () => {
    const boq = p.computeBOQ([{ quantity: 1, unitPrice: 1000 }], { discountPercent: 10 });
    assert.equal(boq.subtotal, 1000);
    assert.equal(boq.discountAmount, 100);
    assert.equal(boq.netAmount, 900);
    assert.equal(boq.vatAmount, 135, 'VAT on the discounted amount, not the subtotal');
    assert.equal(boq.total, 1035);
  });

  test('handles an empty or invalid list without throwing', () => {
    for (const input of [[], null, undefined, 'not an array']) {
      const boq = p.computeBOQ(input);
      assert.equal(boq.total, 0);
      assert.equal(boq.itemCount, 0);
    }
  });

  test('skips invalid lines but keeps them visible', () => {
    const boq = p.computeBOQ([
      { quantity: 2, unitPrice: 100 },
      { quantity: -1, unitPrice: 100 },
      { quantity: 'x', unitPrice: 'y' },
    ]);
    assert.equal(boq.subtotal, 200, 'only the valid line counts');
    assert.equal(boq.lines.length, 3, 'all lines returned for display');
    assert.equal(boq.lines[1].total, 0);
  });
});

describe('payment certificate (مستخلص)', () => {
  test('computes a straightforward first certificate', () => {
    const cert = p.paymentCertificate({
      contractValue: 1_000_000,
      progressPercent: 30,
      retentionPercent: 5,
    });

    assert.equal(cert.workExecuted, 300000);
    assert.equal(cert.retentionAmount, 15000);
    assert.equal(cert.cumulativeNet, 285000);
    assert.equal(cert.currentNet, 285000);
    assert.equal(cert.vatAmount, 42750);
    assert.equal(cert.amountDue, 327750);
    assert.equal(cert.isOverpaid, false);
  });

  test('subtracts previous certificates', () => {
    const cert = p.paymentCertificate({
      contractValue: 1_000_000,
      progressPercent: 50,
      retentionPercent: 5,
      previousPayments: 285000,
    });
    assert.equal(cert.cumulativeNet, 475000);
    assert.equal(cert.currentNet, 190000);
  });

  test('recovers an advance payment, capped at what was advanced', () => {
    const cert = p.paymentCertificate({
      contractValue: 1_000_000,
      progressPercent: 100,
      retentionPercent: 0,
      advancePayment: 50_000,
      advanceRecoveryPercent: 20, // 20% of 1,000,000 = 200,000 > the 50,000 advanced
    });
    assert.equal(cert.advanceRecovery, 50000, 'cannot recover more than was advanced');
  });

  test('flags overpayment instead of producing a negative amount due', () => {
    const cert = p.paymentCertificate({
      contractValue: 1_000_000,
      progressPercent: 10,
      previousPayments: 500_000,
    });
    assert.equal(cert.isOverpaid, true);
    assert.ok(cert.currentNet < 0, 'the shortfall is visible');
    assert.equal(cert.amountDue, 0, 'but nothing is paid out');
    assert.equal(cert.vatAmount, 0, 'and no VAT on a negative amount');
  });

  test('clamps progress to 0..100', () => {
    assert.equal(p.paymentCertificate({ contractValue: 100, progressPercent: 150 }).workExecuted, 100);
    assert.equal(p.paymentCertificate({ contractValue: 100, progressPercent: -20 }).workExecuted, 0);
  });
});

describe('area estimate', () => {
  test('multiplies area by floors and rate, then adds contingency', () => {
    const est = p.estimateByArea({
      areaM2: 200,
      floors: 2,
      costPerM2: 1500,
      contingencyPercent: 10,
    });
    assert.equal(est.builtUpArea, 400);
    assert.equal(est.baseCost, 600000);
    assert.equal(est.contingency, 60000);
    assert.equal(est.total, 660000);
  });

  test('defaults to one floor and survives bad input', () => {
    assert.equal(p.estimateByArea({ areaM2: 100, costPerM2: 1000, contingencyPercent: 0 }).total, 100000);
    assert.equal(p.estimateByArea({ areaM2: 0, costPerM2: 1000 }).total, 0);
    assert.equal(p.estimateByArea({}).total, 0);
  });
});

describe('budget variance', () => {
  test('reports an overrun', () => {
    const vr = p.budgetVariance({ approved: 100000, actual: 120000 });
    assert.equal(vr.variance, 20000);
    assert.equal(vr.variancePercent, 20);
    assert.equal(vr.isOverBudget, true);
  });

  test('reports a saving', () => {
    const vr = p.budgetVariance({ approved: 100000, actual: 90000 });
    assert.equal(vr.variance, -10000);
    assert.equal(vr.variancePercent, -10);
    assert.equal(vr.isOverBudget, false);
  });

  test('does not divide by zero', () => {
    assert.equal(p.budgetVariance({ approved: 0, actual: 500 }).variancePercent, 0);
  });
});

describe('formatting', () => {
  test('groups thousands and keeps two decimals', () => {
    assert.equal(p.formatSAR(1234567.5), '1,234,567.50 ر.س');
    assert.equal(p.formatSAR(0), '0.00 ر.س');
    assert.equal(p.formatSAR(999), '999.00 ر.س');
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
