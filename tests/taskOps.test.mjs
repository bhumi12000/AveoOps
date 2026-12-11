/**
 * Phase 2 crew actions, pure logic (src/turnaround/taskOps.js): input
 * validation, the action planner, the first-writer-wins merge, recorded times
 * across reopened tasks, delay constraints, transition and permission helpers
 * and the delay comment.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateTaskActionInput,
  normaliseTaskOps,
  recordedTimes,
  activeDelay,
  delayConstraints,
  planTaskAction,
  mergeTaskOps,
  withDelayCommentId,
  pickTransition,
  missingPermissions,
  delayCommentBody,
  delayCommentCandidates,
  taskActionOptions,
  MAX_EVENTS_PER_TASK,
  MAX_DELAYS_PER_TASK,
} from '../src/turnaround/taskOps.js';

const T0 = Date.parse('2026-12-11T10:00:00Z');
const MIN = 60 * 1000;
const at = (minutes) => new Date(T0 + minutes * MIN).toISOString();
const ms = (minutes) => T0 + minutes * MIN;
const REQ = '6f1c2b3a-1111-4222-8333-444455556666';
const REQ2 = '7a2d3c4b-1111-4222-8333-444455556666';
const user = { accountId: 'acc-1', displayName: 'Alex Kim' };
const other = { accountId: 'acc-2', displayName: 'Sam Lee' };

/** Asserts that `fn` throws a UserFacingError with the given code; returns the error. */
function throwsCode(fn, code) {
  let caught;
  assert.throws(fn, (error) => {
    caught = error;
    return error.userFacing === true && error.details?.code === code;
  });
  return caught;
}

/** A task snapshot as model.taskSnapshot builds it. */
function snapshot({ state = 'notStarted', ops = {}, scc = null, openBlockers = [] } = {}) {
  const normalised = normaliseTaskOps(ops, 'TURN-15');
  return {
    key: 'TURN-21',
    code: 'FUE',
    name: 'Refuelling',
    turnaroundKey: 'TURN-15',
    state,
    statusCategoryChangedAt: scc,
    ops: normalised,
    recorded: recordedTimes({ state, ops: normalised, statusCategoryChangedAt: scc }),
    openBlockers,
  };
}

const startInput = (extra = {}) => validateTaskActionInput('start', { turnaroundKey: 'TURN-15', taskKey: 'TURN-21', requestId: REQ, ...extra });
const completeInput = (extra = {}) => validateTaskActionInput('complete', { turnaroundKey: 'TURN-15', taskKey: 'TURN-21', requestId: REQ, ...extra });
const delayInput = (extra = {}) =>
  validateTaskActionInput('reportDelay', { turnaroundKey: 'TURN-15', taskKey: 'TURN-21', requestId: REQ, reasonCode: 'EQUIPMENT', minutes: 12, ...extra });

// --- Input validation --------------------------------------------------------------

test('input: a valid start is normalised; the offset defaults to now', () => {
  const input = validateTaskActionInput('start', { turnaroundKey: 'turn-15', taskKey: 'TURN-21', requestId: REQ.toUpperCase() });
  assert.deepEqual(input, { action: 'start', turnaroundKey: 'TURN-15', taskKey: 'TURN-21', requestId: REQ, startOffsetMin: 0, confirmOutOfSequence: false });
});

test('input: start offsets are limited to now, 2, 5 and 10 minutes ago', () => {
  for (const offset of [0, 2, 5, 10]) assert.equal(startInput({ startOffsetMin: offset }).startOffsetMin, offset);
  for (const offset of [1, 3, -2, 15, 2.5, 'soon']) {
    const error = throwsCode(() => startInput({ startOffsetMin: offset }), 'VALIDATION');
    assert.ok(error.details.fieldErrors.startOffsetMin);
  }
});

test('input: confirmation must be exactly true', () => {
  assert.equal(startInput({ confirmOutOfSequence: 'yes' }).confirmOutOfSequence, false);
  assert.equal(startInput({ confirmOutOfSequence: true }).confirmOutOfSequence, true);
});

test('input: keys and request id are checked', () => {
  const error = throwsCode(
    () => validateTaskActionInput('complete', { turnaroundKey: 'TURN 15', taskKey: 'x" OR 1=1', requestId: 'not-a-uuid' }),
    'VALIDATION',
  );
  assert.deepEqual(Object.keys(error.details.fieldErrors).sort(), ['requestId', 'taskKey', 'turnaroundKey']);
  throwsCode(() => validateTaskActionInput('launch', {}), 'VALIDATION');
});

test('input: delay reason, minutes and note', () => {
  assert.deepEqual(delayInput({ note: '  Truck at stand 9 \u0007 ' }), {
    action: 'reportDelay', turnaroundKey: 'TURN-15', taskKey: 'TURN-21', requestId: REQ,
    reasonCode: 'EQUIPMENT', minutes: 12, note: 'Truck at stand 9',
  });
  assert.equal(delayInput({ note: '' }).note, null);
  for (const minutes of [0, 121, 1.5, 'ten']) assert.ok(throwsCode(() => delayInput({ minutes }), 'VALIDATION').details.fieldErrors.minutes);
  assert.ok(throwsCode(() => delayInput({ reasonCode: 'LUNCH' }), 'VALIDATION').details.fieldErrors.reasonCode);
  assert.ok(throwsCode(() => delayInput({ reasonCode: 'OTHER' }), 'VALIDATION').details.fieldErrors.note);
  assert.ok(throwsCode(() => delayInput({ note: 'x'.repeat(501) }), 'VALIDATION').details.fieldErrors.note);
  assert.ok(throwsCode(() => delayInput({ note: 42 }), 'VALIDATION').details.fieldErrors.note);
  assert.equal(delayInput({ minutes: 1 }).minutes, 1);
  assert.equal(delayInput({ minutes: 120 }).minutes, 120);
});

test('options offered to the UI come from the validated constants', () => {
  const options = taskActionOptions();
  assert.deepEqual(options.startOffsetsMin, [0, 2, 5, 10]);
  assert.ok(options.delayReasons.some((reason) => reason.code === 'OTHER'));
});

// --- Planning Start ------------------------------------------------------------------

test('start: a waiting task moves to In Progress; the start is server time minus the offset', () => {
  const plan = planTaskAction({ input: startInput({ startOffsetMin: 5 }), snapshot: snapshot(), now: ms(20), user });
  assert.equal(plan.kind, 'apply');
  assert.equal(plan.transitionTo, 'indeterminate');
  assert.equal(plan.change.actualStart, at(15));
  assert.equal(plan.change.startRecordedAt, at(20));
  assert.equal(plan.change.startOffsetMin, 5);
  assert.equal(plan.change.by, 'acc-1');
  assert.equal(plan.change.outOfSequence, null);
});

test('start with unfinished blockers: refused until confirmed, then the override is recorded', () => {
  const blocked = snapshot({ openBlockers: [{ key: 'TURN-18', code: 'DEB', name: 'Deboarding' }] });
  const error = throwsCode(() => planTaskAction({ input: startInput(), snapshot: blocked, now: ms(8), user }), 'OUT_OF_SEQUENCE');
  assert.deepEqual(error.details.openBlockers.map((blocker) => blocker.code), ['DEB']);
  assert.match(error.message, /DEB Deboarding/);

  const plan = planTaskAction({ input: startInput({ confirmOutOfSequence: true }), snapshot: blocked, now: ms(8), user });
  assert.deepEqual(plan.change.outOfSequence, { confirmedBy: 'acc-1', confirmedByName: 'Alex Kim', confirmedAt: at(8), openBlockers: ['DEB'] });
});

test('start: already started with a recorded time is a no-op; In Progress set in Jira only records the time', () => {
  const started = snapshot({ state: 'inProgress', ops: { actualStart: at(10), startRecordedAt: at(10), startedByName: 'Sam Lee' }, scc: at(10) });
  const again = planTaskAction({ input: startInput(), snapshot: started, now: ms(12), user });
  assert.equal(again.kind, 'alreadyApplied');
  assert.match(again.message, /already started at 10:10 UTC by Sam Lee/);

  const movedInJira = planTaskAction({ input: startInput({ startOffsetMin: 2 }), snapshot: snapshot({ state: 'inProgress', scc: at(9) }), now: ms(12), user });
  assert.equal(movedInJira.kind, 'apply');
  assert.equal(movedInJira.transitionTo, null);
  assert.equal(movedInJira.change.actualStart, at(10));
});

test('start: a Done task is refused; a repeated request id is a no-op', () => {
  throwsCode(() => planTaskAction({ input: startInput(), snapshot: snapshot({ state: 'done' }), now: ms(30), user }), 'INVALID_STATE');
  const replay = snapshot({ ops: { events: [{ requestId: REQ, type: 'start' }] } });
  assert.equal(planTaskAction({ input: startInput(), snapshot: replay, now: ms(30), user }).kind, 'alreadyApplied');
});

// --- Planning Complete -----------------------------------------------------------------

test('complete: only a started task; server time; Done without a recorded finish records it', () => {
  throwsCode(() => planTaskAction({ input: completeInput(), snapshot: snapshot(), now: ms(20), user }), 'INVALID_STATE');

  const running = planTaskAction({ input: completeInput(), snapshot: snapshot({ state: 'inProgress', scc: at(10) }), now: ms(20), user });
  assert.equal(running.transitionTo, 'done');
  assert.equal(running.change.actualFinish, at(20));

  const doneInJira = planTaskAction({ input: completeInput(), snapshot: snapshot({ state: 'done', scc: at(19) }), now: ms(20), user });
  assert.equal(doneInJira.transitionTo, null);

  const recorded = snapshot({ state: 'done', ops: { actualFinish: at(19), finishedByName: 'Sam Lee' }, scc: at(19) });
  assert.match(planTaskAction({ input: completeInput(), snapshot: recorded, now: ms(20), user }).message, /already completed at 10:19 UTC by Sam Lee/);
});

// --- Planning Report delay ------------------------------------------------------------------

test('report delay: phase follows the state; Done is refused; the cap is enforced', () => {
  const waiting = planTaskAction({ input: delayInput(), snapshot: snapshot(), now: ms(10), user });
  assert.equal(waiting.transitionTo, null);
  assert.deepEqual(waiting.change.delay, {
    requestId: REQ, phase: 'start', reasonCode: 'EQUIPMENT', minutes: 12, note: null,
    reportedAt: at(10), reportedBy: 'acc-1', reportedByName: 'Alex Kim', commentId: null,
  });
  assert.equal(planTaskAction({ input: delayInput(), snapshot: snapshot({ state: 'inProgress' }), now: ms(10), user }).change.delay.phase, 'finish');
  throwsCode(() => planTaskAction({ input: delayInput(), snapshot: snapshot({ state: 'done' }), now: ms(10), user }), 'INVALID_STATE');

  const full = snapshot({ ops: { delays: Array.from({ length: MAX_DELAYS_PER_TASK }, (_, index) => ({ requestId: `r${index}`, phase: 'start', minutes: 1, reportedAt: at(index) })) } });
  throwsCode(() => planTaskAction({ input: delayInput(), snapshot: full, now: ms(30), user }), 'VALIDATION');
});

test('report delay retried: the stored delay is reused so the comment step can finish', () => {
  const stored = { requestId: REQ, phase: 'start', reasonCode: 'EQUIPMENT', minutes: 12, reportedAt: at(10), commentId: null };
  const plan = planTaskAction({ input: delayInput(), snapshot: snapshot({ ops: { delays: [stored], events: [{ requestId: REQ }] } }), now: ms(11), user });
  assert.equal(plan.kind, 'apply');
  assert.equal(plan.change.delay.reportedAt, at(10));
});

test('duplicate delay (live test 6): the active delay repeated with a new request id is not added', () => {
  const stored = { requestId: REQ, phase: 'start', reasonCode: 'STAFF', minutes: 10, note: 'Gate agent missing', reportedAt: at(10), reportedByName: 'Alex Kim' };
  const waiting = snapshot({ ops: { delays: [stored] } });
  const again = (extra = {}, now = ms(11)) =>
    planTaskAction({ input: delayInput({ requestId: REQ2, reasonCode: 'STAFF', minutes: 10, note: 'gate agent  MISSING ', ...extra }), snapshot: waiting, now, user });

  const duplicate = again();
  assert.equal(duplicate.kind, 'alreadyApplied');
  assert.match(duplicate.message, /already reported on FUE: Staff not available, 10 min, at 10:10 UTC by Alex Kim/);

  // Separate reports stay separate.
  assert.equal(again({ minutes: 15 }).kind, 'apply', 'revised minutes');
  assert.equal(again({ reasonCode: 'EQUIPMENT' }).kind, 'apply', 'other reason');
  assert.equal(again({ note: 'Second agent missing too' }).kind, 'apply', 'other note');
  assert.equal(again({}, ms(20)).kind, 'apply', 'the earlier delay has run out');
  assert.equal(
    planTaskAction({ input: delayInput({ requestId: REQ2, reasonCode: 'STAFF', minutes: 10, note: 'Gate agent missing' }), snapshot: snapshot({ state: 'inProgress', ops: { delays: [stored] } }), now: ms(11), user }).kind,
    'apply',
    'the task started: a finish delay is new',
  );

  // Only the active (latest) delay counts: repeating an older one makes it the latest again.
  const newer = { requestId: 'r-new', phase: 'start', reasonCode: 'EQUIPMENT', minutes: 5, note: null, reportedAt: at(10.5) };
  assert.equal(
    planTaskAction({ input: delayInput({ requestId: REQ2, reasonCode: 'STAFF', minutes: 10, note: 'Gate agent missing' }), snapshot: snapshot({ ops: { delays: [stored, newer] } }), now: ms(11), user }).kind,
    'apply',
  );

  // The merge checks the freshly read record too (stored from another screen meanwhile).
  const plan = planTaskAction({ input: delayInput({ requestId: REQ2, reasonCode: 'STAFF', minutes: 10 }), snapshot: snapshot(), now: ms(11), user });
  const otherScreen = { ...stored, note: null };
  const merged = mergeTaskOps(snapshot({ ops: { delays: [otherScreen] } }), plan.change);
  assert.equal(merged.outcome, 'alreadyApplied');
  assert.equal(merged.changed, false);
  assert.equal(merged.ops.delays.length, 1);
});

// --- Merging into the freshly read record (first writer wins) ---------------------------

test('merge start: writes the record and logs the event', () => {
  const plan = planTaskAction({ input: startInput({ startOffsetMin: 2 }), snapshot: snapshot(), now: ms(20), user });
  const result = mergeTaskOps(snapshot({ state: 'inProgress', scc: at(20) }), plan.change);
  assert.equal(result.outcome, 'applied');
  assert.equal(result.ops.actualStart, at(18));
  assert.equal(result.ops.startedByName, 'Alex Kim');
  assert.equal(result.ops.events.length, 1);
  assert.equal(result.ops.events[0].requestId, REQ);
});

test('merge start: someone else recorded a start first, so theirs is kept', () => {
  const plan = planTaskAction({ input: startInput(), snapshot: snapshot(), now: ms(20), user });
  const fresh = snapshot({ state: 'inProgress', scc: at(20), ops: { actualStart: at(19.9), startRecordedAt: at(19.9), startedByName: 'Sam Lee' } });
  const result = mergeTaskOps(fresh, plan.change);
  assert.equal(result.changed, false);
  assert.equal(result.outcome, 'alreadyApplied');
  assert.match(result.message, /Sam Lee/);
});

test('merge start: times from before a reopen are replaced and kept in the log', () => {
  const old = { actualStart: at(0), startRecordedAt: at(0), actualFinish: at(5), finishedByName: 'Sam Lee' };
  const plan = planTaskAction({ input: startInput(), snapshot: snapshot({ ops: old, scc: at(15) }), now: ms(20), user });
  // After the new transition Jira's status-change time is "now", so the old start is not valid any more.
  const result = mergeTaskOps(snapshot({ state: 'inProgress', scc: at(20), ops: old }), plan.change);
  assert.equal(result.outcome, 'applied');
  assert.equal(result.ops.actualStart, at(20));
  assert.equal(result.ops.actualFinish, null);
  assert.deepEqual(result.ops.events.at(-1).replaced, { actualStart: at(0), actualFinish: at(5) });
});

test('merge: a status changed in between is a conflict; events are capped', () => {
  const plan = planTaskAction({ input: startInput(), snapshot: snapshot(), now: ms(20), user });
  assert.equal(mergeTaskOps(snapshot({ state: 'notStarted' }), plan.change).outcome, 'conflict');

  const complete = planTaskAction({ input: completeInput(), snapshot: snapshot({ state: 'inProgress' }), now: ms(20), user });
  assert.equal(mergeTaskOps(snapshot({ state: 'inProgress' }), complete.change).outcome, 'conflict');

  const manyEvents = Array.from({ length: MAX_EVENTS_PER_TASK }, (_, index) => ({ requestId: `old-${index}` }));
  const result = mergeTaskOps(snapshot({ state: 'done', scc: at(20), ops: { events: manyEvents } }), complete.change);
  assert.equal(result.ops.events.length, MAX_EVENTS_PER_TASK);
  assert.equal(result.ops.events.at(-1).requestId, REQ);
  assert.equal(result.ops.events[0].requestId, 'old-1');
});

test('merge: the out-of-sequence override stays after a later normal start', () => {
  const override = { confirmedBy: 'acc-2', confirmedByName: 'Sam Lee', confirmedAt: at(5), openBlockers: ['DEB'] };
  const plan = planTaskAction({ input: { ...startInput(), requestId: REQ2 }, snapshot: snapshot({ scc: at(15), ops: { outOfSequence: override } }), now: ms(20), user });
  const result = mergeTaskOps(snapshot({ state: 'inProgress', scc: at(20), ops: { outOfSequence: override } }), plan.change);
  assert.deepEqual(result.ops.outOfSequence, override);
});

test('merge delay: added once; the phase follows the fresh state; comment id stored later', () => {
  const plan = planTaskAction({ input: delayInput(), snapshot: snapshot(), now: ms(10), user });
  const first = mergeTaskOps(snapshot({ state: 'inProgress', scc: at(9.9) }), plan.change);
  assert.equal(first.ops.delays.length, 1);
  assert.equal(first.ops.delays[0].phase, 'finish');

  const again = mergeTaskOps(snapshot({ ops: first.ops }), plan.change);
  assert.equal(again.changed, false);
  assert.equal(again.ops.delays.length, 1);

  assert.equal(withDelayCommentId(first.ops, REQ, 10031).delays[0].commentId, '10031');
});

// --- Recorded times and delays on the read path -------------------------------------

test('recorded times: current run only', () => {
  const ops = normaliseTaskOps({ actualStart: at(8), startRecordedAt: at(10), actualFinish: at(20) });
  // Entered In Progress when we recorded it (a second later): valid.
  assert.equal(recordedTimes({ state: 'inProgress', ops, statusCategoryChangedAt: at(10.02) }).actualStart, at(8));
  // Entered In Progress again 5 minutes later (reopened and restarted in Jira): stale.
  assert.equal(recordedTimes({ state: 'inProgress', ops, statusCategoryChangedAt: at(15) }).actualStart, null);
  // Done when we recorded the finish: both valid.
  assert.deepEqual(recordedTimes({ state: 'done', ops, statusCategoryChangedAt: at(20) }), { actualStart: at(8), actualFinish: at(20) });
  // Done in Jira later than our finish: finish stale, start still from this run.
  assert.deepEqual(recordedTimes({ state: 'done', ops, statusCategoryChangedAt: at(30) }), { actualStart: at(8), actualFinish: null });
  // To Do: nothing applies. Without the Jira field, records are trusted.
  assert.deepEqual(recordedTimes({ state: 'notStarted', ops, statusCategoryChangedAt: at(30) }), { actualStart: null, actualFinish: null });
  assert.equal(recordedTimes({ state: 'inProgress', ops, statusCategoryChangedAt: null }).actualStart, at(8));
  // Jira returns its own offset format; it is understood.
  assert.equal(recordedTimes({ state: 'inProgress', ops, statusCategoryChangedAt: '2026-12-11T05:10:01.000-0500' }).actualStart, at(8));
});

test('active delay: latest for the current state and run; constraints follow the phase', () => {
  const ops = normaliseTaskOps({
    delays: [
      { requestId: 'a', phase: 'start', minutes: 5, reportedAt: at(10) },
      { requestId: 'b', phase: 'start', minutes: 12, reportedAt: at(11) },
      { requestId: 'c', phase: 'finish', minutes: 8, reportedAt: at(25) },
    ],
  });
  const waiting = activeDelay({ state: 'notStarted', ops, statusCategoryChangedAt: null });
  assert.equal(waiting.requestId, 'b');
  assert.equal(waiting.expectedAt, at(23));
  assert.deepEqual(delayConstraints(waiting), { notBefore: at(23), finishNotBefore: null });

  const running = activeDelay({ state: 'inProgress', ops, statusCategoryChangedAt: at(20) });
  assert.equal(running.requestId, 'c');
  assert.deepEqual(delayConstraints(running), { notBefore: null, finishNotBefore: at(33) });

  // A start delay from before the task was reopened (entered To Do at +30) no longer counts.
  assert.equal(activeDelay({ state: 'notStarted', ops, statusCategoryChangedAt: at(30) }), null);
  assert.equal(activeDelay({ state: 'done', ops, statusCategoryChangedAt: null }), null);
  assert.deepEqual(delayConstraints(null), { notBefore: null, finishNotBefore: null });
});

// --- Jira helpers ------------------------------------------------------------------------

/** The TURN workflow as read live in M0: global transitions, including to the current status. */
const TURN_TRANSITIONS = [
  { id: '11', name: 'To Do', to: { statusCategory: { key: 'new' } }, hasScreen: false, isAvailable: true, fields: {} },
  { id: '21', name: 'In Progress', to: { statusCategory: { key: 'indeterminate' } }, hasScreen: false, isAvailable: true, fields: {} },
  { id: '31', name: 'Done', to: { statusCategory: { key: 'done' } }, hasScreen: false, isAvailable: true, fields: {} },
];

test('transitions: picked by status category, not name', () => {
  assert.deepEqual(pickTransition(TURN_TRANSITIONS, 'indeterminate'), { id: '21', name: 'In Progress' });
  assert.deepEqual(pickTransition(TURN_TRANSITIONS, 'done'), { id: '31', name: 'Done' });
  const renamed = [{ id: '99', name: 'Wheels moving', to: { statusCategory: { key: 'indeterminate' } }, fields: {} }];
  assert.equal(pickTransition(renamed, 'indeterminate').id, '99');
});

test('transitions: unavailable ones skipped; required fields and none at all refused', () => {
  throwsCode(() => pickTransition([], 'done'), 'NO_TRANSITION');
  throwsCode(() => pickTransition([{ ...TURN_TRANSITIONS[2], isAvailable: false }], 'done'), 'NO_TRANSITION');
  const needsResolution = [{ ...TURN_TRANSITIONS[2], fields: { resolution: { required: true, hasDefaultValue: false, name: 'Resolution' } } }];
  const error = throwsCode(() => pickTransition(needsResolution, 'done'), 'TRANSITION_NEEDS_FIELDS');
  assert.deepEqual(error.details.fields, ['Resolution']);
  // A required field with a default value is fine, and a usable alternative wins.
  const withDefault = [{ ...TURN_TRANSITIONS[2], fields: { resolution: { required: true, hasDefaultValue: true } } }];
  assert.equal(pickTransition(withDefault, 'done').id, '31');
  assert.equal(pickTransition([...needsResolution, { ...TURN_TRANSITIONS[2], id: '41' }], 'done').id, '41');
});

test('permissions: each action lists what is missing, by Jira name', () => {
  const viewer = { permissions: { TRANSITION_ISSUES: { havePermission: false }, EDIT_ISSUES: { havePermission: false }, ADD_COMMENTS: { havePermission: true } } };
  assert.deepEqual(missingPermissions('start', viewer), ['Transition work items', 'Edit work items']);
  assert.deepEqual(missingPermissions('reportDelay', viewer), ['Edit work items']);
  const member = { permissions: { TRANSITION_ISSUES: { havePermission: true }, EDIT_ISSUES: { havePermission: true }, ADD_COMMENTS: { havePermission: true } } };
  assert.deepEqual(missingPermissions('complete', member), []);
  assert.deepEqual(missingPermissions('complete', null), ['Transition work items', 'Edit work items']);
});

test('delay comment: readable, plain-text note, mention of the reporter, no empty text', () => {
  const delay = {
    requestId: REQ, phase: 'start', reasonCode: 'EQUIPMENT', minutes: 12, reportedAt: at(30),
    reportedBy: 'acc-1', reportedByName: 'Alex Kim', note: '[click](http://evil) *bold*',
  };
  const body = delayCommentBody({ task: { code: 'CAT', name: 'Catering' }, flightNumber: 'AI504', delay });
  const texts = [];
  const visit = (node) => {
    if (node.type === 'text') {
      assert.ok(node.text.length > 0, 'ADF text nodes must not be empty');
      assert.ok(!(node.marks ?? []).some((mark) => mark.type === 'link'), 'no links');
      texts.push(node.text);
    }
    (node.content ?? []).forEach(visit);
  };
  visit(body);
  const all = texts.join('');
  assert.match(all, /Catering \(CAT\), flight AI504, 12 min, Equipment not available\./);
  assert.match(all, /Expected to start no earlier than 10:42 UTC/);
  assert.ok(all.includes('[click](http://evil) *bold*'), 'the note is kept as literal text');
  const mention = body.content[1].content.find((node) => node.type === 'mention');
  assert.deepEqual(mention.attrs, { id: 'acc-1', text: '@Alex Kim' });
});

test('delay comment candidates: same author, created no earlier than the report', () => {
  const comments = [
    { id: 1, author: { accountId: 'acc-1' }, created: '2026-12-11T05:29:00.000-0500' }, // 10:29Z, before the report
    { id: 2, author: { accountId: 'acc-1' }, created: '2026-12-11T15:30:01.000+0530' }, // 10:00:01Z (wrong day part)
    { id: 3, author: { accountId: 'acc-1' }, created: '2026-12-11T10:30:02.000+0000' },
    { id: 4, author: { accountId: 'acc-2' }, created: '2026-12-11T10:30:03.000+0000' },
  ];
  assert.deepEqual(delayCommentCandidates(comments, { accountId: 'acc-1', reportedAt: at(30) }), ['3']);
});
