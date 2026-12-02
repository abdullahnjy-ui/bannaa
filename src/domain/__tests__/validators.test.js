// Run with: npm test   (uses Node's built-in test runner — no dependencies)
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const v = require('../validators');

describe('email', () => {
  test('accepts valid addresses', () => {
    assert.equal(v.isEmail('user@example.com'), true);
    assert.equal(v.isEmail('a.b+tag@sub.example.co.uk'), true);
  });

  test('rejects malformed addresses', () => {
    assert.equal(v.isEmail('user@example'), false, 'no TLD');
    assert.equal(v.isEmail('user..name@example.com'), false, 'double dot');
    assert.equal(v.isEmail('user @example.com'), false, 'space');
    assert.equal(v.isEmail('@example.com'), false, 'no local part');
    assert.equal(v.isEmail(''), false);
    assert.equal(v.isEmail(null), false);
    assert.equal(v.isEmail(`${'a'.repeat(250)}@b.com`), false, 'too long');
  });

  test('normalizes to lowercase and trims', () => {
    assert.equal(v.normalizeEmail('  AHMED@Example.COM '), 'ahmed@example.com');
    assert.equal(v.normalizeEmail(undefined), '');
  });
});

describe('Saudi mobile numbers', () => {
  const expected = '+966512345678';

  test('normalizes every accepted format to E.164', () => {
    for (const input of [
      '0512345678',
      '512345678',
      '+966512345678',
      '00966512345678',
      '966512345678',
      '05 1234 5678',
      '05-1234-5678',
      '(05) 1234 5678',
    ]) {
      assert.equal(v.normalizeSaudiMobile(input), expected, `failed on ${input}`);
    }
  });

  test('handles Arabic-Indic digits', () => {
    assert.equal(v.normalizeSaudiMobile('٠٥١٢٣٤٥٦٧٨'), expected);
  });

  test('rejects invalid numbers', () => {
    assert.equal(v.normalizeSaudiMobile('0412345678'), null, 'landline prefix');
    assert.equal(v.normalizeSaudiMobile('051234567'), null, 'too short');
    assert.equal(v.normalizeSaudiMobile('05123456789'), null, 'too long');
    assert.equal(v.normalizeSaudiMobile(''), null);
    assert.equal(v.normalizeSaudiMobile(null), null);
    assert.equal(v.isSaudiMobile('abc'), false);
  });
});

describe('commercial registration + VAT numbers', () => {
  test('CR must be exactly 10 digits', () => {
    assert.equal(v.isCRNumber('1010123456'), true);
    assert.equal(v.isCRNumber('101012345'), false, '9 digits');
    assert.equal(v.isCRNumber('10101234567'), false, '11 digits');
    assert.equal(v.isCRNumber('10101234ab'), false, 'letters');
  });

  test('VAT must be 15 digits starting and ending with 3', () => {
    assert.equal(v.isVatNumber('300012345678903'), true);
    assert.equal(v.isVatNumber('400012345678903'), false, 'wrong prefix');
    assert.equal(v.isVatNumber('300012345678901'), false, 'wrong suffix');
    assert.equal(v.isVatNumber('30001234567890'), false, '14 digits');
  });
});

describe('IBAN', () => {
  test('validates a real Saudi IBAN via mod-97', () => {
    assert.equal(v.isSaudiIBAN('SA0380000000608010167519'), true);
    assert.equal(v.isSaudiIBAN('SA03 8000 0000 6080 1016 7519'), true, 'spaces allowed');
    assert.equal(v.isSaudiIBAN('sa0380000000608010167519'), true, 'case insensitive');
  });

  test('rejects a corrupted checksum', () => {
    // Same IBAN with one digit changed — must fail mod-97.
    assert.equal(v.isSaudiIBAN('SA0380000000608010167518'), false);
  });

  test('rejects wrong length and wrong country', () => {
    assert.equal(v.isSaudiIBAN('SA038000000060801016751'), false, '23 chars');
    assert.equal(v.isSaudiIBAN('GB82WEST12345698765432'), false, 'not Saudi');
    assert.equal(v.isIBAN('GB82WEST12345698765432'), true, 'valid as generic IBAN');
  });
});

describe('password strength', () => {
  test('accepts a reasonable password', () => {
    const result = v.checkPassword('Binaa2026!x');
    assert.equal(result.ok, true, result.issues.join(' / '));
    assert.ok(result.score >= 3);
  });

  test('rejects short, letter-only, and digit-only passwords', () => {
    assert.equal(v.checkPassword('abc123').ok, false, 'too short');
    assert.equal(v.checkPassword('abcdefghij').ok, false, 'no digit');
    assert.equal(v.checkPassword('1234567890').ok, false, 'no letter');
    assert.equal(v.checkPassword('').ok, false);
    assert.equal(v.checkPassword(null).ok, false);
  });

  test('rejects common and repeated-character passwords', () => {
    assert.equal(v.checkPassword('password123').ok, false);
    assert.equal(v.checkPassword('aaaaaaaaaa').ok, false);
  });

  test('accepts Arabic letters as letters', () => {
    assert.equal(v.checkPassword('كلمةمرور2026').ok, true);
  });

  test('returns Arabic issue messages', () => {
    const { issues } = v.checkPassword('abc');
    assert.ok(issues.length > 0);
    assert.ok(/كلمة المرور/.test(issues[0]), 'message should be Arabic');
  });
});

describe('number parsing', () => {
  test('toNumber is strict', () => {
    assert.equal(v.toNumber('12.5'), 12.5);
    assert.equal(v.toNumber(42), 42);
    assert.equal(v.toNumber('12abc'), null);
    assert.equal(v.toNumber(''), null);
    assert.equal(v.toNumber('  '), null);
    assert.equal(v.toNumber(null), null);
    assert.equal(v.toNumber([]), null, 'empty array must not become 0');
    assert.equal(v.toNumber({}), null);
    assert.equal(v.toNumber(NaN), null);
    assert.equal(v.toNumber(Infinity), null);
  });

  test('positive / non-negative', () => {
    assert.equal(v.isPositiveNumber('0'), false);
    assert.equal(v.isPositiveNumber('0.01'), true);
    assert.equal(v.isNonNegativeNumber('0'), true);
    assert.equal(v.isNonNegativeNumber('-1'), false);
  });

  test('clamp keeps values inside bounds', () => {
    assert.equal(v.clamp(150, 0, 100), 100);
    assert.equal(v.clamp(-10, 0, 100), 0);
    assert.equal(v.clamp('50', 0, 100), 50);
    assert.equal(v.clamp('junk', 0, 100), 0, 'falls back to min');
  });
});

describe('ObjectId shape', () => {
  test('accepts 24 hex chars only', () => {
    assert.equal(v.isObjectId('507f1f77bcf86cd799439011'), true);
    assert.equal(v.isObjectId('507f1f77bcf86cd79943901'), false, '23 chars');
    assert.equal(v.isObjectId('507f1f77bcf86cd79943901z'), false, 'non-hex');
    assert.equal(v.isObjectId(''), false);
  });
});

describe('text safety', () => {
  test('escapeHtml neutralizes script injection', () => {
    const out = v.escapeHtml('<script>alert("x")</script>');
    assert.ok(!out.includes('<script>'));
    assert.equal(out, '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  });

  test('cleanText trims, collapses whitespace, and caps length', () => {
    assert.equal(v.cleanText('  hello   world  '), 'hello world');
    assert.equal(v.cleanText('a'.repeat(20), { max: 5 }), 'aaaaa');
    assert.equal(v.cleanText(null), '');
  });

  test('stripMongoOperators removes $ keys and dotted paths', () => {
    const dirty = {
      email: { $ne: null },
      name: 'أحمد',
      'a.b': 'dotted',
      nested: { $where: 'evil', keep: 1 },
      list: [{ $gt: 5 }, { ok: 2 }],
    };
    const clean = v.stripMongoOperators(dirty);

    assert.deepEqual(clean.email, {}, '$ne stripped');
    assert.equal(clean.name, 'أحمد');
    assert.equal('a.b' in clean, false, 'dotted path stripped');
    assert.deepEqual(clean.nested, { keep: 1 });
    assert.deepEqual(clean.list, [{}, { ok: 2 }]);
  });

  test('escapeRegex makes search input literal', () => {
    assert.equal(v.escapeRegex('a.b*c'), 'a\\.b\\*c');
    // Proves the escaped string cannot act as a wildcard.
    assert.equal(new RegExp(v.escapeRegex('a.c')).test('abc'), false);
    assert.equal(new RegExp(v.escapeRegex('a.c')).test('a.c'), true);
  });
});
