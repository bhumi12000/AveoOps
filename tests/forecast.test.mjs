/**
 * Live-forecast tests at the level of the detail view: Jira-shaped work items
 * in, forecast, flags and critical path out. Also proves the what-if
 * simulation is read-only.
 *
 * The fixture is the real narrowbody template, with task properties written by
 * the same `taskProperty` function the create flow uses, and the baseline plan
 * from the engine. On-block is 10:45 UTC, off-block 11:25 UTC (40 min):
 *
 *   CHK 0-2, BRG 2-4, DEB 4-10, FUE 10-20, CAT 10-19, CLN 10-19, BOA 20-32,
 *   UNL 2-11, LOD 11-22, WAT 2-10, DOC 32-35, PSH 35-38  (minutes after on-block)
 *
 * Planned off-block is +38 (2 min spare); critical path CHK BRG DEB FUE BOA DOC PSH.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSchedule } from '../src/engine/schedule.js';
import { NARROWBODY_TEMPLATE } from '../src/turnaround/template.js';
import { buildTurnaroundView, taskProperty, parseJiraDateTime, observedActualTimes } from '../src/turnaround/model.js';
import { refreshTurnaround, simulateTurnaround, validateSimulationTime } from '../src/turnaround/turnaroundReader.js';

const ON_BLOCK_MS = Date.parse('2026-12-11T10:45:00Z');
const MINUTE_MS = 60 * 1000;
/** Milliseconds at `minutes` after on-block. */
const ms = (minutes) => ON_BLOCK_MS + minutes * MINUTE_MS;
/** ISO time at `minutes` after on-block. */
const at = (minutes) => new Date(ms(minutes)).toISOString();

/**
 * A Jira-style date-time with a colon-less offset, the way Jira returns
 * `statuscategorychangedate`, e.g. "2026-12-11T16:11:00.000+0530".
 */
function jiraDateTime(msValue, offsetMin = 330) {
  const local = new Date(msValue + offsetMin * MINUTE_MS).toISOString().slice(0, 23);
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`;
}

const template = NARROWBODY_TEMPLATE;
const keyByCode = new Map(template.tasks.map((task, index) => [task.code, `TURN-${index + 3}`]));
const plan = computeSchedule({
  startAt: at(0),
  deadline: at(40),
  tasks: template.tasks.map((task) => ({ id: task.code, durationMin: task.durationMin, predecessors: task.predecessors })),
});

const turnaroundData = {
  flightNumber: 'AI504',
  stand: '12',
  aircraft: { registration: 'VT-ABC' },
  scheduledOnBlock: at(0),
  scheduledOffBlock: at(40),
  plannedOffBlock: plan.predictedEnd,
  setupComplete: true,
  tasks: template.tasks.map((task, index) => ({ code: task.code, key: keyByCode.get(task.code), id: String(10003 + index) })),
};

const CATEGORY_NAMES = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };

/**
 * The 12 task work items as Jira returns them.
 * @param {Record<string, {category: 'new'|'indeterminate'|'done', changedAtMin?: number}>} statuses
 *   By task code; tasks not listed are To Do. `changedAtMin` sets statuscategorychangedate.
 */
function taskIssues(statuses = {}) {
  return template.tasks.map((task) => {
    const { category = 'new', changedAtMin } = statuses[task.code] ?? {};
    const blockedBy = task.predecessors.map((code) => ({ type: { name: 'Blocks' }, inwardIssue: { key: keyByCode.get(code) } }));
    const blocks = template.tasks
      .filter((other) => other.predecessors.includes(task.code))
      .map((other) => ({ type: { name: 'Blocks' }, outwardIssue: { key: keyByCode.get(other.code) } }));
    return {
      key: keyByCode.get(task.code),
      fields: {
        summary: task.name,
        status: { name: CATEGORY_NAMES[category], statusCategory: { key: category } },
        issuelinks: [...blockedBy, ...blocks],
        statuscategorychangedate: changedAtMin === undefined ? jiraDateTime(ms(-60)) : jiraDateTime(ms(changedAtMin)),
      },
      properties: { 'aveoops-task': taskProperty({ task, plan, turnaroundKey: 'TURN-2' }) },
    };
  });
}

const parentIssue = {
  key: 'TURN-2',
  fields: { summary: 'AI504', status: { name: 'To Do', statusCategory: { key: 'new' } } },
  properties: { 'aveoops-turnaround': turnaroundData },
};

/** Builds the detail view as of `nowMin` minutes after on-block. */
function viewAt(nowMin, statuses) {
  return buildTurnaroundView({ key: 'TURN-2', parentIssue, data: turnaroundData, taskIssues: taskIssues(statuses), now: ms(nowMin) });
}
const row = (view, code) => view.tasks.find((task) => task.code === code);

// --- Jira date-times and the actual-time approximation ------------------------

test('parseJiraDateTime: reads Jira offsets with and without a colon, rejects junk', () => {
  assert.equal(parseJiraDateTime('2026-12-11T16:11:00.000+0530'), Date.parse('2026-12-11T10:41:00Z'));
  assert.equal(parseJiraDateTime('2026-12-11T10:41:00.000+0000'), Date.parse('2026-12-11T10:41:00Z'));
  assert.equal(parseJiraDateTime('2026-12-11T10:41:00.000-05:00'), Date.parse('2026-12-11T15:41:00Z'));
  assert.equal(parseJiraDateTime('2026-12-11T10:41:00Z'), Date.parse('2026-12-11T10:41:00Z'));
  assert.equal(parseJiraDateTime('not a date'), null);
  assert.equal(parseJiraDateTime(null), null);
  assert.equal(parseJiraDateTime(''), null);
});

test('actual times: recorded times win; a status change is used as an approximation; To Do ignores it', () => {
  const observedAt = ms(10);
  const changed = jiraDateTime(ms(5));
  const empty = { actualStart: null, actualFinish: null };

  assert.deepEqual(observedActualTimes({ state: 'inProgress', data: empty, statusCategoryChangedAt: changed, observedAt }), {
    actualStart: at(5), actualFinish: null, timeSource: 'statusChange',
  });
  assert.deepEqual(observedActualTimes({ state: 'inProgress', data: { actualStart: at(3) }, statusCategoryChangedAt: changed, observedAt }), {
    actualStart: at(3), actualFinish: null, timeSource: 'recorded',
  });
  assert.deepEqual(observedActualTimes({ state: 'done', data: empty, statusCategoryChangedAt: changed, observedAt }), {
    actualStart: null, actualFinish: at(5), timeSource: 'statusChange',
  });
  assert.deepEqual(observedActualTimes({ state: 'notStarted', data: empty, statusCategoryChangedAt: changed, observedAt }), {
    actualStart: null, actualFinish: null, timeSource: null,
  });
  // Missing field: unknown, so the engine falls back to its assumptions.
  assert.deepEqual(observedActualTimes({ state: 'inProgress', data: empty, statusCategoryChangedAt: undefined, observedAt }), {
    actualStart: null, actualFinish: null, timeSource: null,
  });
  // A Jira clock slightly ahead cannot put the start in the future.
  assert.equal(
    observedActualTimes({ state: 'inProgress', data: empty, statusCategoryChangedAt: jiraDateTime(ms(11)), observedAt }).actualStart,
    at(10),
  );
});

// --- Forecast scenarios --------------------------------------------------------

test('baseline: before on-block the forecast is the plan', () => {
  const view = viewAt(-10);
  assert.equal(view.forecast.predictedOffBlock, at(38));
  assert.equal(view.forecast.delayMin, -2);
  assert.deepEqual(view.forecast.criticalPath, ['CHK', 'BRG', 'DEB', 'FUE', 'BOA', 'DOC', 'PSH']);
  assert.equal(view.timesApproximated, false);
});

test('early In Progress: the start comes from the status change and no longer resets on refresh', () => {
  // The live case: Refuelling moved to In Progress at 10:41, 4 min before on-block,
  // while Deboarding had not even started.
  const statuses = { FUE: { category: 'indeterminate', changedAtMin: -4 } };
  const first = row(viewAt(-4, statuses), 'FUE');
  const later = row(viewAt(5, statuses), 'FUE'); // refreshed 9 minutes later

  for (const fue of [first, later]) {
    assert.equal(fue.forecastStart, at(-4));
    assert.equal(fue.forecastFinish, at(6));
    assert.equal(fue.actualStart, at(-4));
    assert.equal(fue.timeSource, 'statusChange');
    assert.equal(fue.slackMin, 16); // must finish by +22 (off-block minus BOA, DOC, PSH)
    assert.ok(fue.flags.includes('outOfSequence'), 'started before Deboarding was done');
  }
  assert.equal(viewAt(5, statuses).timesApproximated, true);

  // Without the Jira field, the old fallback applies: the start follows the clock.
  const noField = (nowMin) => {
    const issues = taskIssues(statuses);
    delete issues.find((issue) => issue.key === keyByCode.get('FUE')).fields.statuscategorychangedate;
    return row(buildTurnaroundView({ key: 'TURN-2', parentIssue, data: turnaroundData, taskIssues: issues, now: ms(nowMin) }), 'FUE');
  };
  assert.equal(noField(-4).forecastStart, at(-4));
  assert.equal(noField(5).forecastStart, at(5));
  assert.equal(noField(5).timeSource, null);
});

test('late start: a task not started after its planned start is flagged and pushes the forecast', () => {
  const view = viewAt(5); // 5 min after on-block and nothing has started
  const chk = row(view, 'CHK');
  assert.deepEqual(chk.flags, ['lateStart', 'behindPlan']);
  assert.equal(chk.forecastStart, at(5));
  assert.equal(view.forecast.predictedOffBlock, at(43)); // every task depends on CHK
  assert.equal(view.forecast.delayMin, 3);
});

/** A turnaround 15 min in: early tasks done on time, Deboarding still running (planned 4-10). */
const deboardingOverrun = {
  CHK: { category: 'done', changedAtMin: 2 },
  BRG: { category: 'done', changedAtMin: 4 },
  DEB: { category: 'indeterminate', changedAtMin: 4 },
  UNL: { category: 'done', changedAtMin: 11 },
  WAT: { category: 'done', changedAtMin: 10 },
  LOD: { category: 'indeterminate', changedAtMin: 11 },
};

test('overrun: a running task past its duration is flagged and its finish moves with the clock', () => {
  const view = viewAt(15, deboardingOverrun);
  const deb = row(view, 'DEB');
  assert.ok(deb.flags.includes('overrunning'));
  assert.ok(deb.flags.includes('behindPlan'));
  assert.equal(deb.forecastStart, at(4));
  assert.equal(deb.forecastFinish, at(15));
  // Done tasks use their status-change time as the finish.
  assert.equal(row(view, 'CHK').forecastFinish, at(2));
  assert.equal(row(view, 'CHK').slackMin, null);

  // Loading still within its duration (started 11, 11 min) is not overrunning.
  assert.equal(row(view, 'LOD').flags.includes('overrunning'), false);
});

test('overrun is measured from the actual start, not the plan', () => {
  // DEB started 3 min late (at 7, plan 4) and it is now 12: within its 6 minutes.
  const view = viewAt(12, { ...deboardingOverrun, DEB: { category: 'indeterminate', changedAtMin: 7 } });
  const deb = row(view, 'DEB');
  assert.equal(deb.flags.includes('overrunning'), false);
  assert.ok(deb.flags.includes('behindPlan'), 'its forecast finish (13) is after the planned finish (10)');
});

test('propagation: a 5-minute Deboarding overrun moves every dependent task and the off-block', () => {
  const view = viewAt(15, deboardingOverrun);
  const shift = (code) => (Date.parse(row(view, code).forecastStart) - Date.parse(row(view, code).plannedStart)) / MINUTE_MS;
  for (const code of ['FUE', 'CAT', 'CLN', 'BOA', 'DOC', 'PSH']) assert.equal(shift(code), 5, `${code} starts 5 min late`);
  assert.equal(view.forecast.predictedOffBlock, at(43));
  assert.equal(view.forecast.delayMin, 3);
  assert.ok(row(view, 'FUE').flags.includes('behindPlan'));
  assert.ok(row(view, 'PSH').flags.includes('behindPlan'));
  // Tasks on another branch are not pushed: Loading keeps its own times.
  assert.equal(row(view, 'LOD').forecastFinish, at(22));
});

test('critical path: late catering takes over from refuelling', () => {
  // 16 min in: Refuelling and Cleaning started on time at 10; Catering has not started.
  const view = viewAt(16, {
    CHK: { category: 'done', changedAtMin: 2 },
    BRG: { category: 'done', changedAtMin: 4 },
    DEB: { category: 'done', changedAtMin: 10 },
    UNL: { category: 'done', changedAtMin: 11 },
    WAT: { category: 'done', changedAtMin: 10 },
    LOD: { category: 'indeterminate', changedAtMin: 11 },
    FUE: { category: 'indeterminate', changedAtMin: 10 },
    CLN: { category: 'indeterminate', changedAtMin: 10 },
  });
  assert.deepEqual(view.forecast.criticalPath, ['CAT', 'BOA', 'DOC', 'PSH']);
  assert.equal(row(view, 'CAT').critical, true);
  assert.equal(row(view, 'FUE').critical, false);
  assert.ok(row(view, 'CAT').flags.includes('lateStart'));
  assert.equal(view.forecast.predictedOffBlock, at(43)); // CAT 16-25, BOA 25-37, DOC 37-40, PSH 40-43
});

// --- What-if simulation isolation ----------------------------------------------

/** Freezes an object and everything inside it, so any attempt to change it throws. */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/**
 * A fake Jira reader that records every call. It is wrapped in a Proxy, so
 * touching anything other than the two read functions fails the test.
 */
function recordingReader(statuses) {
  const calls = [];
  const issues = deepFreeze(taskIssues(statuses));
  const parent = deepFreeze(structuredClone(parentIssue));
  const target = {
    readTurnaroundIssue: async (key) => {
      calls.push(['readTurnaroundIssue', key]);
      return parent;
    },
    readTaskIssues: async (refs) => {
      calls.push(['readTaskIssues', refs.length]);
      return issues;
    },
  };
  const reader = new Proxy(target, {
    get(object, property) {
      if (!(property in object)) throw new Error(`The forecast code touched reader.${String(property)}, which does not exist`);
      return object[property];
    },
    set() {
      throw new Error('The forecast code tried to modify the reader');
    },
  });
  return { reader, calls };
}

function recordingStore() {
  const saved = [];
  return { saved, store: { save: async (key, forecast) => saved.push({ key, forecast }) } };
}

test('simulation: labelled, forecast at the simulated time, and nothing written anywhere', async () => {
  const { reader, calls } = recordingReader({});
  const { saved, store } = recordingStore();
  const clock = () => ms(-10); // really 10 min before on-block

  // Passing the store anyway must not matter: simulateTurnaround never uses it.
  const simulated = await simulateTurnaround({ key: 'TURN-2', reader, clock, simulateAt: at(5), forecastStore: store });

  assert.deepEqual(simulated.simulation, { simulatedAt: at(5), observedAt: at(-10), aheadMin: 15, saved: false });
  assert.equal(simulated.forecast.delayMin, 3); // "if nobody starts before +5, we leave 3 min late"
  assert.ok(row(simulated, 'CHK').flags.includes('lateStart'));
  assert.equal(saved.length, 0, 'a simulation must not write to the forecast cache');
  assert.deepEqual(calls, [['readTurnaroundIssue', 'TURN-2'], ['readTaskIssues', 12]], 'only the two Jira reads');
});

test('simulation does not disturb the live forecast that the refresh caches', async () => {
  const { reader } = recordingReader({});
  const { saved, store } = recordingStore();
  const clock = () => ms(-10);

  await simulateTurnaround({ key: 'TURN-2', reader, clock, simulateAt: at(20) });
  const live = await refreshTurnaround({ key: 'TURN-2', reader, forecastStore: store, clock });

  assert.equal(live.simulation, null);
  assert.equal(live.forecast.delayMin, -2);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].key, 'TURN-2');
  assert.equal(saved[0].forecast.delayMin, -2, 'the cache holds the live forecast, not the simulated one');
});

test('simulation: running tasks keep their status-change start; times are not re-based on the simulated clock', async () => {
  const { reader } = recordingReader(deboardingOverrun);
  const simulated = await simulateTurnaround({ key: 'TURN-2', reader, clock: () => ms(8), simulateAt: at(15) });
  const deb = row(simulated, 'DEB');
  assert.equal(deb.forecastStart, at(4));
  assert.equal(deb.forecastFinish, at(15));
  assert.ok(deb.flags.includes('overrunning'));
  assert.equal(simulated.forecast.delayMin, 3); // same as the real thing at +15
});

test('simulation time: now to 24 hours ahead only', () => {
  const now = ms(0);
  assert.equal(validateSimulationTime(at(30), now), ms(30));
  assert.equal(validateSimulationTime(new Date(now - 30 * 1000).toISOString(), now), now, 'a moment ago counts as now');
  assert.throws(() => validateSimulationTime(at(-10), now), /only look ahead/);
  assert.throws(() => validateSimulationTime(at(24 * 60 + 1), now), /at most 24 hours/);
  assert.throws(() => validateSimulationTime('soon', now), /Enter the time/);
  assert.throws(() => validateSimulationTime(undefined, now), /Enter the time/);
});

test('simulation rejects a bad time before reading Jira', async () => {
  const { reader, calls } = recordingReader({});
  await assert.rejects(simulateTurnaround({ key: 'TURN-2', reader, clock: () => ms(0), simulateAt: at(-30) }), /only look ahead/);
  assert.equal(calls.length, 0);
});
