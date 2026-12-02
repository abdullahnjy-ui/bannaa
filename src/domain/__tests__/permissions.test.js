const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const perm = require('../permissions');
const { ROLES } = require('../constants');

const A = perm.ACTIONS;

const admin = { _id: 'admin1', role: ROLES.ADMIN };
const owner = { _id: 'u1', role: ROLES.USER };
const stranger = { _id: 'u2', role: ROLES.USER };

describe('id helpers', () => {
  test('idOf accepts strings, documents and ObjectId-likes', () => {
    assert.equal(perm.idOf('abc'), 'abc');
    assert.equal(perm.idOf({ _id: 'abc' }), 'abc');
    assert.equal(perm.idOf({ toHexString: () => 'deadbeef' }), 'deadbeef');
    assert.equal(perm.idOf(null), null);
    assert.equal(perm.idOf({}), null, 'a bare object is not an id');
  });

  test('sameId compares across representations', () => {
    assert.equal(perm.sameId('abc', { _id: 'abc' }), true);
    assert.equal(perm.sameId('abc', 'abd'), false);
    assert.equal(perm.sameId(null, null), false, 'two unknowns are not equal');
  });
});

describe('admin', () => {
  test('may do anything, including unknown actions', () => {
    assert.equal(perm.can(admin, A.APP_DELETE), true);
    assert.equal(perm.can(admin, A.ADMIN_USERS), true);
    assert.equal(perm.can(admin, 'some:future:action'), true);
  });

  test('is not blocked by ownership', () => {
    assert.equal(perm.can(admin, A.APP_DELETE, { owner: 'someone-else' }), true);
  });
});

describe('role layer', () => {
  test('a user may manage their own apps and subscription', () => {
    assert.equal(perm.can(owner, A.APP_CREATE), true);
    assert.equal(perm.can(owner, A.APP_DEPLOY), true);
    assert.equal(perm.can(owner, A.SUBSCRIPTION_REQUEST), true);
    assert.equal(perm.can(owner, A.PROFILE_MANAGE), true);
  });

  test('a user never reaches admin actions', () => {
    for (const action of [A.ADMIN_USERS, A.ADMIN_SUBSCRIPTIONS, A.ADMIN_PLANS, A.ADMIN_AUDIT]) {
      assert.equal(perm.can(owner, action), false, `${action} must be admin-only`);
    }
  });

  test('rejects missing users, bad actions and invented roles', () => {
    assert.equal(perm.can(null, A.APP_READ), false);
    assert.equal(perm.can(owner, null), false);
    assert.equal(perm.can({ _id: 'x', role: 'superuser' }, A.APP_READ), false);
  });
});

describe('ownership layer', () => {
  test('the owner may update, deploy and delete their app', () => {
    const app = { _id: 'a1', owner: 'u1' };
    assert.equal(perm.can(owner, A.APP_UPDATE, app), true);
    assert.equal(perm.can(owner, A.APP_DEPLOY, app), true);
    assert.equal(perm.can(owner, A.APP_DELETE, app), true);
  });

  test("a stranger may not touch someone else's app", () => {
    const app = { _id: 'a1', owner: 'u1' };
    assert.equal(perm.can(stranger, A.APP_UPDATE, app), false);
    assert.equal(perm.can(stranger, A.APP_DEPLOY, app), false);
    assert.equal(perm.can(stranger, A.APP_DELETE, app), false);
  });

  test('recognises every owner field name', () => {
    for (const field of perm.OWNER_FIELDS) {
      assert.equal(
        perm.can(owner, A.APP_UPDATE, { [field]: 'u1' }),
        true,
        `ownership via "${field}" should be recognised`
      );
    }
  });

  test('matches a populated owner document', () => {
    assert.equal(perm.can(owner, A.APP_UPDATE, { owner: { _id: 'u1', name: 'أحمد' } }), true);
  });

  test('an app with no owner field is not owned by anyone', () => {
    assert.equal(perm.can(owner, A.APP_UPDATE, { _id: 'a1' }), false);
  });

  test('reading is not ownership-scoped (lists are filtered by query instead)', () => {
    assert.equal(perm.can(owner, A.APP_READ, { owner: 'u2' }), true);
  });

  test('without a resource, an owner-scoped action is optimistically allowed', () => {
    // The route re-checks once the document is loaded; this lets the UI
    // decide whether to render a button at all.
    assert.equal(perm.can(owner, A.APP_UPDATE), true);
  });
});

describe('role action listing', () => {
  test('admin gets every action', () => {
    assert.equal(perm.actionsForRole(ROLES.ADMIN).length, Object.values(A).length);
  });

  test('a user gets their own subset', () => {
    const actions = perm.actionsForRole(ROLES.USER);
    assert.ok(actions.includes(A.APP_CREATE));
    assert.ok(!actions.includes(A.ADMIN_USERS));
  });

  test('an unknown role gets nothing', () => {
    assert.deepEqual(perm.actionsForRole('nope'), []);
  });
});

describe('visibility filter', () => {
  test('admin sees everything', () => {
    assert.deepEqual(perm.visibilityFilter(admin), {});
  });

  test('a user is scoped to what they own', () => {
    assert.deepEqual(perm.visibilityFilter(owner), { owner: 'u1' });
  });

  test('the owner field name is configurable', () => {
    assert.deepEqual(perm.visibilityFilter(owner, { ownerField: 'user' }), { user: 'u1' });
  });

  test('a user without an id matches nothing', () => {
    assert.deepEqual(perm.visibilityFilter({ role: ROLES.USER }), { _id: null });
  });
});

describe('denial messages', () => {
  test('explains a role-level denial', () => {
    assert.match(perm.denialMessage(owner, A.ADMIN_USERS), /نوع حسابك/);
  });

  test('explains an ownership-level denial', () => {
    assert.match(perm.denialMessage(owner, A.APP_DELETE), /مالكه/);
  });

  test('asks an anonymous visitor to sign in', () => {
    assert.match(perm.denialMessage(null, A.APP_READ), /تسجيل الدخول/);
  });
});
