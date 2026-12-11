/**
 * Reading a turnaround and forecasting it: the normal refresh, and the
 * read-only "what-if" simulation.
 *
 * This module is pure: it makes no Forge or network calls itself. The Jira
 * reads and the forecast cache are passed in by service.js, which lets the
 * unit tests (tests/forecast.test.mjs) swap them for fakes and prove what each
 * path can and cannot touch.
 *
 * Isolation by design: `simulateTurnaround` is only ever given a `reader`
 * (two read functions) and a clock. It has no parameter for the forecast
 * cache, and the reader offers no way to write to Jira, so a simulation has
 * nothing it could write with, whatever the code below it does.
 */
import { PROPERTY_KEYS } from '../config.js';
import { UserFacingError, buildTurnaroundView } from './model.js';
import { computeSchedule, ScheduleError, TASK_STATES } from '../engine/schedule.js';

const MINUTE_MS = 60 * 1000;

/** How far ahead a what-if simulation may look. */
export const MAX_SIMULATION_AHEAD_MIN = 24 * 60;

/**
 * A simulated time may be this far before the real time, so that a form value
 * picked a few seconds ago (and rounded down to the minute) is still accepted.
 */
const SIMULATION_PAST_TOLERANCE_MS = 2 * MINUTE_MS;

/**
 * @typedef {object} TurnaroundReader Read-only access to Jira.
 * @property {(key: string) => Promise<object>} readTurnaroundIssue The Turnaround
 *   work item with fields summary and status, and its `aveoops-turnaround` property.
 * @property {(refs: Array<{key: string, id: string}>) => Promise<Array<object>>} readTaskIssues
 *   The task work items with summary, status, issuelinks, statuscategorychangedate
 *   and the `aveoops-task` property.
 */

/**
 * Checks the simulated time for a what-if run.
 *
 * Only the present and future are allowed. A simulation keeps every task in
 * its current Jira status and moves the clock on. Going back in time would
 * need each task's status history, which Jira's current state does not give,
 * so a past time would produce a misleading forecast.
 *
 * @param {unknown} simulateAt ISO 8601 date-time.
 * @param {number} now Real current time (ms).
 * @returns {number} The simulated time (ms), never earlier than `now`.
 */
export function validateSimulationTime(simulateAt, now) {
  const simulatedMs = typeof simulateAt === 'string' ? Date.parse(simulateAt) : Number.NaN;
  if (Number.isNaN(simulatedMs)) {
    throw new UserFacingError('Enter the time to simulate.', { fieldErrors: { simulateAt: 'Enter a date and time.' } });
  }
  if (simulatedMs < now - SIMULATION_PAST_TOLERANCE_MS) {
    throw new UserFacingError('A what-if simulation can only look ahead from now.', {
      fieldErrors: { simulateAt: 'Pick a time from now onwards.' },
    });
  }
  if (simulatedMs > now + MAX_SIMULATION_AHEAD_MIN * MINUTE_MS) {
    throw new UserFacingError(`A what-if simulation can look at most ${MAX_SIMULATION_AHEAD_MIN / 60} hours ahead.`, {
      fieldErrors: { simulateAt: `Pick a time within ${MAX_SIMULATION_AHEAD_MIN / 60} hours.` },
    });
  }
  // Within the tolerance, treat "a moment ago" as now.
  return Math.max(simulatedMs, now);
}

/**
 * Reads a turnaround and its tasks from Jira and builds the detail view.
 *
 * @param {object} params
 * @param {string} params.key Turnaround work item key.
 * @param {TurnaroundReader} params.reader
 * @param {number} params.now Time to forecast at (ms).
 * @param {number} params.observedAt Real time the work items were read (ms).
 */
async function loadTurnaroundView({ key, reader, now, observedAt }) {
  const parentIssue = await reader.readTurnaroundIssue(key);
  const data = parentIssue?.properties?.[PROPERTY_KEYS.turnaround];
  if (!data) throw new UserFacingError(`${key} is not an AveoOps turnaround.`);

  const taskIssues = await reader.readTaskIssues(data.tasks ?? []);
  return buildTurnaroundView({ key: parentIssue.key, parentIssue, data, taskIssues, now, observedAt });
}

/**
 * The normal refresh: forecast at the real current time and save the result
 * to the forecast cache, which the turnaround list (and later Rovo) reads.
 *
 * @param {object} params
 * @param {string} params.key
 * @param {TurnaroundReader} params.reader
 * @param {{ save: (key: string, forecast: object) => Promise<void> }} params.forecastStore
 * @param {() => number} params.clock Returns the current time (ms).
 */
export async function refreshTurnaround({ key, reader, forecastStore, clock }) {
  const now = clock();
  const view = await loadTurnaroundView({ key, reader, now, observedAt: now });
  if (view.forecast) await forecastStore.save(view.key, view.forecast);
  return { ...view, simulation: null };
}

/**
 * The what-if simulation: "if nothing changes in Jira until `simulateAt`,
 * what will the forecast be then?"
 *
 * Every task keeps its current Jira status. Tasks not started by then are late
 * starts, running tasks may overrun, and the delays flow down the Blocks links
 * to the predicted off-block time and the critical path.
 *
 * Read-only: Jira is only read, and nothing is cached or stored. The result
 * is marked `simulation` so the page labels it clearly.
 *
 * @param {object} params
 * @param {string} params.key
 * @param {TurnaroundReader} params.reader
 * @param {() => number} params.clock Returns the real current time (ms).
 * @param {unknown} params.simulateAt ISO 8601 time to simulate.
 */
export async function simulateTurnaround({ key, reader, clock, simulateAt }) {
  const observedAt = clock();
  const simulatedNow = validateSimulationTime(simulateAt, observedAt);
  const view = await loadTurnaroundView({ key, reader, now: simulatedNow, observedAt });
  return {
    ...view,
    simulation: {
      simulatedAt: new Date(simulatedNow).toISOString(),
      observedAt: new Date(observedAt).toISOString(),
      aheadMin: Math.round((simulatedNow - observedAt) / MINUTE_MS),
      saved: false,
    },
  };
}

/**
 * Phase 4: "what if this task slips N more minutes from now?" Unlike
 * `simulateTurnaround` above, this never touches Jira at all: it takes the
 * turnaround view the caller already has (the live page's own view, or
 * whatever a Rovo action just read) and reruns the schedule engine on it in
 * memory. There is no `reader`, no clock and no store parameter here, so
 * there is nothing this function could write with, by construction — the
 * same invariant `simulateTurnaround` keeps by never being given a writer,
 * taken one step further.
 *
 * It rebuilds the engine's input array from `view.tasks` rather than reading
 * Jira again: each row's `blockedBy`, `state`, `actualStart`/`actualFinish`
 * and `plannedDurationMin` are exactly what `buildTurnaroundView` fed the
 * engine, and `activeDelay.expectedAt` already carries whatever constraint
 * a real delay report is applying, so the reconstructed baseline recomputes
 * to the SAME forecast the live view already shows (checked by the tests).
 *
 * @param {object} params
 * @param {object} params.view A live turnaround view (never a `simulation`
 *   one: what-if on a what-if is refused, same rule as the engine itself).
 * @param {string} params.taskKey The task's work item key (e.g. "TURN-35").
 * @param {number} params.extraMinutes How many more minutes it slips (> 0).
 * @returns {{ task: { key: string, code: string, state: string },
 *   before: object, after: object }} `before`/`after` are forecasts, in the
 *   same shape as `view.forecast`.
 */
export function simulateTaskDelay({ view, taskKey, extraMinutes }) {
  if (view?.simulation) throw new UserFacingError('A what-if cannot itself be simulated further.');
  if (!view?.forecast) throw new UserFacingError(`${view?.key ?? 'This turnaround'} has no forecast to simulate from.`);
  if (!Number.isFinite(extraMinutes) || extraMinutes <= 0) {
    throw new UserFacingError('Say how many extra minutes, as a whole number greater than 0.');
  }
  const task = (view.tasks ?? []).find((row) => row.key === taskKey);
  if (!task) throw new UserFacingError(`${taskKey} is not one of ${view.key}'s tasks.`);
  if (task.state === TASK_STATES.done) {
    throw new UserFacingError(`${task.code} (${task.name}) is already done; there is nothing left to delay.`);
  }

  // Exactly what buildTurnaroundView gave the engine for every task,
  // reconstructed from the view instead of read from Jira again.
  const tasks = view.tasks.map((row) => ({
    id: row.key,
    durationMin: row.plannedDurationMin,
    predecessors: (row.blockedBy ?? []).map((blocker) => blocker.key),
    state: row.state,
    actualStart: row.actualStart,
    actualFinish: row.actualFinish,
    notBefore: row.activeDelay?.phase === 'start' ? row.activeDelay.expectedAt : null,
    finishNotBefore: row.activeDelay?.phase === 'finish' ? row.activeDelay.expectedAt : null,
  }));

  // The hypothesis: this task happens `extraMinutes` later than it is
  // CURRENTLY forecast to, on top of whatever is already baked into that
  // forecast (an existing delay report, blockers, and so on).
  const hypothetical = tasks.find((candidate) => candidate.id === taskKey);
  const laterBy = (iso) => new Date(Date.parse(iso) + extraMinutes * MINUTE_MS).toISOString();
  if (task.state === TASK_STATES.notStarted) hypothetical.notBefore = laterBy(task.forecastStart ?? task.plannedStart);
  else hypothetical.finishNotBefore = laterBy(task.forecastFinish ?? task.plannedFinish);

  let schedule;
  try {
    schedule = computeSchedule({ startAt: view.scheduledOnBlock, deadline: view.scheduledOffBlock, now: Date.parse(view.observedAt), tasks });
  } catch (error) {
    if (error instanceof ScheduleError) throw new UserFacingError(error.message);
    throw error;
  }
  // Shaped like `view.forecast` (critical path as task codes, not keys), so
  // a caller can compare `before` and `after` the same way either way.
  const codeByKey = new Map(view.tasks.map((row) => [row.key, row.code]));
  const after = {
    computedAt: new Date(Date.parse(view.observedAt)).toISOString(),
    predictedOffBlock: schedule.predictedEnd,
    delayMin: schedule.delayMin,
    criticalPath: schedule.criticalPath.map((key) => codeByKey.get(key) ?? key),
    // No task actually changed state in this hypothesis, only its timing.
    state: view.forecast.state,
  };
  return { task: { key: task.key, code: task.code, name: task.name }, before: view.forecast, after };
}
