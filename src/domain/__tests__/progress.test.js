const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const pr = require('../progress');
const { PROJECT_HEALTH, PROJECT_STATUS } = require('../constants');

describe('weighted project progress', () => {
  test('averages phases by weight', () => {
    assert.equal(
      pr.computeProjectProgress([
        { weight: 50, progressPercent: 100 },
        { weight: 50, progressPercent: 0 },
      ]),
      50
    );

    assert.equal(
      pr.computeProjectProgress([
        { weight: 70, progressPercent: 100 },
        { weight: 30, progressPercent: 0 },
      ]),
      70,
      'a heavy finished phase counts more than a light unfinished one'
    );

    assert.equal(
      pr.computeProjectProgress([
        { weight: 40, progressPercent: 100 },
        { weight: 60, progressPercent: 50 },
      ]),
      70
    );
  });

  test('a phase marked completed counts as 100 even if its percent lags', () => {
    assert.equal(
      pr.computeProjectProgress([
        { weight: 50, status: 'completed', progressPercent: 0 },
        { weight: 50, progressPercent: 0 },
      ]),
      50
    );
  });

  test('falls back to a plain average when no weights are usable', () => {
    assert.equal(
      pr.computeProjectProgress([{ progressPercent: 50 }, { progressPercent: 100 }]),
      75
    );
  });

  test('clamps out-of-range percentages', () => {
    assert.equal(pr.computeProjectProgress([{ weight: 100, progressPercent: 150 }]), 100);
    assert.equal(pr.computeProjectProgress([{ weight: 100, progressPercent: -20 }]), 0);
  });

  test('returns 0 for an empty or invalid phase list', () => {
    for (const input of [[], null, undefined, 'nope']) {
      assert.equal(pr.computeProjectProgress(input), 0);
    }
  });

  test('rounds to one decimal', () => {
    assert.equal(
      pr.computeProjectProgress([
        { weight: 1, progressPercent: 100 },
        { weight: 2, progressPercent: 0 },
      ]),
      33.3
    );
  });
});

describe('phase weight validation', () => {
  test('accepts weights totalling 100', () => {
    const result = pr.validatePhaseWeights([{ weight: 50 }, { weight: 50 }]);
    assert.equal(result.valid, true);
    assert.equal(result.sum, 100);
    assert.equal(result.message, '');
  });

  test('tolerates rounding like 33.3 + 33.3 + 33.4', () => {
    assert.equal(
      pr.validatePhaseWeights([{ weight: 33.3 }, { weight: 33.3 }, { weight: 33.4 }]).valid,
      true
    );
  });

  test('reports a shortfall with the actual sum', () => {
    const result = pr.validatePhaseWeights([{ weight: 50 }, { weight: 30 }]);
    assert.equal(result.valid, false);
    assert.equal(result.sum, 80);
    assert.match(result.message, /80%/);
  });

  test('reports an empty phase list', () => {
    const result = pr.validatePhaseWeights([]);
    assert.equal(result.valid, false);
    assert.match(result.message, /لا توجد مراحل/);
  });
});

describe('weight normalization', () => {
  test('rescales to 100 without mutating the input', () => {
    const input = [{ weight: 50, nameAr: 'أ' }, { weight: 30, nameAr: 'ب' }];
    const out = pr.normalizeWeights(input);

    assert.equal(out[0].weight, 62.5);
    assert.equal(out[1].weight, 37.5);
    assert.equal(input[0].weight, 50, 'original untouched');
    assert.equal(out[0].nameAr, 'أ', 'other fields preserved');
  });

  test('distributes evenly when no weights are given', () => {
    const out = pr.normalizeWeights([{}, {}, {}, {}]);
    assert.equal(out[0].weight, 25);
    assert.equal(out.reduce((a, p) => a + p.weight, 0), 100);
  });
});

describe('phase progress from tasks', () => {
  test('maps task statuses to progress', () => {
    assert.equal(pr.computePhaseProgressFromTasks([{ status: 'done' }, { status: 'todo' }]), 50);
    assert.equal(pr.computePhaseProgressFromTasks([{ status: 'done' }, { status: 'in_progress' }]), 75);
    assert.equal(pr.computePhaseProgressFromTasks([{ status: 'review' }]), 80);
    assert.equal(pr.computePhaseProgressFromTasks([{ status: 'blocked' }]), 0);
  });

  test("a task's explicit percentage overrides its status", () => {
    assert.equal(pr.computePhaseProgressFromTasks([{ status: 'todo', progressPercent: 60 }]), 60);
  });

  test('returns 0 for no tasks', () => {
    assert.equal(pr.computePhaseProgressFromTasks([]), 0);
    assert.equal(pr.computePhaseProgressFromTasks(null), 0);
  });
});

describe('task summary', () => {
  const now = new Date('2026-06-15T00:00:00Z');

  test('counts by status and flags overdue work', () => {
    const summary = pr.summarizeTasks(
      [
        { status: 'done', dueDate: '2026-06-01T00:00:00Z' },
        { status: 'todo', dueDate: '2026-06-01T00:00:00Z' },
        { status: 'in_progress', dueDate: '2026-07-01T00:00:00Z' },
      ],
      { now }
    );

    assert.equal(summary.total, 3);
    assert.equal(summary.byStatus.done, 1);
    assert.equal(summary.byStatus.todo, 1);
    assert.equal(summary.overdue, 1, 'the past-due unfinished task only');
    assert.equal(summary.completionPercent, 33.3);
  });

  test('a completed task is never overdue', () => {
    const summary = pr.summarizeTasks(
      [{ status: 'done', dueDate: '2020-01-01T00:00:00Z' }],
      { now }
    );
    assert.equal(summary.overdue, 0);
  });

  test('ignores unknown statuses without crashing', () => {
    const summary = pr.summarizeTasks([{ status: 'bogus' }, {}], { now });
    assert.equal(summary.total, 2);
    assert.equal(summary.completed, 0);
  });
});

describe('expected progress from the schedule', () => {
  test('is linear across the project window', () => {
    assert.equal(
      pr.expectedProgress({
        startDate: '2026-01-01T00:00:00Z',
        endDate: '2026-01-11T00:00:00Z',
        now: '2026-01-06T00:00:00Z',
      }),
      50
    );
  });

  test('is 0 before the start and 100 after the end', () => {
    const window = { startDate: '2026-01-01T00:00:00Z', endDate: '2026-01-11T00:00:00Z' };
    assert.equal(pr.expectedProgress({ ...window, now: '2025-12-01T00:00:00Z' }), 0);
    assert.equal(pr.expectedProgress({ ...window, now: '2026-02-01T00:00:00Z' }), 100);
  });

  test('returns null when the schedule is unusable', () => {
    assert.equal(pr.expectedProgress({ startDate: '2026-01-01', endDate: null }), null);
    assert.equal(
      pr.expectedProgress({ startDate: '2026-02-01T00:00:00Z', endDate: '2026-01-01T00:00:00Z' }),
      null,
      'end before start'
    );
    assert.equal(pr.expectedProgress({}), null);
  });
});

describe('project health', () => {
  const schedule = {
    startDate: '2026-01-01T00:00:00Z',
    endDate: '2026-01-11T00:00:00Z',
    now: '2026-01-06T00:00:00Z', // expected = 50%
  };

  test('on track when actual meets expected', () => {
    const health = pr.projectHealth({ ...schedule, progressPercent: 50 });
    assert.equal(health.health, PROJECT_HEALTH.ON_TRACK);
    assert.equal(health.delta, 0);
  });

  test('still on track within a 5-point tolerance', () => {
    assert.equal(
      pr.projectHealth({ ...schedule, progressPercent: 46 }).health,
      PROJECT_HEALTH.ON_TRACK
    );
  });

  test('at risk between 5 and 15 points behind', () => {
    const health = pr.projectHealth({ ...schedule, progressPercent: 40 });
    assert.equal(health.health, PROJECT_HEALTH.AT_RISK);
    assert.equal(health.delta, -10);
    assert.match(health.message, /متأخر/);
  });

  test('delayed beyond 15 points behind', () => {
    const health = pr.projectHealth({ ...schedule, progressPercent: 20 });
    assert.equal(health.health, PROJECT_HEALTH.DELAYED);
    assert.equal(health.delta, -30);
  });

  test('ahead of schedule is on track', () => {
    assert.equal(
      pr.projectHealth({ ...schedule, progressPercent: 80 }).health,
      PROJECT_HEALTH.ON_TRACK
    );
  });

  test('completed wins over any schedule comparison', () => {
    assert.equal(
      pr.projectHealth({ ...schedule, progressPercent: 100 }).health,
      PROJECT_HEALTH.COMPLETED
    );
    assert.equal(
      pr.projectHealth({ ...schedule, progressPercent: 10, status: PROJECT_STATUS.COMPLETED }).health,
      PROJECT_HEALTH.COMPLETED
    );
  });

  test('not started before the start date', () => {
    const health = pr.projectHealth({
      startDate: '2026-06-01T00:00:00Z',
      endDate: '2026-12-01T00:00:00Z',
      now: '2026-01-01T00:00:00Z',
      progressPercent: 0,
    });
    assert.equal(health.health, PROJECT_HEALTH.NOT_STARTED);
  });

  test('explains itself when the schedule is incomplete', () => {
    const health = pr.projectHealth({ progressPercent: 30 });
    assert.equal(health.expected, null);
    assert.match(health.message, /الجدول الزمني غير مكتمل/);
  });

  test('reports days remaining', () => {
    assert.equal(pr.projectHealth({ ...schedule, progressPercent: 50 }).daysRemaining, 5);
  });
});

describe('overdue detection', () => {
  test('past the end date with unfinished work', () => {
    assert.equal(
      pr.isOverdue({
        endDate: '2026-01-01T00:00:00Z',
        progressPercent: 80,
        now: '2026-02-01T00:00:00Z',
      }),
      true
    );
  });

  test('finished work is never overdue', () => {
    assert.equal(
      pr.isOverdue({
        endDate: '2026-01-01T00:00:00Z',
        progressPercent: 100,
        now: '2026-02-01T00:00:00Z',
      }),
      false
    );
  });

  test('no end date means no verdict', () => {
    assert.equal(pr.isOverdue({ progressPercent: 10 }), false);
  });
});

describe('lagging phases', () => {
  test('finds and sorts the phases furthest behind', () => {
    const now = '2026-01-06T00:00:00Z'; // halfway through each window
    const phases = [
      { nameAr: 'الأعمال الترابية', order: 1, plannedStart: '2026-01-01T00:00:00Z', plannedEnd: '2026-01-11T00:00:00Z', progressPercent: 50 },
      { nameAr: 'الخرسانة', order: 2, plannedStart: '2026-01-01T00:00:00Z', plannedEnd: '2026-01-11T00:00:00Z', progressPercent: 10 },
      { nameAr: 'التشطيبات', order: 3, plannedStart: '2026-01-01T00:00:00Z', plannedEnd: '2026-01-11T00:00:00Z', progressPercent: 30 },
    ];

    const lagging = pr.findLaggingPhases(phases, { now, threshold: 10 });

    assert.equal(lagging.length, 2, 'the on-schedule phase is excluded');
    assert.equal(lagging[0].nameAr, 'الخرسانة', 'worst first');
    assert.equal(lagging[0].delta, -40);
    assert.equal(lagging[1].nameAr, 'التشطيبات');
  });

  test('skips phases without a usable schedule', () => {
    assert.deepEqual(pr.findLaggingPhases([{ nameAr: 'بلا تواريخ', progressPercent: 0 }]), []);
    assert.deepEqual(pr.findLaggingPhases(null), []);
  });
});
