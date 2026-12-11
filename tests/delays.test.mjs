/**
 * Engine tests for Phase 2 delay reports: `notBefore` (a task waiting to start
 * cannot start before it) and `finishNotBefore` (a running task cannot finish
 * before it). Times are minutes after on-block.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSchedule } from '../src/engine/schedule.js';
import { NARROWBODY_TEMPLATE } from '../src/turnaround/template.js';

const T0 = Date.parse('2026-12-11T10:00:00Z');
const at = (minutes) => new Date(T0 + minutes * 60 * 1000).toISOString();
const minutesOf = (iso) => (Date.parse(iso) - T0) / 60000;

/** The template as engine input, with per-task overrides by code. */
function tasks(overrides = {}) {
  return NARROWBODY_TEMPLATE.tasks.map((task) => ({
    id: task.code,
    durationMin: task.durationMin,
    predecessors: task.predecessors,
    ...(overrides[task.code] ?? {}),
  }));
}

const run = (overrides, nowMin = null) =>
  computeSchedule({ startAt: at(0), deadline: at(40), now: nowMin === null ? null : at(nowMin), tasks: tasks(overrides) });

test('no delay constraints: results are exactly the Phase 1 plan', () => {
  const plain = run({});
  const withNulls = run(Object.fromEntries(NARROWBODY_TEMPLATE.tasks.map((task) => [task.code, { notBefore: null, finishNotBefore: null }])));
  assert.deepEqual(withNulls, plain);
  assert.equal(minutesOf(plain.predictedEnd), 38);
});

test('notBefore: a reported start delay pushes the task and everything after it', () => {
  // Catering could start at +10; a 12-minute delay reported at +10 means not before +22.
  const result = run({ CAT: { notBefore: at(22) } });
  assert.equal(minutesOf(result.tasks.CAT.start), 22);
  assert.equal(minutesOf(result.tasks.CAT.finish), 31);
  assert.equal(minutesOf(result.tasks.BOA.start), 31);
  assert.equal(minutesOf(result.predictedEnd), 49);
  assert.equal(result.delayMin, 9);
  assert.deepEqual(result.criticalPath, ['CAT', 'BOA', 'DOC', 'PSH']);
});

test('notBefore earlier than the task could start anyway changes nothing', () => {
  assert.deepEqual(run({ CAT: { notBefore: at(5) } }).tasks.CAT, run({}).tasks.CAT);
});

test('finishNotBefore: a delay on a running task extends its finish', () => {
  // Refuelling started at +10 (10 min). At +12 the fueller reports 15 more minutes: not before +27.
  const result = run({ CHK: { state: 'done', actualFinish: at(2) }, BRG: { state: 'done', actualFinish: at(4) },
    DEB: { state: 'done', actualFinish: at(10) },
    FUE: { state: 'inProgress', actualStart: at(10), finishNotBefore: at(27) } }, 12);
  assert.equal(minutesOf(result.tasks.FUE.start), 10);
  assert.equal(minutesOf(result.tasks.FUE.finish), 27);
  assert.equal(minutesOf(result.tasks.BOA.start), 27);
  assert.equal(minutesOf(result.predictedEnd), 45);
});

test('constraints only apply in their own state', () => {
  // A finished task keeps its real times whatever constraints are passed.
  const result = run({ CHK: { state: 'done', actualStart: at(0), actualFinish: at(2), notBefore: at(30), finishNotBefore: at(30) } }, 3);
  assert.equal(minutesOf(result.tasks.CHK.finish), 2);
  // notBefore is ignored for a running task; finishNotBefore for one not started.
  const running = run({ CHK: { state: 'inProgress', actualStart: at(0), notBefore: at(30) } }, 1);
  assert.equal(minutesOf(running.tasks.CHK.finish), 2);
  const waiting = run({ CAT: { finishNotBefore: at(35) } });
  assert.equal(minutesOf(waiting.tasks.CAT.finish), 19);
});
