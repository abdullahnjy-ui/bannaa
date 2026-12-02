const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const s = require('../subscription');
const { SUBSCRIPTION_STATUS, UNLIMITED } = require('../constants');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-06-15T12:00:00Z');

function at(offsetDays) {
  return new Date(NOW.getTime() + offsetDays * DAY);
}

describe('date arithmetic', () => {
  test('computeEndDate adds the plan duration', () => {
    const end = s.computeEndDate('2026-01-01T00:00:00Z', 30);
    assert.equal(end.toISOString().slice(0, 10), '2026-01-31');
  });

  test('a non-positive duration means open-ended', () => {
    assert.equal(s.computeEndDate('2026-01-01T00:00:00Z', 0), null);
    assert.equal(s.computeEndDate('2026-01-01T00:00:00Z', -5), null);
    assert.equal(s.computeEndDate('2026-01-01T00:00:00Z', null), null);
  });

  test('invalid start dates yield null, not Invalid Date', () => {
    assert.equal(s.computeEndDate('not-a-date', 30), null);
    assert.equal(s.computeEndDate(null, 30), null);
  });

  test('addDays does not mutate its input', () => {
    const original = new Date('2026-01-01T00:00:00Z');
    const copy = original.getTime();
    s.addDays(original, 10);
    assert.equal(original.getTime(), copy);
  });

  test('daysUntil rounds up and goes negative for the past', () => {
    assert.equal(s.daysUntil(at(10), NOW), 10);
    assert.equal(s.daysUntil(at(-3), NOW), -3);
    assert.equal(s.daysUntil(NOW, NOW), 0);
  });
});

describe('plan limits', () => {
  test('-1 means unlimited', () => {
    const check = s.checkLimit({ limit: UNLIMITED, current: 9999 });
    assert.equal(check.allowed, true);
    assert.equal(check.isUnlimited, true);
    assert.equal(check.remaining, Infinity);
  });

  test('allows creation below the limit', () => {
    const check = s.checkLimit({ limit: 5, current: 3 });
    assert.equal(check.allowed, true);
    assert.equal(check.remaining, 2);
    assert.equal(check.message, '');
  });

  test('blocks creation at the limit, with an Arabic message', () => {
    const check = s.checkLimit({ limit: 5, current: 5, resourceLabelAr: 'المشاريع' });
    assert.equal(check.allowed, false);
    assert.equal(check.remaining, 0);
    assert.match(check.message, /الحد الأقصى/);
    assert.match(check.message, /المشاريع/);
  });

  test('a user already over the limit stays blocked and remaining never goes negative', () => {
    const check = s.checkLimit({ limit: 5, current: 12 });
    assert.equal(check.allowed, false);
    assert.equal(check.remaining, 0);
  });

  test('a zero or missing limit blocks everything', () => {
    assert.equal(s.checkLimit({ limit: 0, current: 0 }).allowed, false);
    assert.equal(s.checkLimit({ limit: 'junk', current: 0 }).allowed, false);
  });

  test('describeUsage reports percentages and exceeded flags', () => {
    const usage = s.describeUsage(
      { apps: 10, aiCallsPerMonth: UNLIMITED, teamMembers: 2 },
      { apps: 5, aiCallsPerMonth: 400, teamMembers: 3 }
    );

    const apps = usage.find((u) => u.key === 'apps');
    assert.equal(apps.percentUsed, 50);
    assert.equal(apps.exceeded, false);

    const aiCalls = usage.find((u) => u.key === 'aiCallsPerMonth');
    assert.equal(aiCalls.isUnlimited, true);
    assert.equal(aiCalls.percentUsed, 0);

    const team = usage.find((u) => u.key === 'teamMembers');
    assert.equal(team.exceeded, true, '3 used against a limit of 2');
    assert.equal(team.percentUsed, 100, 'capped at 100');
  });

  test('describeUsage excludes promptChars — it is a cap, not a meter', () => {
    const usage = s.describeUsage({ promptChars: 5000, apps: 3 }, { apps: 1 });
    assert.equal(
      usage.some((u) => u.key === 'promptChars'),
      false,
      'showing "0 / 5000" as a usage bar would be meaningless'
    );
    assert.ok(usage.some((u) => u.key === 'apps'));
  });
});

describe('access evaluation', () => {
  test('no subscription denies access', () => {
    const result = s.evaluateAccess({ subscription: null, now: NOW });
    assert.equal(result.allowed, false);
    assert.equal(result.state, s.STATE.NO_SUBSCRIPTION);
    assert.match(result.message, /لا يوجد اشتراك/);
  });

  test('pending denies access and says it is under review', () => {
    const result = s.evaluateAccess({
      subscription: { status: SUBSCRIPTION_STATUS.PENDING },
      now: NOW,
    });
    assert.equal(result.allowed, false);
    assert.equal(result.state, s.STATE.PENDING);
    assert.match(result.message, /قيد المراجعة/);
  });

  test('rejected and cancelled deny access with distinct states', () => {
    assert.equal(
      s.evaluateAccess({ subscription: { status: SUBSCRIPTION_STATUS.REJECTED }, now: NOW }).state,
      s.STATE.REJECTED
    );
    assert.equal(
      s.evaluateAccess({ subscription: { status: SUBSCRIPTION_STATUS.CANCELLED }, now: NOW }).state,
      s.STATE.CANCELLED
    );
  });

  test('an active subscription inside its period allows access', () => {
    const result = s.evaluateAccess({
      subscription: {
        status: SUBSCRIPTION_STATUS.ACTIVE,
        startsAt: at(-10),
        endsAt: at(20),
      },
      now: NOW,
    });
    assert.equal(result.allowed, true);
    assert.equal(result.state, s.STATE.ACTIVE);
    assert.equal(result.daysRemaining, 20);
    assert.equal(result.message, '');
  });

  test('an open-ended active subscription allows access forever', () => {
    const result = s.evaluateAccess({
      subscription: { status: SUBSCRIPTION_STATUS.ACTIVE, startsAt: at(-500), endsAt: null },
      now: NOW,
    });
    assert.equal(result.allowed, true);
    assert.equal(result.state, s.STATE.ACTIVE);
    assert.equal(result.daysRemaining, null);
  });

  test('a future start date is treated as pending', () => {
    const result = s.evaluateAccess({
      subscription: { status: SUBSCRIPTION_STATUS.ACTIVE, startsAt: at(5), endsAt: at(35) },
      now: NOW,
    });
    assert.equal(result.allowed, false);
    assert.equal(result.state, s.STATE.PENDING);
  });

  test('inside the grace window access continues, with a warning', () => {
    const result = s.evaluateAccess({
      subscription: { status: SUBSCRIPTION_STATUS.ACTIVE, startsAt: at(-40), endsAt: at(-1) },
      now: NOW,
      graceDays: 3,
    });
    assert.equal(result.allowed, true, 'grace keeps the user working');
    assert.equal(result.state, s.STATE.GRACE);
    assert.equal(result.inGrace, true);
    assert.match(result.message, /مهلة سماح/);
  });

  test('past the grace window access is cut', () => {
    const result = s.evaluateAccess({
      subscription: { status: SUBSCRIPTION_STATUS.ACTIVE, startsAt: at(-40), endsAt: at(-5) },
      now: NOW,
      graceDays: 3,
    });
    assert.equal(result.allowed, false);
    assert.equal(result.state, s.STATE.EXPIRED);
    assert.match(result.message, /انتهت صلاحية اشتراكك/);
  });

  test('with no grace configured, expiry is immediate', () => {
    const result = s.evaluateAccess({
      subscription: { status: SUBSCRIPTION_STATUS.ACTIVE, endsAt: at(-0.5) },
      now: NOW,
      graceDays: 0,
    });
    assert.equal(result.allowed, false);
    assert.equal(result.state, s.STATE.EXPIRED);
  });

  test('the boundary moment itself still counts as active', () => {
    const endsAt = new Date(NOW.getTime());
    const result = s.evaluateAccess({
      subscription: { status: SUBSCRIPTION_STATUS.ACTIVE, endsAt },
      now: NOW,
    });
    assert.equal(result.allowed, true, 'expiry is inclusive of the final instant');
  });
});

describe('expiry warnings', () => {
  test('flags a subscription ending within the window', () => {
    const sub = { status: SUBSCRIPTION_STATUS.ACTIVE, endsAt: at(3) };
    assert.equal(s.isExpiringSoon(sub, { now: NOW, withinDays: 7 }), true);
  });

  test('does not flag one ending later', () => {
    const sub = { status: SUBSCRIPTION_STATUS.ACTIVE, endsAt: at(30) };
    assert.equal(s.isExpiringSoon(sub, { now: NOW, withinDays: 7 }), false);
  });

  test('does not flag already-expired or non-active subscriptions', () => {
    assert.equal(
      s.isExpiringSoon({ status: SUBSCRIPTION_STATUS.ACTIVE, endsAt: at(-1) }, { now: NOW }),
      false
    );
    assert.equal(
      s.isExpiringSoon({ status: SUBSCRIPTION_STATUS.PENDING, endsAt: at(2) }, { now: NOW }),
      false
    );
    assert.equal(s.isExpiringSoon(null, { now: NOW }), false);
  });
});

describe('activation', () => {
  test('builds the fields an admin approval should persist', () => {
    const activation = s.buildActivation({
      plan: { durationDays: 30 },
      now: NOW,
      adminId: 'admin1',
      note: 'تحويل بنكي مُستلم',
    });

    assert.equal(activation.status, SUBSCRIPTION_STATUS.ACTIVE);
    assert.equal(activation.startsAt.getTime(), NOW.getTime());
    assert.equal(activation.endsAt.getTime(), at(30).getTime());
    assert.equal(activation.activatedBy, 'admin1');
    assert.equal(activation.activationNote, 'تحويل بنكي مُستلم');
  });

  test('a lifetime plan gets no end date', () => {
    const activation = s.buildActivation({ plan: { durationDays: 0 }, now: NOW });
    assert.equal(activation.endsAt, null);
  });

  test('the resulting subscription immediately grants access', () => {
    const activation = s.buildActivation({ plan: { durationDays: 30 }, now: NOW });
    const access = s.evaluateAccess({ subscription: activation, now: NOW });
    assert.equal(access.allowed, true, 'activation and evaluation agree');
  });
});

describe('status transitions', () => {
  test('allows the legitimate moves', () => {
    assert.equal(s.canTransition('pending', 'active'), true);
    assert.equal(s.canTransition('pending', 'rejected'), true);
    assert.equal(s.canTransition('active', 'cancelled'), true);
    assert.equal(s.canTransition('expired', 'active'), true, 'renewal');
  });

  test('blocks the illegitimate ones', () => {
    assert.equal(s.canTransition('active', 'pending'), false);
    assert.equal(s.canTransition('rejected', 'active'), false);
    assert.equal(s.canTransition('nonsense', 'active'), false);
  });
});
