/**
 * The crew action flow (src/turnaround/taskActionFlow.js) against a fake Jira.
 *
 * The fake behaves like the live TURN project read in M0: three statuses, and
 * global transitions that are accepted even to the current status (so Jira
 * itself never rejects a double click). Any step can be made to fail, to prove
 * duplicate-click protection, first-writer-wins, the permission pre-check,
 * partial failures and the one-comment-per-delay guarantee.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTaskAction } from '../src/turnaround/taskActionFlow.js';
import { NARROWBODY_TEMPLATE } from '../src/turnaround/template.js';

const T0 = Date.parse('2026-12-11T10:00:00Z');
const MIN = 60 * 1000;
const at = (minutes) => new Date(T0 + minutes * MIN).toISOString();
const REQ = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];

const STATUS = {
  new: { name: 'To Do', statusCategory: { key: 'new' } },
  indeterminate: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
  done: { name: 'Done', statusCategory: { key: 'done' } },
};
const TRANSITIONS = [
  { id: '11', name: 'To Do', to: { statusCategory: { key: 'new' } }, isAvailable: true, fields: {} },
  { id: '21', name: 'In Progress', to: { statusCategory: { key: 'indeterminate' } }, isAvailable: true, fields: {} },
  { id: '31', name: 'Done', to: { statusCategory: { key: 'done' } }, isAvailable: true, fields: {} },
];
const ALL_PERMISSIONS = { permissions: { TRANSITION_ISSUES: { havePermission: true }, EDIT_ISSUES: { havePermission: true }, ADD_COMMENTS: { havePermission: true } } };

/** Converts a Jira-style ISO time with an offset, like the real API (UTC user). */
const jiraTime = (ms) => new Date(ms).toISOString().replace('Z', '+0000');

/**
 * An in-memory TURN project with one turnaround (TURN-2) and the 12 template
 * tasks (TURN-3..14). `done` lists task codes that are already Done.
 */
function fakeJira({ done = [], permissions = ALL_PERMISSIONS, transitions = TRANSITIONS } = {}) {
  let now = T0 + 20 * MIN;
  const keyByCode = new Map(NARROWBODY_TEMPLATE.tasks.map((task, index) => [task.code, `TURN-${index + 3}`]));
  const issues = new Map();
  for (const task of NARROWBODY_TEMPLATE.tasks) {
    const category = done.includes(task.code) ? 'done' : 'new';
    issues.set(keyByCode.get(task.code), {
      key: keyByCode.get(task.code),
      fields: {
        summary: task.name,
        status: STATUS[category],
        statuscategorychangedate: jiraTime(T0),
        issuelinks: task.predecessors.map((code) => ({ type: { name: 'Blocks' }, inwardIssue: { key: keyByCode.get(code) } })),
      },
      properties: {
        'aveoops-task': {
          turnaroundKey: 'TURN-2', code: task.code, name: task.name, team: task.team, plannedDurationMin: task.durationMin,
          plannedStart: at(0), plannedFinish: at(task.durationMin),
        },
      },
    });
  }
  const parent = {
    key: 'TURN-2',
    properties: {
      'aveoops-turnaround': {
        flightNumber: 'AI504', setupComplete: true,
        tasks: NARROWBODY_TEMPLATE.tasks.map((task, index) => ({ code: task.code, key: keyByCode.get(task.code), id: String(100 + index) })),
      },
    },
  };
  const comments = [];
  const commentProperties = new Map();
  const calls = { doTransition: 0, putTaskOps: 0, addComment: 0, bumpRevision: 0, refresh: 0, listRecentComments: 0 };
  /** Number of upcoming calls of each port that should fail. */
  const failures = {};
  const hooks = {};
  const maybeFail = (name, status = 500) => {
    if (failures[name] > 0) {
      failures[name] -= 1;
      const error = new Error(`${name} failed (HTTP ${status})`);
      error.userFacing = true;
      error.details = { status };
      throw error;
    }
  };
  const clone = (value) => structuredClone(value);

  const ports = {
    readTurnaroundIssue: async () => clone(parent),
    readTaskIssues: async (refs) => refs.map((ref) => issues.get(ref.key)).filter(Boolean).map(clone),
    readTaskIssue: async (key) => {
      hooks.beforeReadTask?.(key);
      return clone(issues.get(key));
    },
    getMyPermissions: async () => clone(permissions),
    getMyself: async () => ({ accountId: 'acc-1', displayName: 'Alex Kim' }),
    getTransitions: async () => clone(transitions),
    doTransition: async (key, transitionId) => {
      calls.doTransition += 1;
      maybeFail('doTransition', failures.doTransitionStatus ?? 500);
      const transition = TRANSITIONS.find((candidate) => candidate.id === transitionId);
      const issue = issues.get(key);
      const category = transition.to.statusCategory.key;
      // Jira only moves statuscategorychangedate when the category really changes.
      if (issue.fields.status.statusCategory.key !== category) issue.fields.statuscategorychangedate = jiraTime(now + 1000);
      issue.fields.status = STATUS[category];
    },
    putTaskOps: async (key, value) => {
      calls.putTaskOps += 1;
      maybeFail('putTaskOps');
      issues.get(key).properties['aveoops-task-ops'] = clone(value);
    },
    listRecentComments: async (key) => {
      calls.listRecentComments += 1;
      return comments.filter((comment) => comment.issueKey === key).slice().reverse().map(clone);
    },
    getDelayCommentProperty: async (commentId) => clone(commentProperties.get(commentId) ?? null),
    addComment: async (key, body, property) => {
      calls.addComment += 1;
      maybeFail('addComment');
      const id = String(10000 + comments.length);
      comments.push({ id, issueKey: key, body, author: { accountId: 'acc-1' }, created: jiraTime(now + 2000) });
      commentProperties.set(id, clone(property));
      return { id };
    },
    bumpRevision: async () => {
      calls.bumpRevision += 1;
      maybeFail('bumpRevision');
      return 'rev';
    },
    refreshTurnaround: async (key) => {
      calls.refresh += 1;
      maybeFail('refresh');
      return { key, refreshed: true };
    },
    logWarning: () => {},
  };

  return {
    ports,
    calls,
    failures,
    hooks,
    comments,
    keyOf: (code) => keyByCode.get(code),
    issue: (code) => issues.get(keyByCode.get(code)),
    ops: (code) => issues.get(keyByCode.get(code)).properties['aveoops-task-ops'],
    clock: () => now,
    advance: (minutes) => {
      now += minutes * MIN;
    },
  };
}

/** Runs an action on the fake. */
function act(jira, action, code, extra = {}, context = { accountId: 'acc-1' }) {
  return runTaskAction({
    action,
    payload: { turnaroundKey: 'TURN-2', taskKey: jira.keyOf(code), requestId: REQ[0], ...extra },
    context,
    ports: jira.ports,
    clock: jira.clock,
  });
}

/** Asserts a rejected action carries the given error code. */
async function rejectsWith(promise, code) {
  let caught;
  await assert.rejects(promise, (error) => {
    caught = error;
    return error.userFacing === true && error.details?.code === code;
  });
  return caught;
}

const READY_FOR_FUEL = ['CHK', 'BRG', 'DEB'];

// --- Start -----------------------------------------------------------------------------

test('start: one transition, a backdated recorded start, a new change token and the fresh view', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  const result = await act(jira, 'start', 'FUE', { startOffsetMin: 5 });
  assert.equal(result.outcome, 'applied');
  assert.equal(jira.calls.doTransition, 1);
  assert.equal(jira.issue('FUE').fields.status.name, 'In Progress');
  assert.equal(jira.ops('FUE').actualStart, at(15));
  assert.equal(jira.ops('FUE').startRecordedAt, at(20));
  assert.equal(jira.ops('FUE').startedByName, 'Alex Kim');
  assert.equal(jira.ops('FUE').startedBy, 'acc-1');
  assert.deepEqual(result.recorded, { actualStart: at(15), startOffsetMin: 5 });
  assert.equal(jira.calls.bumpRevision, 1);
  assert.deepEqual(result.view, { key: 'TURN-2', refreshed: true });
  assert.deepEqual(result.warnings, []);
});

test('double click: the same request and a second click both change nothing more', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  await act(jira, 'start', 'FUE');
  jira.advance(0.1);
  const replay = await act(jira, 'start', 'FUE');
  assert.equal(replay.outcome, 'alreadyApplied');
  const secondClick = await act(jira, 'start', 'FUE', { requestId: REQ[1] });
  assert.equal(secondClick.outcome, 'alreadyApplied');
  assert.match(secondClick.message, /already started at 10:20 UTC by Alex Kim/);
  assert.equal(jira.calls.doTransition, 1, 'no transition to the current status (TURN transitions are global)');
  assert.equal(jira.calls.putTaskOps, 1);
  assert.equal(jira.calls.bumpRevision, 1, 'no change token for a no-op');
});

test('out of sequence: refused with the blockers and nothing written; confirmed, the override is recorded', async () => {
  const jira = fakeJira({ done: ['CHK', 'BRG'] });
  const error = await rejectsWith(act(jira, 'start', 'CLN'), 'OUT_OF_SEQUENCE');
  assert.deepEqual(error.details.openBlockers.map((blocker) => blocker.code), ['DEB']);
  assert.equal(jira.calls.doTransition + jira.calls.putTaskOps, 0);

  const result = await act(jira, 'start', 'CLN', { confirmOutOfSequence: true });
  assert.equal(result.outcome, 'applied');
  assert.deepEqual(jira.ops('CLN').outOfSequence, { confirmedBy: 'acc-1', confirmedByName: 'Alex Kim', confirmedAt: at(20), openBlockers: ['DEB'] });
});

test('permissions are checked before anything changes', async () => {
  const viewer = { permissions: { TRANSITION_ISSUES: { havePermission: false }, EDIT_ISSUES: { havePermission: false }, ADD_COMMENTS: { havePermission: true } } };
  const jira = fakeJira({ done: READY_FOR_FUEL, permissions: viewer });
  const error = await rejectsWith(act(jira, 'start', 'FUE'), 'PERMISSION');
  assert.match(error.message, /Transition work items and Edit work items/);
  await rejectsWith(act(jira, 'reportDelay', 'FUE', { reasonCode: 'STAFF', minutes: 5 }), 'PERMISSION');
  assert.equal(jira.calls.doTransition + jira.calls.putTaskOps + jira.calls.addComment, 0);
});

test('status moved but the time could not be saved: success with a warning; pressing again records the time only', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  jira.failures.putTaskOps = 1;
  const first = await act(jira, 'start', 'FUE', { startOffsetMin: 2 });
  assert.equal(first.outcome, 'applied');
  assert.equal(first.warnings[0].code, 'PARTIAL');
  assert.equal(first.recorded, null);
  assert.equal(jira.issue('FUE').fields.status.name, 'In Progress');
  assert.equal(jira.ops('FUE'), undefined);

  jira.advance(0.5);
  const retry = await act(jira, 'start', 'FUE', { startOffsetMin: 2 });
  assert.equal(retry.outcome, 'applied');
  assert.equal(jira.calls.doTransition, 1, 'the retry does not transition again');
  assert.ok(jira.ops('FUE').actualStart);
});

test('a failed write with no status change is reported as an error', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  jira.failures.putTaskOps = 1;
  await assert.rejects(act(jira, 'reportDelay', 'FUE', { reasonCode: 'STAFF', minutes: 5 }), /putTaskOps failed/);
  assert.equal(jira.calls.addComment, 0);
});

test('two people press Start at once: the first recorded time wins', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  // Sam's start is saved between our status change and our re-read.
  jira.hooks.beforeReadTask = (key) => {
    jira.hooks.beforeReadTask = null;
    jira.issue('FUE').properties['aveoops-task-ops'] = {
      actualStart: at(20), startRecordedAt: at(20), startedBy: 'acc-2', startedByName: 'Sam Lee', events: [{ requestId: REQ[2] }],
    };
    assert.equal(key, jira.keyOf('FUE'));
  };
  const result = await act(jira, 'start', 'FUE', { startOffsetMin: 10 });
  assert.equal(result.outcome, 'alreadyApplied');
  assert.match(result.message, /Sam Lee/);
  assert.equal(jira.calls.putTaskOps, 0);
  assert.equal(jira.ops('FUE').startedByName, 'Sam Lee');
});

test('Jira reports a conflicting update (409): CONFLICT', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  jira.failures.doTransition = 1;
  jira.failures.doTransitionStatus = 409;
  await rejectsWith(act(jira, 'start', 'FUE'), 'CONFLICT');
  assert.equal(jira.calls.putTaskOps, 0);
});

test('a transition that needs fields is refused before anything changes', async () => {
  const withResolution = TRANSITIONS.map((transition) =>
    transition.id === '31' ? { ...transition, fields: { resolution: { required: true, name: 'Resolution' } } } : transition,
  );
  const jira = fakeJira({ done: READY_FOR_FUEL, transitions: withResolution });
  await act(jira, 'start', 'FUE');
  await rejectsWith(act(jira, 'complete', 'FUE', { requestId: REQ[1] }), 'TRANSITION_NEEDS_FIELDS');
  assert.equal(jira.calls.doTransition, 1);
});

// --- Complete -------------------------------------------------------------------------------

test('complete: server time, and only after a start', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  await rejectsWith(act(jira, 'complete', 'FUE'), 'INVALID_STATE');
  await act(jira, 'start', 'FUE', { requestId: REQ[1] });
  jira.advance(9);
  const result = await act(jira, 'complete', 'FUE', { requestId: REQ[2] });
  assert.equal(result.outcome, 'applied');
  assert.equal(jira.issue('FUE').fields.status.name, 'Done');
  assert.equal(jira.ops('FUE').actualFinish, at(29));
  assert.equal(jira.ops('FUE').actualStart, at(20), 'the start is kept');
  assert.equal(jira.ops('FUE').events.length, 2);
});

// --- Report delay and its single comment ------------------------------------------------------

test('report delay: recorded, one comment tagged with the request id; a retry adds nothing', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  const result = await act(jira, 'reportDelay', 'CAT', { reasonCode: 'EQUIPMENT', minutes: 12, note: 'Truck at stand 9' });
  assert.equal(result.outcome, 'applied');
  assert.equal(jira.calls.doTransition, 0, 'a delay never changes the status');
  assert.equal(jira.comments.length, 1);
  assert.equal(jira.ops('CAT').delays[0].commentId, jira.comments[0].id);
  assert.equal(jira.ops('CAT').delays[0].phase, 'start');
  assert.equal(result.recorded.delay.minutes, 12);
  assert.equal(jira.calls.listRecentComments, 0, 'a first attempt does not search for an older comment');

  const retry = await act(jira, 'reportDelay', 'CAT', { reasonCode: 'EQUIPMENT', minutes: 12, note: 'Truck at stand 9' });
  assert.equal(retry.outcome, 'alreadyApplied');
  assert.equal(jira.comments.length, 1);
  assert.equal(jira.ops('CAT').delays.length, 1);
});

test('report delay: the comment fails, the delay still counts; a retry adds exactly one comment', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  jira.failures.addComment = 1;
  const first = await act(jira, 'reportDelay', 'CAT', { reasonCode: 'STAFF', minutes: 8 });
  assert.equal(first.outcome, 'applied');
  assert.equal(first.warnings[0].code, 'PARTIAL');
  assert.equal(jira.ops('CAT').delays.length, 1);
  assert.equal(jira.comments.length, 0);

  const retry = await act(jira, 'reportDelay', 'CAT', { reasonCode: 'STAFF', minutes: 8 });
  assert.equal(retry.outcome, 'applied');
  assert.equal(jira.comments.length, 1);
  assert.equal(jira.ops('CAT').delays[0].commentId, jira.comments[0].id);
});

test('report delay: the comment was added but its id not saved; a retry finds it instead of adding another', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  // First write (the delay) succeeds; the second (the comment id) fails.
  const realPut = jira.ports.putTaskOps;
  let puts = 0;
  jira.ports.putTaskOps = async (key, value) => {
    puts += 1;
    if (puts === 2) throw Object.assign(new Error('network'), { userFacing: true, details: { status: 502 } });
    return realPut(key, value);
  };
  const first = await act(jira, 'reportDelay', 'CAT', { reasonCode: 'STAFF', minutes: 8 });
  assert.deepEqual(first.warnings, []);
  assert.equal(jira.comments.length, 1);
  assert.equal(jira.ops('CAT').delays[0].commentId, null);

  // Someone else comments in between; it must not be mistaken for ours.
  jira.comments.push({ id: '20000', issueKey: jira.keyOf('CAT'), author: { accountId: 'acc-2' }, created: jiraTime(T0 + 21 * MIN) });
  const retry = await act(jira, 'reportDelay', 'CAT', { reasonCode: 'STAFF', minutes: 8 });
  assert.equal(retry.outcome, 'applied');
  assert.equal(jira.calls.addComment, 1, 'no second comment');
  assert.equal(jira.ops('CAT').delays[0].commentId, '10000');
});

// --- Live test 6 (Phase 2): the same delay submitted again with a NEW click ------------------
// The browser sends a fresh request id for every confirmed click, so these
// reproduce what happened on TURN-25: BOA, "Staff not available", 10 min, twice.

const STAFF_10 = { reasonCode: 'STAFF', minutes: 10 };

test('live test 6: the same delay submitted twice (new request id) is reported once, with one Jira comment', async () => {
  const jira = fakeJira();
  const first = await act(jira, 'reportDelay', 'BOA', { requestId: REQ[0], ...STAFF_10 });
  assert.equal(first.outcome, 'applied');
  const putsAfterFirst = jira.calls.putTaskOps;
  const bumpsAfterFirst = jira.calls.bumpRevision;

  jira.advance(1);
  const second = await act(jira, 'reportDelay', 'BOA', { requestId: REQ[1], ...STAFF_10 });
  assert.equal(second.outcome, 'alreadyApplied');
  assert.match(second.message, /already reported on BOA: Staff not available, 10 min/);
  assert.equal(jira.ops('BOA').delays.length, 1, 'Delay reports (1), not (2)');
  assert.equal(jira.comments.length, 1, 'one AveoOps comment on the work item');
  assert.equal(jira.calls.addComment, 1);
  assert.equal(jira.calls.putTaskOps, putsAfterFirst, 'nothing written');
  assert.equal(jira.calls.bumpRevision, bumpsAfterFirst, 'open pages are not told about a change that did not happen');
  assert.equal(jira.calls.listRecentComments, 0);
});

test('live test 6: a duplicate is caught with extra spaces or different case in the note, and from a second person', async () => {
  const jira = fakeJira();
  await act(jira, 'reportDelay', 'BOA', { requestId: REQ[0], ...STAFF_10, note: 'Gate agent  missing' });
  const sam = await act(jira, 'reportDelay', 'BOA', { requestId: REQ[1], ...STAFF_10, note: ' gate agent missing ' }, { accountId: 'acc-2' });
  assert.equal(sam.outcome, 'alreadyApplied');
  assert.equal(jira.ops('BOA').delays.length, 1);
  assert.equal(jira.comments.length, 1);
});

test('live test 6: the same report stored from another screen while this one was in flight adds nothing', async () => {
  const jira = fakeJira();
  // Sam's identical report lands between our first read and our re-read.
  jira.hooks.beforeReadTask = () => {
    jira.hooks.beforeReadTask = null;
    jira.issue('BOA').properties['aveoops-task-ops'] = {
      delays: [{ requestId: REQ[2], phase: 'start', ...STAFF_10, note: null, reportedAt: at(20), reportedBy: 'acc-2', reportedByName: 'Sam Lee', commentId: '10000' }],
      events: [{ requestId: REQ[2], type: 'reportDelay' }],
    };
  };
  const result = await act(jira, 'reportDelay', 'BOA', { requestId: REQ[0], ...STAFF_10 });
  assert.equal(result.outcome, 'alreadyApplied');
  assert.match(result.message, /Sam Lee/);
  assert.equal(jira.calls.putTaskOps, 0);
  assert.equal(jira.calls.addComment, 0);
  assert.equal(jira.ops('BOA').delays.length, 1);
});

test('live test 6: legitimate separate reports are still recorded, each with its own comment', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  // Revised minutes, then a different reason: both new.
  await act(jira, 'reportDelay', 'BOA', { requestId: REQ[0], ...STAFF_10 });
  jira.advance(1);
  assert.equal((await act(jira, 'reportDelay', 'BOA', { requestId: REQ[1], reasonCode: 'STAFF', minutes: 15 })).outcome, 'applied');
  jira.advance(1);
  assert.equal((await act(jira, 'reportDelay', 'BOA', { requestId: REQ[2], reasonCode: 'EQUIPMENT', minutes: 15 })).outcome, 'applied');
  assert.equal(jira.ops('BOA').delays.length, 3);
  assert.equal(jira.comments.length, 3);

  // The same report again once the earlier one has run out: still delayed, a new report.
  const fuel = fakeJira({ done: READY_FOR_FUEL });
  await act(fuel, 'reportDelay', 'FUE', { requestId: REQ[0], ...STAFF_10 });
  fuel.advance(10);
  assert.equal((await act(fuel, 'reportDelay', 'FUE', { requestId: REQ[1], ...STAFF_10 })).outcome, 'applied');
  assert.equal(fuel.ops('FUE').delays.length, 2);

  // A start delay, then the task starts: the same reason and minutes is now a finish delay.
  fuel.advance(1);
  await act(fuel, 'start', 'FUE', { requestId: '44444444-4444-4444-8444-444444444444' });
  fuel.advance(1);
  const finishDelay = await act(fuel, 'reportDelay', 'FUE', { requestId: '55555555-5555-4555-8555-555555555555', ...STAFF_10 });
  assert.equal(finishDelay.outcome, 'applied');
  assert.deepEqual(fuel.ops('FUE').delays.map((delay) => delay.phase), ['start', 'start', 'finish']);
  assert.equal(fuel.comments.length, 3);
});

test('live test 6: a retry of the same click still completes its missing comment (request-id path unchanged)', async () => {
  const jira = fakeJira();
  jira.failures.addComment = 1;
  const first = await act(jira, 'reportDelay', 'BOA', { requestId: REQ[0], ...STAFF_10 });
  assert.equal(first.warnings[0].code, 'PARTIAL');
  const retry = await act(jira, 'reportDelay', 'BOA', { requestId: REQ[0], ...STAFF_10 });
  assert.equal(retry.outcome, 'applied', 'not mistaken for a duplicate of itself');
  assert.equal(jira.comments.length, 1);
  assert.equal(jira.ops('BOA').delays.length, 1);
});

test('report delay on a running task is a finish delay; on a Done task it is refused', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  await act(jira, 'start', 'FUE', { requestId: REQ[1] });
  await act(jira, 'reportDelay', 'FUE', { reasonCode: 'EQUIPMENT', minutes: 15 });
  assert.equal(jira.ops('FUE').delays[0].phase, 'finish');
  await rejectsWith(act(jira, 'reportDelay', 'CHK', { requestId: REQ[2], reasonCode: 'STAFF', minutes: 5 }), 'INVALID_STATE');
});

// --- Membership, setup and side effects ------------------------------------------------------------

test('a task from another turnaround, a bad key or an unknown turnaround are refused without writes', async () => {
  const jira = fakeJira();
  await rejectsWith(
    runTaskAction({ action: 'start', payload: { turnaroundKey: 'TURN-2', taskKey: 'TURN-99', requestId: REQ[0] }, ports: jira.ports, clock: jira.clock }),
    'NOT_IN_TURNAROUND',
  );
  await rejectsWith(
    runTaskAction({ action: 'start', payload: { turnaroundKey: 'TURN-2', taskKey: 'TURN-3; DROP', requestId: REQ[0] }, ports: jira.ports, clock: jira.clock }),
    'VALIDATION',
  );
  jira.ports.readTurnaroundIssue = async () => ({ key: 'TURN-2', properties: {} });
  await rejectsWith(act(jira, 'start', 'CHK'), 'NOT_FOUND');
  assert.equal(jira.calls.doTransition + jira.calls.putTaskOps, 0);
});

test('the user identity comes from the Forge context, not the payload', async () => {
  const jira = fakeJira();
  await act(jira, 'start', 'CHK', { accountId: 'attacker', by: 'attacker' }, { accountId: 'acc-ctx' });
  assert.equal(jira.ops('CHK').startedBy, 'acc-ctx');
});

test('a failed change token or reload never fails a saved action', async () => {
  const jira = fakeJira();
  jira.failures.bumpRevision = 1;
  jira.failures.refresh = 1;
  const result = await act(jira, 'start', 'CHK');
  assert.equal(result.outcome, 'applied');
  assert.equal(result.view, null);
  assert.equal(result.warnings[0].code, 'REFRESH');
  assert.ok(jira.ops('CHK').actualStart);
});

// --- Phase 3: a crew action asks for an escalation evaluation ---------------------------

test('Phase 3: an applied action queues one escalation evaluation; a no-op queues none', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  const requested = [];
  jira.ports.requestEvaluation = async (key) => requested.push(key);
  await act(jira, 'start', 'FUE');
  assert.deepEqual(requested, ['TURN-2']);
  await act(jira, 'start', 'FUE'); // replay: nothing changed
  assert.deepEqual(requested, ['TURN-2']);
});

test('Phase 3: a failed evaluation push never fails the crew action (the trigger and sweep catch up)', async () => {
  const jira = fakeJira({ done: READY_FOR_FUEL });
  jira.ports.requestEvaluation = async () => {
    throw new Error('queue unavailable');
  };
  const result = await act(jira, 'start', 'FUE');
  assert.equal(result.outcome, 'applied');
  assert.deepEqual(result.warnings, []);
});
