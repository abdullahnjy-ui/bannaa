const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { validateObject, passwordRule } = require('../schema');

describe('required fields', () => {
  const rules = {
    nameAr: { type: 'string', required: true, labelAr: 'اسم المشروع' },
    note: { type: 'string' },
  };

  test('accepts a valid body', () => {
    const result = validateObject({ nameAr: 'فيلا سكنية', note: 'ملاحظة' }, rules);
    assert.equal(result.valid, true);
    assert.deepEqual(result.data, { nameAr: 'فيلا سكنية', note: 'ملاحظة' });
  });

  test('reports a missing required field by name, in Arabic', () => {
    const result = validateObject({}, rules);
    assert.equal(result.valid, false);
    assert.equal(result.errors.nameAr, 'اسم المشروع مطلوب.');
  });

  test('treats an empty string as missing', () => {
    assert.equal(validateObject({ nameAr: '   ' }, rules).valid, false);
  });

  test('partial mode ignores required (for PATCH)', () => {
    const result = validateObject({ note: 'x' }, rules, { partial: true });
    assert.equal(result.valid, true);
    assert.equal('nameAr' in result.data, false);
  });
});

describe('mass-assignment protection', () => {
  const rules = { nameAr: { type: 'string', required: true } };

  test('strips fields that are not in the rules', () => {
    const result = validateObject(
      { nameAr: 'مشروع', role: 'admin', isVerified: true, _id: 'x' },
      rules
    );
    assert.equal(result.valid, true);
    assert.deepEqual(result.data, { nameAr: 'مشروع' }, 'privilege fields dropped');
  });

  test('strips Mongo operators from the input', () => {
    const result = validateObject({ nameAr: 'مشروع', $set: { role: 'admin' } }, rules);
    assert.equal('$set' in result.data, false);
  });

  test('keeps unknown fields only when explicitly told to', () => {
    const result = validateObject({ nameAr: 'م', extra: 1 }, rules, { stripUnknown: false });
    assert.equal(result.data.extra, 1);
  });
});

describe('strings', () => {
  test('enforces min and max length', () => {
    const rules = { code: { type: 'string', min: 3, max: 5, labelAr: 'الرمز' } };
    assert.match(validateObject({ code: 'ab' }, rules).errors.code, /3 أحرف على الأقل/);
    assert.match(validateObject({ code: 'abcdef' }, rules).errors.code, /5 حرفاً/);
    assert.equal(validateObject({ code: 'abcd' }, rules).valid, true);
  });

  test('trims by default and can lowercase', () => {
    const rules = { a: { type: 'string' }, b: { type: 'string', lowercase: true } };
    const result = validateObject({ a: '  x  ', b: 'ABC' }, rules);
    assert.equal(result.data.a, 'x');
    assert.equal(result.data.b, 'abc');
  });

  test('honours a pattern with a custom message', () => {
    const rules = {
      code: {
        type: 'string',
        pattern: /^[A-Z]{3}$/,
        patternMessageAr: 'الرمز يجب أن يكون 3 أحرف كبيرة.',
      },
    };
    assert.equal(validateObject({ code: 'abc' }, rules).errors.code, 'الرمز يجب أن يكون 3 أحرف كبيرة.');
    assert.equal(validateObject({ code: 'ABC' }, rules).valid, true);
  });
});

describe('numbers', () => {
  const rules = { area: { type: 'number', min: 0, max: 10000, labelAr: 'المساحة' } };

  test('coerces numeric strings', () => {
    assert.equal(validateObject({ area: '250.5' }, rules).data.area, 250.5);
  });

  test('rejects non-numeric input', () => {
    assert.match(validateObject({ area: 'كبيرة' }, rules).errors.area, /رقماً/);
    assert.equal(validateObject({ area: [] }, rules).valid, false, 'empty array must not pass as 0');
  });

  test('enforces bounds', () => {
    assert.match(validateObject({ area: -1 }, rules).errors.area, /ألا يقل عن 0/);
    assert.match(validateObject({ area: 99999 }, rules).errors.area, /ألا يزيد عن 10000/);
  });

  test('integer rejects decimals', () => {
    const intRules = { floors: { type: 'integer' } };
    assert.equal(validateObject({ floors: 3 }, intRules).valid, true);
    assert.match(validateObject({ floors: 2.5 }, intRules).errors.floors, /بدون كسور/);
  });
});

describe('booleans', () => {
  const rules = { flag: { type: 'boolean' } };

  test('accepts real booleans and common string forms', () => {
    assert.equal(validateObject({ flag: true }, rules).data.flag, true);
    assert.equal(validateObject({ flag: 'true' }, rules).data.flag, true);
    assert.equal(validateObject({ flag: '0' }, rules).data.flag, false);
    assert.equal(validateObject({ flag: 1 }, rules).data.flag, true);
  });

  test('rejects anything else', () => {
    assert.equal(validateObject({ flag: 'maybe' }, rules).valid, false);
  });
});

describe('dates', () => {
  test('parses into a Date object', () => {
    const result = validateObject({ d: '2026-06-15' }, { d: { type: 'date' } });
    assert.ok(result.data.d instanceof Date);
    assert.equal(result.data.d.toISOString().slice(0, 10), '2026-06-15');
  });

  test('rejects an unparseable date', () => {
    assert.equal(validateObject({ d: 'غداً' }, { d: { type: 'date' } }).valid, false);
  });

  test('enforces future and past', () => {
    const past = '2020-01-01';
    const future = '2090-01-01';
    assert.equal(validateObject({ d: past }, { d: { type: 'date', future: true } }).valid, false);
    assert.equal(validateObject({ d: future }, { d: { type: 'date', future: true } }).valid, true);
    assert.equal(validateObject({ d: future }, { d: { type: 'date', past: true } }).valid, false);
  });
});

describe('email, phone, objectId', () => {
  test('email is validated and normalized', () => {
    const rules = { email: { type: 'email', required: true } };
    assert.equal(validateObject({ email: ' AHMED@Example.COM ' }, rules).data.email, 'ahmed@example.com');
    assert.equal(validateObject({ email: 'bad@' }, rules).valid, false);
  });

  test('phone is normalized to E.164', () => {
    const rules = { phone: { type: 'phone' } };
    assert.equal(validateObject({ phone: '0512345678' }, rules).data.phone, '+966512345678');
    assert.match(validateObject({ phone: '123' }, rules).errors.phone, /05XXXXXXXX/);
  });

  test('objectId shape is checked before hitting the database', () => {
    const rules = { id: { type: 'objectId' } };
    assert.equal(validateObject({ id: '507f1f77bcf86cd799439011' }, rules).valid, true);
    assert.equal(validateObject({ id: 'abc' }, rules).valid, false);
  });
});

describe('enums', () => {
  const rules = {
    status: { type: 'enum', values: ['draft', 'open'], labelAr: 'الحالة' },
  };

  test('accepts an allowed value', () => {
    assert.equal(validateObject({ status: 'open' }, rules).valid, true);
  });

  test('lists the allowed values in the error', () => {
    const error = validateObject({ status: 'bogus' }, rules).errors.status;
    assert.match(error, /draft/);
    assert.match(error, /open/);
  });
});

describe('arrays', () => {
  test('validates every item against `of`', () => {
    const rules = { tags: { type: 'array', of: 'string', max: 3 } };
    assert.deepEqual(validateObject({ tags: ['a', 'b'] }, rules).data.tags, ['a', 'b']);
    assert.equal(validateObject({ tags: ['a', 'b', 'c', 'd'] }, rules).valid, false);
    assert.equal(validateObject({ tags: 'not-an-array' }, rules).valid, false);
  });

  test('coerces item types', () => {
    const rules = { nums: { type: 'array', of: 'number' } };
    assert.deepEqual(validateObject({ nums: ['1', '2'] }, rules).data.nums, [1, 2]);
  });

  test('reports which item failed', () => {
    const rules = { ids: { type: 'array', of: 'objectId', labelAr: 'المعرّفات' } };
    const error = validateObject({ ids: ['507f1f77bcf86cd799439011', 'bad'] }, rules).errors.ids;
    assert.match(error, /العنصر 2/);
  });
});

describe('nested objects', () => {
  test('validates against a shape', () => {
    const rules = {
      location: {
        type: 'object',
        shape: {
          lat: { type: 'number', min: -90, max: 90 },
          lng: { type: 'number', min: -180, max: 180 },
        },
      },
    };

    const ok = validateObject({ location: { lat: 24.7, lng: 46.7 } }, rules);
    assert.equal(ok.valid, true);
    assert.deepEqual(ok.data.location, { lat: 24.7, lng: 46.7 });

    const bad = validateObject({ location: { lat: 200, lng: 46.7 } }, rules);
    assert.equal(bad.valid, false);
  });

  test('strips unknown keys inside the shape too', () => {
    const rules = { meta: { type: 'object', shape: { a: { type: 'string' } } } };
    const result = validateObject({ meta: { a: 'x', evil: 'y' } }, rules);
    assert.deepEqual(result.data.meta, { a: 'x' });
  });
});

describe('defaults and nullable', () => {
  test('applies a static default', () => {
    const rules = { status: { type: 'string', default: 'draft' } };
    assert.equal(validateObject({}, rules).data.status, 'draft');
  });

  test('applies a function default', () => {
    const rules = { when: { type: 'date', default: () => new Date('2026-01-01') } };
    assert.equal(validateObject({}, rules).data.when.getFullYear(), 2026);
  });

  test('a provided value beats the default', () => {
    const rules = { status: { type: 'string', default: 'draft' } };
    assert.equal(validateObject({ status: 'open' }, rules).data.status, 'open');
  });

  test('nullable lets a field be explicitly cleared', () => {
    const rules = { phone: { type: 'phone', nullable: true } };
    const result = validateObject({ phone: null }, rules);
    assert.equal(result.valid, true);
    assert.equal(result.data.phone, null);
  });
});

describe('custom rules', () => {
  test('a custom function can reject with its own message', () => {
    const rules = {
      amount: {
        type: 'number',
        custom: (value) => (value % 50 === 0 ? true : 'المبلغ يجب أن يكون من مضاعفات 50.'),
      },
    };
    assert.equal(validateObject({ amount: 100 }, rules).valid, true);
    assert.equal(validateObject({ amount: 70 }, rules).errors.amount, 'المبلغ يجب أن يكون من مضاعفات 50.');
  });

  test('a custom rule can read sibling fields', () => {
    const rules = {
      min: { type: 'number' },
      max: {
        type: 'number',
        custom: (value, all) =>
          all.min === undefined || value >= Number(all.min)
            ? true
            : 'الحد الأعلى يجب أن يكون أكبر من الحد الأدنى.',
      },
    };
    assert.equal(validateObject({ min: 10, max: 20 }, rules).valid, true);
    assert.equal(validateObject({ min: 30, max: 20 }, rules).valid, false);
  });

  test('the shared password rule enforces strength', () => {
    const rules = { password: passwordRule };
    assert.equal(validateObject({ password: 'Binaa2026x' }, rules).valid, true);
    assert.equal(validateObject({ password: 'abc' }, rules).valid, false);
    assert.match(validateObject({ password: 'password123' }, rules).errors.password, /شائعة/);
  });

  test('does not trim the password', () => {
    const rules = { password: passwordRule };
    assert.equal(validateObject({ password: ' pass word 12 ' }, rules).data.password, ' pass word 12 ');
  });
});

describe('error accumulation', () => {
  test('reports every bad field at once, not just the first', () => {
    const rules = {
      nameAr: { type: 'string', required: true },
      email: { type: 'email', required: true },
      area: { type: 'number', min: 0 },
    };
    const result = validateObject({ email: 'bad', area: -5 }, rules);
    assert.equal(result.valid, false);
    assert.equal(Object.keys(result.errors).length, 3);
  });

  test('survives a non-object input', () => {
    for (const input of [null, undefined, 'string', 42, []]) {
      const result = validateObject(input, { a: { type: 'string', required: true } });
      assert.equal(result.valid, false, `input ${JSON.stringify(input)}`);
    }
  });
});
