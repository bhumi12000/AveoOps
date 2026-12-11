/**
 * Phase 4: `simulateTaskDelay` (src/turnaround/turnaroundReader.js), the
 * "what if this task slips N more minutes?" what-if used by the Rovo
 * `what-if-task-delay` action. Same fixture style as phase2Forecast.test.mjs:
 * the real narrowbody template, on-block 10:45Z, off-block 11:25Z (40 min).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSchedule } from '../src/engine/schedule.js';
import { NARROWBODY_TEMPLATE } from '../src/turnaround/template.js';
import { buildTurnaroundView, taskProperty } from '../src/turnaround/model.js';
import { simulateTaskDelay } from '../src/turnaround/turnaroundReader.js';
import { UserFacingError } from '../src/turnaround/errors.js';

const ON_BLOCK_MS = Date.parse('2026-12-11T10:45:00Z');
const MINUTE_MS = 60 * 1000;
const ms = (minutes) => ON_BLOCK_MS + minutes * MINUTE_MS;
const at = (minutes) => new Date(ms(minutes)).toISOString();

const template = NARROWBODY_TEMPLATE;
const keyByCode = new Map(template.tasks.map((task, index) => [task.code, `TURN-${index + 3}`]));
const codeByKey = new Map([...keyByCode].map(([code, key]) => [key, code]));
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

/** At +10: CHK, BRG, DEB done; UNL and WAT running; everything else waiting. Same as phase2Forecast.test.mjs. */
const AT_TEN = {
  CHK: { category: 'done', changedAtMin: 2, ops: { actualStart: at(0), startRecordedAt: at(0), actualFinish: at(2) } },
  BRG: { category: 'done', changedAtMin: 4 },
  DEB: { category: 'done', changedAtMin: 10 },
  UNL: { category: 'indeterminate', changedAtMin: 2 },
  WAT: { category: 'indeterminate', changedAtMin: 2 },
};

test('a not-started task delayed enough to overtake the critical path pushes the whole forecast by the overage', () => {
  const view = viewAt(10, AT_TEN);
  assert.deepEqual(view.forecast.criticalPath, ['FUE', 'BOA', 'DOC', 'PSH'], "Catering (CAT) is not on it yet: it has a minute of slack");
  const before = view.tasks.find((task) => task.code === 'CAT'); // not started, planned 10-19
  const { task, before: beforeForecast, after } = simulateTaskDelay({ view, taskKey: before.key, extraMinutes: 10 });
  assert.equal(task.code, 'CAT');
  assert.deepEqual(beforeForecast, view.forecast, 'before is exactly the live forecast, untouched');
  // 1 of the 10 min is absorbed by Catering's own slack; the other 9 passes
  // through once it becomes the critical path.
  assert.equal(after.delayMin, view.forecast.delayMin + 9);
  assert.ok(after.criticalPath.includes('CAT'), after.criticalPath.join(','));
});

test('a running task delayed on its finish, within its slack, changes nothing off-block', () => {
  const view = viewAt(10, AT_TEN);
  const unl = view.tasks.find((task) => task.code === 'UNL'); // running, currently has slack against the FUE/BOA/DOC/PSH path
  const { after } = simulateTaskDelay({ view, taskKey: unl.key, extraMinutes: 5 });
  assert.equal(after.delayMin, view.forecast.delayMin);
  assert.ok(!after.criticalPath.includes('UNL'));
});

test('a delay on a non-critical task big enough to use up its slack moves the critical path onto it', () => {
  const view = viewAt(10, AT_TEN);
  const unl = view.tasks.find((task) => task.code === 'UNL');
  const { after } = simulateTaskDelay({ view, taskKey: unl.key, extraMinutes: 20 });
  assert.ok(after.delayMin > view.forecast.delayMin);
  assert.ok(after.criticalPath.includes('UNL'), after.criticalPath.join(','));
  assert.ok(after.criticalPath.includes('LOD'), 'Baggage and cargo loading (LOD) depends on UNL');
});

test('a Done task is refused, with a clear reason, and changes nothing', () => {
  const view = viewAt(10, AT_TEN);
  const chk = view.tasks.find((task) => task.code === 'CHK');
  assert.throws(() => simulateTaskDelay({ view, taskKey: chk.key, extraMinutes: 10 }), (error) => {
    assert.ok(error instanceof UserFacingError);
    assert.match(error.message, /already done/i);
    return true;
  });
});

test('an unknown task key, a non-positive number of minutes, and no forecast are each refused', () => {
  const view = viewAt(10, AT_TEN);
  assert.throws(() => simulateTaskDelay({ view, taskKey: 'TURN-999', extraMinutes: 10 }), UserFacingError);
  assert.throws(() => simulateTaskDelay({ view, taskKey: view.tasks[0].key, extraMinutes: 0 }), UserFacingError);
  assert.throws(() => simulateTaskDelay({ view, taskKey: view.tasks[0].key, extraMinutes: -5 }), UserFacingError);
  assert.throws(() => simulateTaskDelay({ view: { ...view, forecast: null }, taskKey: view.tasks[0].key, extraMinutes: 10 }), UserFacingError);
});

test('a what-if view cannot itself be simulated further', () => {
  const view = { ...viewAt(10, AT_TEN), simulation: { simulatedAt: at(20), observedAt: at(10), aheadMin: 10, saved: false } };
  assert.throws(() => simulateTaskDelay({ view, taskKey: view.tasks[0].key, extraMinutes: 10 }), UserFacingError);
});

test('pure and deterministic: the same view and inputs always give the same answer, and the view object itself is never mutated', () => {
  const view = viewAt(10, AT_TEN);
  const before = JSON.stringify(view);
  const cat = view.tasks.find((task) => task.code === 'CAT');
  const first = simulateTaskDelay({ view, taskKey: cat.key, extraMinutes: 12 });
  const second = simulateTaskDelay({ view, taskKey: cat.key, extraMinutes: 12 });
  assert.deepEqual(first.after, second.after);
  assert.equal(JSON.stringify(view), before, 'the input view was not changed');
});

test('an already-delayed task pushes further from its OWN current forecast, not from the plan', () => {
  const delays = [{ requestId: 'r1', phase: 'start', reasonCode: 'EQUIPMENT', minutes: 12, reportedAt: at(10) }];
  const view = viewAt(10, { ...AT_TEN, CAT: { ops: { delays } } }); // already forecast to start at +22, not +10
  const cat = view.tasks.find((task) => task.code === 'CAT');
  assert.equal(cat.activeDelay.minutes, 12);
  const { after } = simulateTaskDelay({ view, taskKey: cat.key, extraMinutes: 5 });
  // +12 (already reported) + 5 (hypothetical) = +17 total over the plan.
  assert.equal(after.delayMin, view.forecast.delayMin + 5);
});
