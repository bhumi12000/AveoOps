/**
 * AveoOps schedule engine: critical-path forecast for one turnaround.
 *
 * A turnaround is a small project: about a dozen ground tasks, each with a
 * duration, and "finish-to-start" dependencies between them (catering must
 * finish before boarding starts, and so on). This module answers three
 * questions from that graph:
 *
 *   1. When will each task start and finish?            (forward pass)
 *   2. How late can each task run before the departure
 *      slips? That spare time is the task's "slack".    (backward pass)
 *   3. When will the aircraft be ready to leave, and
 *      which chain of tasks decides that?              (critical path)
 *
 * It is plain JavaScript with no Forge imports, so it runs identically in the
 * backend, in unit tests (tests/schedule.test.mjs) and, later, in Rovo actions.
 * Times go in and come out as ISO 8601 strings; inside, everything is
 * milliseconds since 1970 so arithmetic stays simple.
 */

const MINUTE_MS = 60 * 1000;

/** Two tasks whose slack differs by less than this many minutes count as equally critical. */
const CRITICAL_TOLERANCE_MIN = 0.5;

/** Task states the engine understands (derived from Jira status categories). */
export const TASK_STATES = {
  notStarted: 'notStarted',
  inProgress: 'inProgress',
  done: 'done',
};

/** Error thrown when the task graph cannot be scheduled (for example, a dependency cycle). */
export class ScheduleError extends Error {
  /**
   * @param {string} message Plain-language explanation.
   * @param {object} [details] Extra data, such as the task ids in a cycle.
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'ScheduleError';
    this.details = details;
  }
}

/**
 * Converts an ISO string, Date or number to milliseconds; null stays null.
 * @param {string|number|Date|null|undefined} value
 */
function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  if (Number.isNaN(ms)) throw new ScheduleError(`Invalid date/time: ${value}`);
  return ms;
}

/** Rounds minutes to one decimal place so results read cleanly in the UI. */
const roundMinutes = (ms) => Math.round((ms / MINUTE_MS) * 10) / 10;

const toIso = (ms) => new Date(ms).toISOString();

/**
 * Orders tasks so every task comes after all of its predecessors (Kahn's
 * algorithm). Ties keep the input order, so the result is stable.
 *
 * @param {Array<{id: string, predecessors?: string[]}>} tasks Predecessors must refer to ids in `tasks`.
 * @returns {string[]} Task ids in dependency order.
 * @throws {ScheduleError} If the dependencies contain a cycle.
 */
export function topologicalOrder(tasks) {
  const remainingPredecessors = new Map(tasks.map((task) => [task.id, new Set(task.predecessors ?? [])]));
  const order = [];

  while (order.length < tasks.length) {
    // Pick, in input order, every task whose predecessors are all scheduled.
    const ready = tasks.filter((task) => !order.includes(task.id) && remainingPredecessors.get(task.id).size === 0);

    if (ready.length === 0) {
      const stuck = tasks.filter((task) => !order.includes(task.id)).map((task) => task.id);
      throw new ScheduleError(`The dependencies between these tasks form a loop: ${stuck.join(', ')}`, { cycle: stuck });
    }

    for (const task of ready) {
      order.push(task.id);
      for (const predecessors of remainingPredecessors.values()) predecessors.delete(task.id);
    }
  }

  return order;
}

/**
 * Computes the schedule and forecast for one turnaround.
 *
 * Planning mode: leave out `now` and actual times to get the baseline plan.
 * Live mode: pass `now` and each task's state/actual times; tasks that have
 * not started cannot start in the past, and running tasks cannot finish
 * before `now`. That is what makes delays propagate down the graph.
 *
 * @param {object} params
 * @param {string|number|Date} params.startAt  When work can begin (scheduled on-block time).
 * @param {string|number|Date} [params.deadline] Target finish (scheduled off-block time); used for slack and delay.
 * @param {string|number|Date} [params.now]    Current time, for live forecasts.
 * @param {Array<{
 *   id: string,
 *   durationMin: number,
 *   predecessors?: string[],
 *   state?: 'notStarted'|'inProgress'|'done',
 *   actualStart?: string|null,
 *   actualFinish?: string|null,
 *   notBefore?: string|null,
 *   finishNotBefore?: string|null,
 * }>} params.tasks
 *   `notBefore` (Phase 2, a reported start delay): a task that has not started
 *   cannot start before this time. `finishNotBefore` (a reported delay on a
 *   running task): it cannot finish before this time. Both are ignored in the
 *   other states and default to "no constraint".
 * @returns {{
 *   order: string[],
 *   tasks: Record<string, {state: string, start: string, finish: string, latestStart: string, latestFinish: string, slackMin: number|null, critical: boolean}>,
 *   predictedEnd: string,
 *   delayMin: number|null,
 *   criticalPath: string[],
 *   warnings: string[],
 * }}
 */
export function computeSchedule({ startAt, deadline = null, now = null, tasks }) {
  const startMs = toMs(startAt);
  if (startMs === null) throw new ScheduleError('A start time (scheduled on-block) is required.');
  const deadlineMs = toMs(deadline);
  const nowMs = toMs(now);
  const warnings = [];

  // --- Validate input and drop dependencies on unknown tasks ------------------
  const ids = new Set();
  for (const task of tasks) {
    if (!task.id) throw new ScheduleError('Every task needs an id.');
    if (ids.has(task.id)) throw new ScheduleError(`Task id "${task.id}" is used twice.`);
    if (!Number.isFinite(task.durationMin) || task.durationMin < 0) {
      throw new ScheduleError(`Task "${task.id}" has an invalid duration: ${task.durationMin}`);
    }
    ids.add(task.id);
  }

  const cleanTasks = tasks.map((task) => {
    const predecessors = [];
    for (const predecessor of task.predecessors ?? []) {
      if (ids.has(predecessor)) predecessors.push(predecessor);
      else warnings.push(`Task "${task.id}" depends on unknown task "${predecessor}"; that dependency was ignored.`);
    }
    return { ...task, predecessors: [...new Set(predecessors)] };
  });
  const byId = new Map(cleanTasks.map((task) => [task.id, task]));
  const order = topologicalOrder(cleanTasks);

  // --- Forward pass: earliest start and finish of every task ------------------
  const start = new Map();
  const finish = new Map();

  for (const id of order) {
    const task = byId.get(id);
    const durationMs = task.durationMin * MINUTE_MS;
    const state = task.state ?? TASK_STATES.notStarted;
    const actualStart = toMs(task.actualStart);
    const actualFinish = toMs(task.actualFinish);
    // Delay constraints reported by the crew (null when there are none).
    const notBefore = toMs(task.notBefore);
    const finishNotBefore = toMs(task.finishNotBefore);

    // A task can start once the turnaround begins and every predecessor is done.
    const readyAt = Math.max(startMs, ...task.predecessors.map((predecessor) => finish.get(predecessor)));

    let taskStart;
    let taskFinish;
    if (state === TASK_STATES.done) {
      // Finished tasks keep their real times. Without recorded times, assume
      // the plan, but a finished task cannot have finished in the future.
      taskFinish = actualFinish ?? (nowMs === null ? readyAt + durationMs : Math.min(readyAt + durationMs, nowMs));
      taskStart = actualStart ?? taskFinish - durationMs;
    } else if (state === TASK_STATES.inProgress) {
      // A running task finishes after its duration, and not before now (it is still running).
      taskStart = actualStart ?? (nowMs === null ? readyAt : Math.min(readyAt, nowMs));
      // A reported delay ("we need 8 more minutes") pushes the finish out too.
      taskFinish = Math.max(taskStart + durationMs, nowMs ?? -Infinity, finishNotBefore ?? -Infinity);
    } else {
      // A task that has not started cannot start in the past, nor before a
      // reported delay ("the catering truck is 12 minutes away") allows.
      taskStart = Math.max(readyAt, nowMs ?? -Infinity, notBefore ?? -Infinity);
      taskFinish = taskStart + durationMs;
    }

    start.set(id, taskStart);
    finish.set(id, taskFinish);
  }

  const predictedEndMs = order.length > 0 ? Math.max(...order.map((id) => finish.get(id))) : startMs;

  // --- Backward pass: latest finish that still meets the deadline -------------
  // Without a deadline, measure slack against the predicted end instead.
  const targetMs = deadlineMs ?? predictedEndMs;
  const successors = new Map(order.map((id) => [id, []]));
  for (const task of cleanTasks) for (const predecessor of task.predecessors) successors.get(predecessor).push(task.id);

  const latestStart = new Map();
  const latestFinish = new Map();
  for (const id of [...order].reverse()) {
    const task = byId.get(id);
    const next = successors.get(id);
    const lf = next.length === 0 ? targetMs : Math.min(...next.map((successor) => latestStart.get(successor)));
    latestFinish.set(id, lf);
    latestStart.set(id, lf - task.durationMin * MINUTE_MS);
  }

  // --- Slack and critical path ------------------------------------------------
  // Finished tasks cannot be critical any more: nothing about them can change.
  const slack = new Map();
  for (const id of order) {
    const done = (byId.get(id).state ?? TASK_STATES.notStarted) === TASK_STATES.done;
    slack.set(id, done ? null : roundMinutes(latestFinish.get(id) - finish.get(id)));
  }
  const openSlacks = [...slack.values()].filter((value) => value !== null);
  const minSlack = openSlacks.length > 0 ? Math.min(...openSlacks) : null;
  const isCritical = (id) => minSlack !== null && slack.get(id) !== null && slack.get(id) <= minSlack + CRITICAL_TOLERANCE_MIN;

  const result = {};
  for (const id of order) {
    result[id] = {
      state: byId.get(id).state ?? TASK_STATES.notStarted,
      start: toIso(start.get(id)),
      finish: toIso(finish.get(id)),
      latestStart: toIso(latestStart.get(id)),
      latestFinish: toIso(latestFinish.get(id)),
      slackMin: slack.get(id),
      critical: isCritical(id),
    };
  }

  return {
    order,
    tasks: result,
    predictedEnd: toIso(predictedEndMs),
    delayMin: deadlineMs === null ? null : roundMinutes(predictedEndMs - deadlineMs),
    criticalPath: order.filter(isCritical),
    warnings,
  };
}
