const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const usage = require('../usage');
const { COUNTED_LIMITS } = require('../constants');

beforeEach(() => usage.reset());

describe('registration', () => {
  test('registers counters and reports them', () => {
    const keys = usage.register({ apps: () => 3 });
    assert.ok(keys.includes('apps'));
    assert.equal(usage.has('apps'), true);
  });

  test('merges across multiple calls', () => {
    usage.register({ apps: () => 1 });
    usage.register({ aiCallsPerMonth: () => 2 });
    assert.equal(usage.has('apps'), true);
    assert.equal(usage.has('aiCallsPerMonth'), true);
  });

  test('rejects a non-function counter loudly', () => {
    assert.throws(() => usage.register({ apps: 5 }), /يجب أن يكون دالة/);
  });

  test('rejects a non-object argument', () => {
    assert.throws(() => usage.register(null), /يحتاج كائناً/);
    assert.throws(() => usage.register('apps'), /يحتاج كائناً/);
  });
});

describe('missing counters', () => {
  test('lists every counted limit when nothing is registered', () => {
    assert.deepEqual(usage.missing(), [...COUNTED_LIMITS]);
  });

  test('shrinks as counters are registered', () => {
    usage.register({ apps: () => 0 });
    assert.ok(!usage.missing().includes('apps'));
    assert.equal(usage.missing().length, COUNTED_LIMITS.length - 1);
  });

  test('is empty once all are registered', () => {
    usage.register(Object.fromEntries(COUNTED_LIMITS.map((k) => [k, () => 0])));
    assert.deepEqual(usage.missing(), []);
  });
});

describe('counting', () => {
  test('returns the registered count', async () => {
    usage.register({ apps: () => 7 });
    assert.equal(await usage.count('apps', 'u1'), 7);
  });

  test('awaits an async counter', async () => {
    usage.register({ apps: async () => 4 });
    assert.equal(await usage.count('apps', 'u1'), 4);
  });

  test('passes the user id through', async () => {
    let seen = null;
    usage.register({ apps: (userId) => { seen = userId; return 1; } });
    await usage.count('apps', 'user-42');
    assert.equal(seen, 'user-42');
  });

  test('an unregistered dimension counts as zero, not an error', async () => {
    assert.equal(await usage.count('apps', 'u1'), 0);
  });

  test('a throwing counter degrades to zero instead of breaking the request', async () => {
    usage.register({ apps: () => { throw new Error('db down'); } });
    assert.equal(await usage.count('apps', 'u1'), 0);
  });

  test('a rejected promise degrades to zero', async () => {
    usage.register({ apps: async () => { throw new Error('timeout'); } });
    assert.equal(await usage.count('apps', 'u1'), 0);
  });

  test('sanitizes nonsense return values', async () => {
    usage.register({ apps: () => -5 });
    assert.equal(await usage.count('apps', 'u1'), 0, 'negative becomes 0');

    usage.reset();
    usage.register({ apps: () => 3.7 });
    assert.equal(await usage.count('apps', 'u1'), 3, 'floored');

    usage.reset();
    usage.register({ apps: () => NaN });
    assert.equal(await usage.count('apps', 'u1'), 0);

    usage.reset();
    usage.register({ apps: () => 'many' });
    assert.equal(await usage.count('apps', 'u1'), 0);

    usage.reset();
    usage.register({ apps: () => null });
    assert.equal(await usage.count('apps', 'u1'), 0);
  });
});

describe('countAll', () => {
  test('returns every counted dimension', async () => {
    usage.register({ apps: () => 2, aiCallsPerMonth: () => 50 });
    const all = await usage.countAll('u1');

    assert.deepEqual(Object.keys(all).sort(), [...COUNTED_LIMITS].sort());
    assert.equal(all.apps, 2);
    assert.equal(all.aiCallsPerMonth, 50);
    assert.equal(all.deploymentsPerMonth, 0, 'unregistered reads as zero');
  });

  test('one broken counter does not take down the rest', async () => {
    usage.register({
      apps: () => 2,
      aiCallsPerMonth: () => { throw new Error('boom'); },
    });
    const all = await usage.countAll('u1');
    assert.equal(all.apps, 2);
    assert.equal(all.aiCallsPerMonth, 0);
  });
});

describe('month and day boundaries', () => {
  test('startOfMonth is midnight UTC on the first', () => {
    const d = usage.startOfMonth(new Date('2026-06-15T13:45:00Z'));
    assert.equal(d.toISOString(), '2026-06-01T00:00:00.000Z');
  });

  test('startOfDay is midnight UTC today', () => {
    const d = usage.startOfDay(new Date('2026-06-15T13:45:00Z'));
    assert.equal(d.toISOString(), '2026-06-15T00:00:00.000Z');
  });

  test('handles a year boundary', () => {
    assert.equal(
      usage.startOfMonth(new Date('2027-01-03T05:00:00Z')).toISOString(),
      '2027-01-01T00:00:00.000Z'
    );
  });
});
