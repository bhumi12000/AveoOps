/**
 * Phase 2 at the level of the detail view: recorded crew times and delay
 * reports, stored in `aveoops-task-ops`, flowing into the forecast, flags and
 * critical path. Same fixture style as forecast.test.mjs: the real narrowbody
 * template, on-block 10:45 UTC, off-block 11:25 UTC (40 min).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSchedule } from '../src/engine/schedule.js';
import { NARROWBODY_TEMPLATE } from '../src/turnaround/template.js';
import { buildTurnaroundView, taskProperty, taskSnapshot } from '../src/turnaround/model.js';

const ON_BLOCK_MS = Date.parse('2026-12-11T10:45:00Z');
const MINUTE_MS = 60 * 1000;
const ms = (minutes) => ON_BLOCK_MS + minutes * MINUTE_MS;
const at = (minutes) => new Date(ms(minutes)).toISOString();
const minutesOf = (iso) => Math.round(((Date.parse(iso) - ON_BLOCK_MS) / MINUTE_MS) * 10) / 10;

const template = NARROWBODY_TEMPLATE;
const keyByCode = new Map(template.tasks.map((task, index) => [task.code, `TURN-${index + 3}`]));
const plan = computeSchedule({
  startAt: at(0),
  deadline: at(40),
  tasks: template.tasks.map((task) => ({ id: task.code, durationMin: task.durationMin, predecessors: task.predecessors })),
});
const data = {
  flightNumber: 'AI504', stand: '12', aircraft: { registration: 'VT-ABC' },
  scheduledOnBlock: at(0), scheduledOffBlock: at(40), plannedOffBlock: plan.predictedEnd, setupComplete: true,
  tasks: template.tasks.map((task, index) => ({ code: task.code, key: keyByCode.get(task.code), id: String(10003 + index) })),
};
const CATEGORY_NAMES = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };

/**
 * Task work items. `statuses[code]` = { category, changedAtMin, ops }.
 * `ops` is the `aveoops-task-ops` property value (omitted = none, as in Phase 1).
 */
function issues(statuses = {}) {
  return template.tasks.map((task) => {
    const { category = 'new', changedAtMin = -60, ops } = statuses[task.code] ?? {};
    return {
      key: keyByCode.get(task.code),
      fields: {
        summary: task.name,
        status: { name: CATEGORY_NAMES[category], statusCategory: { key: category } },
        issuelinks: task.predecessors.map((code) => ({ type: { name: 'Blocks' }, inwardIssue: { key: keyByCode.get(code) } })),
        statuscategorychangedate: at(changedAtMin),
      },
      properties: {
        'aveoops-task': taskProperty({ task, plan, turnaroundKey: 'TURN-2' }),
        ...(ops ? { 'aveoops-task-ops': ops } : {}),
      },
    };
  });
}
const parentIssue = { key: 'TURN-2', fields: { summary: 'AI504', status: { name: 'To Do', statusCategory: { key: 'new' } } } };
const viewAt = (nowMin, statuses) => buildTurnaroundView({ key: 'TURN-2', parentIssue, data, taskIssues: issues(statuses), now: ms(nowMin) });
const row = (view, code) => view.tasks.find((task) => task.code === code);

/** Statuses at +10: the first three tasks are done, unloading and water are running. */
const AT_TEN = {
  CHK: { category: 'done', changedAtMin: 2, ops: { actualStart: at(0), startRecordedAt: at(0), actualFinish: at(2) } },
  BRG: { category: 'done', changedAtMin: 4 },
  DEB: { category: 'done', changedAtMin: 10 },
  UNL: { category: 'indeterminate', changedAtMin: 2 },
  WAT: { category: 'indeterminate', changedAtMin: 2 },
};

test('without any ops property the Phase 1 results are unchanged', () => {
  const view = viewAt(-5);
  assert.equal(minutesOf(view.forecast.predictedOffBlock), 38);
  assert.deepEqual(view.forecast.criticalPath, ['CHK', 'BRG', 'DEB', 'FUE', 'BOA', 'DOC', 'PSH']);
  assert.ok(view.tasks.every((task) => task.activeDelay === null && task.delays.length === 0 && task.outOfSequenceOverride === null));
  assert.equal(view.observedAt, at(-5));
});

test('a recorded (backdated) start beats the status-change approximation', () => {
  // Refuelling moved to In Progress at +12 (status change), but the crew recorded "started 2 min ago" at +12.
  const view = viewAt(13, {
    ...AT_TEN,
    FUE: { category: 'indeterminate', changedAtMin: 12, ops: { actualStart: at(10), startRecordedAt: at(12), startOffsetMin: 2, startedByName: 'Alex Kim' } },
  });
  const fue = row(view, 'FUE');
  assert.equal(fue.timeSource, 'recorded');
  assert.equal(minutesOf(fue.actualStart), 10);
  assert.equal(minutesOf(fue.forecastFinish), 20);
  assert.equal(fue.startedByName, 'Alex Kim');
  assert.equal(fue.startOffsetMin, 2);
  assert.equal(view.timesApproximated, true, 'the other running tasks are still approximations');
});

test('a reopened task ignores its old recorded start and falls back to the approximation', () => {
  const view = viewAt(25, {
    ...AT_TEN,
    FUE: { category: 'indeterminate', changedAtMin: 20, ops: { actualStart: at(10), startRecordedAt: at(10), startedByName: 'Alex Kim' } },
  });
  const fue = row(view, 'FUE');
  assert.equal(fue.timeSource, 'statusChange');
  assert.equal(minutesOf(fue.actualStart), 20);
  assert.equal(fue.startedByName, null);
});

test('demo scenario: catering reports 12 min at +10, the departure slips 9 min and the critical path moves', () => {
  const view = viewAt(10, {
    ...AT_TEN,
    CAT: { ops: { delays: [{ requestId: 'r1', phase: 'start', reasonCode: 'EQUIPMENT', minutes: 12, reportedAt: at(10), reportedByName: 'Alex Kim', note: 'Truck at stand 9' }] } },
  });
  const cat = row(view, 'CAT');
  assert.equal(minutesOf(cat.forecastStart), 22);
  assert.equal(minutesOf(cat.forecastFinish), 31);
  assert.ok(cat.flags.includes('delayReported'));
  assert.equal(cat.activeDelay.reasonLabel, 'Equipment not available');
  assert.equal(minutesOf(cat.activeDelay.expectedAt), 22);
  assert.equal(cat.delays.length, 1);
  assert.equal(minutesOf(view.forecast.predictedOffBlock), 49);
  assert.equal(view.forecast.delayMin, 9);
  assert.deepEqual(view.forecast.criticalPath, ['CAT', 'BOA', 'DOC', 'PSH']);
});

test('once the delayed task starts, its start delay stops applying', () => {
  const delays = [{ requestId: 'r1', phase: 'start', reasonCode: 'EQUIPMENT', minutes: 12, reportedAt: at(10) }];
  const view = viewAt(15, {
    ...AT_TEN,
    CAT: { category: 'indeterminate', changedAtMin: 15, ops: { delays, actualStart: at(15), startRecordedAt: at(15) } },
  });
  const cat = row(view, 'CAT');
  assert.equal(cat.activeDelay, null);
  assert.ok(!cat.flags.includes('delayReported'));
  assert.equal(minutesOf(cat.forecastFinish), 24);
  assert.equal(cat.delays.length, 1, 'the history is still shown');
});

test('a delay on a running task extends it and its successors', () => {
  const view = viewAt(12, {
    ...AT_TEN,
    FUE: {
      category: 'indeterminate', changedAtMin: 10,
      ops: { actualStart: at(10), startRecordedAt: at(10), delays: [{ requestId: 'r2', phase: 'finish', reasonCode: 'EQUIPMENT', minutes: 15, reportedAt: at(12) }] },
    },
  });
  assert.equal(minutesOf(row(view, 'FUE').forecastFinish), 27);
  assert.equal(minutesOf(row(view, 'BOA').forecastStart), 27);
});

test('a confirmed out-of-sequence start stays flagged after the blockers finish', () => {
  const override = { confirmedBy: 'acc-1', confirmedByName: 'Alex Kim', confirmedAt: at(8), openBlockers: ['DEB'] };
  const view = viewAt(12, { ...AT_TEN, CLN: { category: 'indeterminate', changedAtMin: 8, ops: { actualStart: at(8), startRecordedAt: at(8), outOfSequence: override } } });
  const cln = row(view, 'CLN');
  assert.ok(cln.flags.includes('outOfSequenceConfirmed'));
  assert.ok(!cln.flags.includes('outOfSequence'), 'Deboarding is Done now, so the live flag is gone');
  assert.deepEqual(cln.outOfSequenceOverride, { confirmedByName: 'Alex Kim', confirmedAt: at(8), openBlockers: ['DEB'] });
});

test('task snapshot for actions: state, recorded times and only the open blockers', () => {
  const all = issues({ ...AT_TEN });
  const boarding = all.find((issue) => issue.key === keyByCode.get('BOA'));
  const snap = taskSnapshot(boarding, all);
  assert.equal(snap.code, 'BOA');
  assert.equal(snap.state, 'notStarted');
  assert.equal(snap.turnaroundKey, 'TURN-2');
  assert.deepEqual(snap.openBlockers.map((blocker) => blocker.code).sort(), ['CAT', 'CLN', 'FUE']);

  const chocks = taskSnapshot(all.find((issue) => issue.key === keyByCode.get('CHK')), all);
  assert.equal(chocks.state, 'done');
  assert.deepEqual(chocks.recorded, { actualStart: at(0), actualFinish: at(2) });
  assert.deepEqual(chocks.openBlockers, []);
});
