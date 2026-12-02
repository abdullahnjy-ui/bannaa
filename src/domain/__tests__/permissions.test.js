const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const perm = require('../permissions');
const { ROLES } = require('../constants');

const A = perm.ACTIONS;

const admin = { _id: 'admin1', role: ROLES.ADMIN };
const client = { _id: 'u1', role: ROLES.CLIENT };
const otherClient = { _id: 'u2', role: ROLES.CLIENT };
const contractor = { _id: 'c1', role: ROLES.CONTRACTOR };
const otherContractor = { _id: 'c2', role: ROLES.CONTRACTOR };
const engineer = { _id: 'e1', role: ROLES.ENGINEER };
const supplier = { _id: 's1', role: ROLES.SUPPLIER };

describe('id helpers', () => {
  test('idOf accepts strings, documents and ObjectId-likes', () => {
    assert.equal(perm.idOf('abc'), 'abc');
    assert.equal(perm.idOf({ _id: 'abc' }), 'abc');
    assert.equal(perm.idOf({ _id: { toString: () => 'abc' } }), 'abc');
    assert.equal(perm.idOf({ toHexString: () => 'deadbeef' }), 'deadbeef');
    assert.equal(perm.idOf(null), null);
    assert.equal(perm.idOf(undefined), null);
    assert.equal(perm.idOf({}), null, 'a bare object is not an id');
  });

  test('sameId compares across representations', () => {
    assert.equal(perm.sameId('abc', { _id: 'abc' }), true);
    assert.equal(perm.sameId('abc', 'abd'), false);
    assert.equal(perm.sameId(null, null), false, 'two unknowns are not equal');
    assert.equal(perm.sameId(undefined, 'abc'), false);
  });
});

describe('admin', () => {
  test('may do anything, including unknown actions', () => {
    assert.equal(perm.can(admin, A.PROJECT_DELETE), true);
    assert.equal(perm.can(admin, A.ADMIN_USERS), true);
    assert.equal(perm.can(admin, 'some:future:action'), true);
  });

  test('is not blocked by ownership', () => {
    assert.equal(perm.can(admin, A.PROJECT_DELETE, { owner: 'someone-else' }), true);
  });
});

describe('role layer', () => {
  test('a client may create projects and tenders', () => {
    assert.equal(perm.can(client, A.PROJECT_CREATE), true);
    assert.equal(perm.can(client, A.TENDER_CREATE), true);
  });

  test('a contractor may bid but not create projects or tenders', () => {
    assert.equal(perm.can(contractor, A.BID_CREATE), true);
    assert.equal(perm.can(contractor, A.PROJECT_CREATE), false);
    assert.equal(perm.can(contractor, A.TENDER_CREATE), false);
  });

  test('a client may not submit bids on its own tenders', () => {
    assert.equal(perm.can(client, A.BID_CREATE), false);
  });

  test('a supplier manages materials but touches nothing else', () => {
    assert.equal(perm.can(supplier, A.MATERIAL_MANAGE), true);
    assert.equal(perm.can(supplier, A.PO_CONFIRM), true);
    assert.equal(perm.can(supplier, A.PROJECT_CREATE), false);
    assert.equal(perm.can(supplier, A.TENDER_READ), false);
  });

  test('no role except admin reaches admin actions', () => {
    for (const user of [client, contractor, engineer, supplier]) {
      assert.equal(perm.can(user, A.ADMIN_USERS), false, `${user.role} must not manage users`);
      assert.equal(perm.can(user, A.ADMIN_SUBSCRIPTIONS), false);
    }
  });

  test('rejects missing users and malformed actions', () => {
    assert.equal(perm.can(null, A.PROJECT_READ), false);
    assert.equal(perm.can(undefined, A.PROJECT_READ), false);
    assert.equal(perm.can(client, null), false);
    assert.equal(perm.can({ _id: 'x', role: 'invented_role' }, A.PROJECT_READ), false);
  });
});

describe('ownership layer', () => {
  test('an owner may update and delete their own project', () => {
    const project = { _id: 'p1', owner: 'u1' };
    assert.equal(perm.can(client, A.PROJECT_UPDATE, project), true);
    assert.equal(perm.can(client, A.PROJECT_DELETE, project), true);
  });

  test("a stranger may not touch someone else's project", () => {
    const project = { _id: 'p1', owner: 'u1' };
    assert.equal(perm.can(otherClient, A.PROJECT_UPDATE, project), false);
    assert.equal(perm.can(otherClient, A.PROJECT_DELETE, project), false);
  });

  test('an assigned engineer may update the project they supervise', () => {
    // Regression test: `engineer` is not an owner field, so this only works
    // because membership is checked against the resource itself.
    const project = { _id: 'p1', owner: 'u1', engineer: 'e1' };
    assert.equal(perm.can(engineer, A.PROJECT_UPDATE, project), true);
  });

  test('a team member may manage execution but not delete the project', () => {
    const project = { _id: 'p1', owner: 'u2', team: [{ user: 'u1' }] };
    assert.equal(perm.can(client, A.PROJECT_UPDATE, project), true);
    assert.equal(perm.can(client, A.PROJECT_DELETE, project), false, 'owner-only');
    assert.equal(perm.can(client, A.PROJECT_MANAGE_TEAM, project), false, 'owner-only');
  });

  test('only the tender owner may award or cancel it', () => {
    const tender = { _id: 't1', owner: 'u1', project: { _id: 'p1', owner: 'u1', engineer: 'e1' } };
    assert.equal(perm.can(client, A.TENDER_AWARD, tender), true, 'owner awards');
    assert.equal(perm.can(engineer, A.TENDER_AWARD, tender), false, 'engineer cannot award');
  });

  test('a contractor may withdraw only their own bid', () => {
    assert.equal(perm.can(contractor, A.BID_WITHDRAW, { contractor: 'c1' }), true);
    assert.equal(perm.can(otherContractor, A.BID_WITHDRAW, { contractor: 'c1' }), false);
  });

  test('membership can come from the parent project', () => {
    const project = { _id: 'p1', owner: 'u2', engineer: 'e1' };
    const report = { _id: 'r1', reportedBy: 'c1', project };
    assert.equal(perm.can(engineer, A.REPORT_APPROVE, report), true, 'via parent project');
  });

  test('the parent project can be passed explicitly', () => {
    const project = { _id: 'p1', owner: 'u2', engineer: 'e1' };
    const report = { _id: 'r1', reportedBy: 'c1', project: 'p1' }; // unpopulated
    assert.equal(perm.can(engineer, A.REPORT_APPROVE, report), false, 'id alone is not enough');
    assert.equal(perm.can(engineer, A.REPORT_APPROVE, report, { project }), true);
  });

  test('without a resource, an owner-scoped action is optimistically allowed', () => {
    // The route re-checks once the document is loaded; this lets the UI
    // decide whether to render a button at all.
    assert.equal(perm.can(client, A.PROJECT_UPDATE), true);
    assert.equal(perm.can(contractor, A.PROJECT_UPDATE), false, 'role check still applies');
  });
});

describe('isOwner / isProjectMember', () => {
  test('isOwner checks every owner field', () => {
    assert.equal(perm.isOwner(client, { owner: 'u1' }), true);
    assert.equal(perm.isOwner(client, { createdBy: 'u1' }), true);
    assert.equal(perm.isOwner(contractor, { contractor: 'c1' }), true);
    assert.equal(perm.isOwner(client, { owner: 'u2' }), false);
    assert.equal(perm.isOwner(client, {}), false);
    assert.equal(perm.isOwner(null, { owner: 'u1' }), false);
  });

  test('isProjectMember covers owner, contractor, engineer and team', () => {
    assert.equal(perm.isProjectMember(client, { owner: 'u1' }), true);
    assert.equal(perm.isProjectMember(contractor, { contractor: 'c1' }), true);
    assert.equal(perm.isProjectMember(engineer, { engineer: 'e1' }), true);
    assert.equal(perm.isProjectMember(client, { team: [{ user: 'u1' }] }), true);
    assert.equal(perm.isProjectMember(client, { team: ['u1'] }), true, 'bare ids in team');
    assert.equal(perm.isProjectMember(supplier, { owner: 'u1', team: [] }), false);
  });
});

describe('role action listing', () => {
  test('admin gets every action', () => {
    assert.equal(perm.actionsForRole(ROLES.ADMIN).length, Object.values(A).length);
  });

  test('other roles get their own subset', () => {
    const supplierActions = perm.actionsForRole(ROLES.SUPPLIER);
    assert.ok(supplierActions.includes(A.MATERIAL_MANAGE));
    assert.ok(!supplierActions.includes(A.PROJECT_CREATE));
  });

  test('an unknown role gets nothing', () => {
    assert.deepEqual(perm.actionsForRole('nope'), []);
  });
});

describe('visibility filter', () => {
  test('admin sees everything', () => {
    assert.deepEqual(perm.visibilityFilter(admin), {});
  });

  test('others are scoped to what they own or belong to', () => {
    const filter = perm.visibilityFilter(client);
    assert.ok(Array.isArray(filter.$or));
    assert.deepEqual(filter.$or[0], { owner: 'u1' });
  });

  test('a user without an id matches nothing', () => {
    assert.deepEqual(perm.visibilityFilter({ role: ROLES.CLIENT }), { _id: null });
  });
});

describe('denial messages', () => {
  test('explains a role-level denial', () => {
    assert.match(perm.denialMessage(contractor, A.PROJECT_CREATE), /نوع حسابك/);
  });

  test('explains an ownership-level denial', () => {
    assert.match(perm.denialMessage(client, A.PROJECT_DELETE), /مالكه/);
  });

  test('asks an anonymous visitor to sign in', () => {
    assert.match(perm.denialMessage(null, A.PROJECT_READ), /تسجيل الدخول/);
  });
});
