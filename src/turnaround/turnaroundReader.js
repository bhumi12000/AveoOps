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
