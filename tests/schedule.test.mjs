/**
 * Unit tests for the schedule engine (src/engine/schedule.js).
 * Run with `npm test` (Node's built-in test runner; no extra packages).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSchedule, topologicalOrder, ScheduleError } from '../src/engine/schedule.js';
import { NARROWBODY_TEMPLATE } from '../src/turnaround/template.js';

const ON_BLOCK = '2026-12-11T10:00:00.000Z';
const OFF_BLOCK = '2026-12-11T10:40:00.000Z';
const at = (minutes) => new Date(Date.parse(ON_BLOCK) + minutes * 60000).toISOString();

/** The narrowbody template as engine tasks, optionally with per-task overrides. */
function templateTasks(overrides = {}) {
  return NARROWBODY_TEMPLATE.tasks.map((task) => ({
    id: task.code,
    durationMin: task.durationMin,
    predecessors: task.predecessors,
    ...(overrides[task.code] ?? {}),
  }));
}

test('plans the narrowbody template: 38 minutes, 2 minutes of slack against a 40-minute slot', () => {
  const plan = computeSchedule({ startAt: ON_BLOCK, deadline: OFF_BLOCK, tasks: templateTasks() });

  assert.equal(plan.predictedEnd, at(38));
  assert.equal(plan.delayMin, -2);
  assert.deepEqual(plan.criticalPath, ['CHK', 'BRG', 'DEB', 'FUE', 'BOA', 'DOC', 'PSH']);

  // Spot-check the forward pass: boarding waits for fuel (ends at 20), not catering (19).
  assert.equal(plan.tasks.FUE.finish, at(20));
  assert.equal(plan.tasks.CAT.finish, at(19));
  assert.equal(plan.tasks.BOA.start, at(20));
  // And the backward pass: catering can slip 3 minutes before the departure moves.
  assert.equal(plan.tasks.CAT.slackMin, 3);
  assert.equal(plan.tasks.FUE.slackMin, 2);
  assert.equal(plan.tasks.CAT.critical, false);
});

test('propagates a late catering task to boarding, paperwork and pushback', () => {
  // 25 minutes after on-block: everything up to deboarding is done, catering
  // started late at +22 and has 9 minutes of work, fuel and cleaning are done.
  const now = at(25);
  const done = { state: 'done' };
  const forecast = computeSchedule({
    startAt: ON_BLOCK,
    deadline: OFF_BLOCK,
    now,
    tasks: templateTasks({
      CHK: done, BRG: done, DEB: done, UNL: done, WAT: done, FUE: done, CLN: done,
      CAT: { state: 'inProgress', actualStart: at(22) },
      LOD: { state: 'inProgress', actualStart: at(11) },
    }),
  });

  // Catering ends at 31, boarding 31-43, paperwork to 46, pushback to 49.
  assert.equal(forecast.tasks.CAT.finish, at(31));
  assert.equal(forecast.tasks.BOA.start, at(31));
  assert.equal(forecast.predictedEnd, at(49));
  assert.equal(forecast.delayMin, 9);
  assert.deepEqual(forecast.criticalPath, ['CAT', 'BOA', 'DOC', 'PSH']);
  // Finished tasks are never critical and have no slack.
  assert.equal(forecast.tasks.FUE.slackMin, null);
  assert.equal(forecast.tasks.FUE.critical, false);
});

test('a task that has not started cannot start in the past', () => {
  const forecast = computeSchedule({
    startAt: ON_BLOCK,
    deadline: OFF_BLOCK,
    now: at(5),
    tasks: [{ id: 'A', durationMin: 10 }],
  });
  assert.equal(forecast.tasks.A.start, at(5));
  assert.equal(forecast.tasks.A.finish, at(15));
});

test('a running task that overruns is predicted to finish no earlier than now', () => {
  const forecast = computeSchedule({
    startAt: ON_BLOCK,
    now: at(30),
    tasks: [{ id: 'A', durationMin: 10, state: 'inProgress', actualStart: at(0) }],
  });
  assert.equal(forecast.tasks.A.finish, at(30));
  // Without a deadline, slack is measured against the predicted end.
  assert.equal(forecast.delayMin, null);
  assert.equal(forecast.tasks.A.slackMin, 0);
});

test('a finished task keeps its recorded finish time', () => {
  const forecast = computeSchedule({
    startAt: ON_BLOCK,
    tasks: [
      { id: 'A', durationMin: 10, state: 'done', actualStart: at(0), actualFinish: at(4) },
      { id: 'B', durationMin: 5, predecessors: ['A'] },
    ],
  });
  assert.equal(forecast.tasks.B.start, at(4));
  assert.equal(forecast.predictedEnd, at(9));
});

test('dependencies on unknown tasks are ignored with a warning', () => {
  const forecast = computeSchedule({ startAt: ON_BLOCK, tasks: [{ id: 'A', durationMin: 5, predecessors: ['GONE'] }] });
  assert.equal(forecast.tasks.A.start, ON_BLOCK);
  assert.equal(forecast.warnings.length, 1);
});

test('dependency loops are rejected with the tasks involved', () => {
  assert.throws(
    () => topologicalOrder([
      { id: 'A', predecessors: ['C'] },
      { id: 'B', predecessors: ['A'] },
      { id: 'C', predecessors: ['B'] },
      { id: 'D', predecessors: [] },
    ]),
    (error) => error instanceof ScheduleError && error.details.cycle.join() === 'A,B,C',
  );
});

test('invalid input is rejected', () => {
  assert.throws(() => computeSchedule({ startAt: null, tasks: [] }), ScheduleError);
  assert.throws(() => computeSchedule({ startAt: ON_BLOCK, tasks: [{ id: 'A', durationMin: -1 }] }), ScheduleError);
  assert.throws(() => computeSchedule({ startAt: ON_BLOCK, tasks: [{ id: 'A', durationMin: 1 }, { id: 'A', durationMin: 1 }] }), ScheduleError);
  assert.throws(() => computeSchedule({ startAt: 'not a date', tasks: [] }), ScheduleError);
});

test('an empty turnaround ends when it starts', () => {
  const forecast = computeSchedule({ startAt: ON_BLOCK, deadline: OFF_BLOCK, tasks: [] });
  assert.equal(forecast.predictedEnd, ON_BLOCK);
  assert.deepEqual(forecast.criticalPath, []);
});
