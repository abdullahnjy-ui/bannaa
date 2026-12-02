const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const t = require('../tender');

const NOW = new Date('2026-06-15T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const future = new Date(NOW.getTime() + 7 * DAY);
const past = new Date(NOW.getTime() - 1 * DAY);

function openTender(extra = {}) {
  return {
    _id: 't1',
    owner: 'u1',
    project: 'p1',
    status: 'open',
    type: 'open',
    titleAr: 'مناقصة أعمال الهيكل الخرساني',
    scopeOfWork: 'توريد وتنفيذ أعمال الخرسانة المسلحة للدور الأرضي والأول بالكامل.',
    submissionDeadline: future,
    ...extra,
  };
}

describe('deadlines', () => {
  test('detects a passed deadline', () => {
    assert.equal(t.isDeadlinePassed(openTender({ submissionDeadline: past }), NOW), true);
    assert.equal(t.isDeadlinePassed(openTender(), NOW), false);
  });

  test('no deadline never counts as passed', () => {
    assert.equal(t.isDeadlinePassed(openTender({ submissionDeadline: null }), NOW), false);
  });

  test('reports hours remaining', () => {
    assert.equal(t.hoursUntilDeadline(openTender(), NOW), 168, '7 days');
    assert.equal(t.hoursUntilDeadline(openTender({ submissionDeadline: null }), NOW), null);
  });
});

describe('publishing a tender', () => {
  test('allows a complete draft', () => {
    const result = t.canPublishTender(openTender({ status: 'draft' }), { now: NOW });
    assert.equal(result.allowed, true);
  });

  test('refuses a tender that is not a draft', () => {
    const result = t.canPublishTender(openTender({ status: 'open' }), { now: NOW });
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'NOT_DRAFT');
  });

  test('lists every missing field in Arabic', () => {
    const result = t.canPublishTender(
      { status: 'draft', titleAr: 'x', scopeOfWork: 'قصير', submissionDeadline: future },
      { now: NOW }
    );
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'INCOMPLETE_TENDER');
    assert.ok(result.missing.length >= 3, 'title, scope and project all missing');
    assert.match(result.message, /الحقول الناقصة/);
  });

  test('refuses a deadline in the past', () => {
    const result = t.canPublishTender(
      openTender({ status: 'draft', submissionDeadline: past }),
      { now: NOW }
    );
    assert.equal(result.code, 'DEADLINE_IN_PAST');
  });

  test('an invited tender needs an invitee list', () => {
    const result = t.canPublishTender(
      openTender({ status: 'draft', type: 'invited', invitedContractors: [] }),
      { now: NOW }
    );
    assert.equal(result.allowed, false);
    assert.ok(result.missing.some((m) => /المقاولين المدعوين/.test(m)));
  });

  test('handles a missing tender', () => {
    assert.equal(t.canPublishTender(null).code, 'TENDER_NOT_FOUND');
  });
});

describe('bid eligibility', () => {
  test('allows a valid bid on an open tender', () => {
    const result = t.canSubmitBid({ tender: openTender(), contractorId: 'c1', now: NOW });
    assert.equal(result.allowed, true);
    assert.equal(result.code, 'OK');
  });

  test('refuses an unpublished, closed, awarded or cancelled tender', () => {
    for (const status of ['draft', 'closed', 'awarded', 'cancelled']) {
      const result = t.canSubmitBid({
        tender: openTender({ status }),
        contractorId: 'c1',
        now: NOW,
      });
      assert.equal(result.allowed, false, `status ${status} must be refused`);
      assert.equal(result.code, 'TENDER_NOT_OPEN');
    }
  });

  test('refuses a bid after the deadline', () => {
    const result = t.canSubmitBid({
      tender: openTender({ submissionDeadline: past }),
      contractorId: 'c1',
      now: NOW,
    });
    assert.equal(result.code, 'DEADLINE_PASSED');
    assert.match(result.message, /انتهى الموعد النهائي/);
  });

  test('refuses an uninvited contractor on an invited tender', () => {
    const tender = openTender({ type: 'invited', invitedContractors: ['c9', 'c8'] });
    assert.equal(t.canSubmitBid({ tender, contractorId: 'c1', now: NOW }).code, 'NOT_INVITED');
  });

  test('allows an invited contractor', () => {
    const tender = openTender({ type: 'invited', invitedContractors: ['c9', 'c1'] });
    assert.equal(t.canSubmitBid({ tender, contractorId: 'c1', now: NOW }).allowed, true);
  });

  test('matches invitees given as populated documents', () => {
    const tender = openTender({ type: 'invited', invitedContractors: [{ _id: 'c1' }] });
    assert.equal(t.canSubmitBid({ tender, contractorId: 'c1', now: NOW }).allowed, true);
  });

  test('refuses a second bid from the same contractor', () => {
    const result = t.canSubmitBid({
      tender: openTender(),
      contractorId: 'c1',
      now: NOW,
      existingBid: { status: 'submitted' },
    });
    assert.equal(result.code, 'ALREADY_BID');
  });

  test('allows re-bidding after a withdrawal', () => {
    const result = t.canSubmitBid({
      tender: openTender(),
      contractorId: 'c1',
      now: NOW,
      existingBid: { status: 'withdrawn' },
    });
    assert.equal(result.allowed, true);
  });

  test('refuses the tender owner bidding on their own tender', () => {
    const result = t.canSubmitBid({ tender: openTender(), contractorId: 'u1', now: NOW });
    assert.equal(result.code, 'OWN_TENDER');
  });

  test('handles missing inputs', () => {
    assert.equal(t.canSubmitBid({ tender: null, contractorId: 'c1' }).code, 'TENDER_NOT_FOUND');
    assert.equal(t.canSubmitBid({ tender: openTender(), contractorId: null }).code, 'NO_CONTRACTOR');
  });
});

describe('modifying a bid', () => {
  test('allows editing a live bid before the deadline', () => {
    const result = t.canModifyBid({
      bid: { status: 'submitted' },
      tender: openTender(),
      now: NOW,
    });
    assert.equal(result.allowed, true);
  });

  test('refuses editing an awarded or withdrawn bid', () => {
    assert.equal(t.canModifyBid({ bid: { status: 'awarded' } }).code, 'BID_AWARDED');
    assert.equal(t.canModifyBid({ bid: { status: 'withdrawn' } }).code, 'BID_WITHDRAWN');
  });

  test('refuses editing after the deadline', () => {
    const result = t.canModifyBid({
      bid: { status: 'submitted' },
      tender: openTender({ submissionDeadline: past }),
      now: NOW,
    });
    assert.equal(result.code, 'DEADLINE_PASSED');
  });
});

describe('awarding', () => {
  test('allows awarding a live bid on an open tender', () => {
    const result = t.canAwardTender({
      tender: openTender(),
      bid: { _id: 'b1', tender: 't1', status: 'submitted' },
    });
    assert.equal(result.allowed, true);
  });

  test('allows awarding after the tender is closed', () => {
    const result = t.canAwardTender({
      tender: openTender({ status: 'closed' }),
      bid: { tender: 't1', status: 'shortlisted' },
    });
    assert.equal(result.allowed, true);
  });

  test('refuses a double award', () => {
    const result = t.canAwardTender({
      tender: openTender({ status: 'awarded' }),
      bid: { tender: 't1', status: 'submitted' },
    });
    assert.equal(result.code, 'ALREADY_AWARDED');
  });

  test('refuses a cancelled or unpublished tender', () => {
    assert.equal(
      t.canAwardTender({ tender: openTender({ status: 'cancelled' }), bid: { tender: 't1' } }).code,
      'TENDER_CANCELLED'
    );
    assert.equal(
      t.canAwardTender({
        tender: openTender({ status: 'draft' }),
        bid: { tender: 't1', status: 'submitted' },
      }).code,
      'TENDER_NOT_READY'
    );
  });

  test('refuses a bid belonging to a different tender', () => {
    const result = t.canAwardTender({
      tender: openTender(),
      bid: { tender: 't999', status: 'submitted' },
    });
    assert.equal(result.code, 'BID_TENDER_MISMATCH');
  });

  test('refuses withdrawn and rejected bids', () => {
    assert.equal(
      t.canAwardTender({ tender: openTender(), bid: { tender: 't1', status: 'withdrawn' } }).code,
      'BID_WITHDRAWN'
    );
    assert.equal(
      t.canAwardTender({ tender: openTender(), bid: { tender: 't1', status: 'rejected' } }).code,
      'BID_REJECTED'
    );
  });
});

describe('bid statistics', () => {
  const bids = [
    { _id: 'b1', amountSAR: 100, status: 'submitted' },
    { _id: 'b2', amountSAR: 200, status: 'submitted' },
    { _id: 'b3', amountSAR: 300, status: 'shortlisted' },
  ];

  test('computes min, max, average, median and spread', () => {
    const stats = t.bidStatistics(bids);
    assert.equal(stats.count, 3);
    assert.equal(stats.min, 100);
    assert.equal(stats.max, 300);
    assert.equal(stats.average, 200);
    assert.equal(stats.median, 200);
    assert.equal(stats.spread, 200);
    assert.equal(stats.spreadPercent, 200);
  });

  test('averages the two middle values for an even count', () => {
    const stats = t.bidStatistics([...bids, { amountSAR: 400, status: 'submitted' }]);
    assert.equal(stats.median, 250);
  });

  test('excludes withdrawn, rejected and invalid bids', () => {
    const stats = t.bidStatistics([
      ...bids,
      { amountSAR: 1, status: 'withdrawn' },
      { amountSAR: 2, status: 'rejected' },
      { amountSAR: 0, status: 'submitted' },
      { amountSAR: 'abc', status: 'submitted' },
    ]);
    assert.equal(stats.count, 3, 'only the three live, valid bids count');
    assert.equal(stats.min, 100, 'a withdrawn 1 SAR bid must not become the minimum');
  });

  test('returns zeros for no bids', () => {
    assert.equal(t.bidStatistics([]).count, 0);
    assert.equal(t.bidStatistics(null).average, 0);
  });
});

describe('lowest bid', () => {
  test('picks the cheapest live bid', () => {
    const cheapest = t.lowestBid([
      { _id: 'b1', amountSAR: 500, status: 'submitted' },
      { _id: 'b2', amountSAR: 300, status: 'submitted' },
    ]);
    assert.equal(cheapest._id, 'b2');
  });

  test('ignores a cheaper withdrawn bid', () => {
    const cheapest = t.lowestBid([
      { _id: 'b1', amountSAR: 500, status: 'submitted' },
      { _id: 'b2', amountSAR: 10, status: 'withdrawn' },
    ]);
    assert.equal(cheapest._id, 'b1');
  });

  test('returns null when nothing qualifies', () => {
    assert.equal(t.lowestBid([]), null);
    assert.equal(t.lowestBid([{ amountSAR: 10, status: 'withdrawn' }]), null);
  });
});

describe('ranking bids', () => {
  test('weighs price against duration', () => {
    const bids = [
      { _id: 'A', amountSAR: 100000, durationDays: 60, status: 'submitted' },
      { _id: 'B', amountSAR: 120000, durationDays: 40, status: 'submitted' },
    ];
    const ranked = t.rankBids(bids, { weightPrice: 0.7, weightDuration: 0.3 });

    assert.equal(ranked.length, 2);
    assert.equal(ranked[0].bid._id, 'A', 'cheaper wins at a 70/30 weighting');
    assert.equal(ranked[0].rank, 1);
    assert.equal(ranked[0].score, 0.9);
    assert.equal(ranked[1].score, 0.8833);
  });

  test('a duration-heavy weighting flips the winner', () => {
    const bids = [
      { _id: 'A', amountSAR: 100000, durationDays: 60, status: 'submitted' },
      { _id: 'B', amountSAR: 120000, durationDays: 40, status: 'submitted' },
    ];
    const ranked = t.rankBids(bids, { weightPrice: 0.2, weightDuration: 0.8 });
    assert.equal(ranked[0].bid._id, 'B', 'faster wins when speed dominates');
  });

  test('normalizes arbitrary weight scales', () => {
    const bids = [
      { _id: 'A', amountSAR: 100, durationDays: 10, status: 'submitted' },
      { _id: 'B', amountSAR: 200, durationDays: 20, status: 'submitted' },
    ];
    const a = t.rankBids(bids, { weightPrice: 0.5, weightDuration: 0.5 });
    const b = t.rankBids(bids, { weightPrice: 50, weightDuration: 50 });
    assert.deepEqual(
      a.map((r) => r.score),
      b.map((r) => r.score),
      '50/50 behaves like 0.5/0.5'
    );
  });

  test('scores on price alone when no bid states a duration', () => {
    const ranked = t.rankBids([
      { _id: 'A', amountSAR: 100, status: 'submitted' },
      { _id: 'B', amountSAR: 200, status: 'submitted' },
    ]);
    assert.equal(ranked[0].bid._id, 'A');
    assert.equal(ranked[0].score, 1, 'the cheapest scores a perfect 1');
    assert.equal(ranked[1].score, 0.5);
  });

  test('treats a bid with no duration as the slowest', () => {
    const ranked = t.rankBids([
      { _id: 'A', amountSAR: 100, durationDays: 30, status: 'submitted' },
      { _id: 'B', amountSAR: 100, status: 'submitted' },
    ]);
    assert.equal(ranked[0].bid._id, 'A', 'the bid that states a duration wins the tie');
  });

  test('scores are relative to the best bid in each dimension', () => {
    // A bid that is twice as expensive AND twice as slow scores half.
    // It is not a tie: scoring is relative to the leader, not proportional.
    const ranked = t.rankBids([
      { _id: 'expensive', amountSAR: 200, durationDays: 20, status: 'submitted' },
      { _id: 'cheap', amountSAR: 100, durationDays: 10, status: 'submitted' },
    ]);
    assert.equal(ranked[0].bid._id, 'cheap');
    assert.equal(ranked[0].score, 1, 'best on both dimensions scores a perfect 1');
    assert.equal(ranked[1].score, 0.5);
  });

  test('breaks a genuine score tie in favour of the cheaper bid', () => {
    // At 50/50, cheap-but-slow and dear-but-fast score identically (0.75).
    const ranked = t.rankBids(
      [
        { _id: 'dear_fast', amountSAR: 200, durationDays: 10, status: 'submitted' },
        { _id: 'cheap_slow', amountSAR: 100, durationDays: 20, status: 'submitted' },
      ],
      { weightPrice: 0.5, weightDuration: 0.5 }
    );

    assert.equal(ranked[0].score, ranked[1].score, 'a real tie');
    assert.equal(ranked[0].score, 0.75);
    assert.equal(ranked[0].bid._id, 'cheap_slow', 'price decides the tie');
  });

  test('returns an empty list when there is nothing to rank', () => {
    assert.deepEqual(t.rankBids([]), []);
    assert.deepEqual(t.rankBids(null), []);
    assert.deepEqual(t.rankBids([{ amountSAR: 100, status: 'withdrawn' }]), []);
  });
});

describe('outlier detection', () => {
  test('flags a suspiciously low bid', () => {
    const flagged = t.flagOutliers([
      { _id: 'b1', amountSAR: 100, status: 'submitted' },
      { _id: 'b2', amountSAR: 100, status: 'submitted' },
      { _id: 'b3', amountSAR: 100, status: 'submitted' },
      { _id: 'low', amountSAR: 50, status: 'submitted' },
    ]);

    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].bid._id, 'low');
    assert.match(flagged[0].message, /أقل من متوسط العروض/);
  });

  test('stays quiet with fewer than three bids', () => {
    assert.deepEqual(
      t.flagOutliers([
        { amountSAR: 100, status: 'submitted' },
        { amountSAR: 10, status: 'submitted' },
      ]),
      [],
      'two bids are not a distribution'
    );
  });

  test('flags nothing when bids are close together', () => {
    assert.deepEqual(
      t.flagOutliers([
        { amountSAR: 100, status: 'submitted' },
        { amountSAR: 105, status: 'submitted' },
        { amountSAR: 95, status: 'submitted' },
      ]),
      []
    );
  });
});
