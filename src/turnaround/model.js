/**
 * The AveoOps turnaround data model, as plain functions.
 *
 * How a turnaround lives in Jira:
 *   - one "Turnaround" work item (the parent) in project TURN;
 *   - one "Turnaround Task" work item per template task, attached to the
 *     parent with Jira's parent field, or with a "Relates" link when the
 *     project's hierarchy does not allow it (see jiraSetup.js);
 *   - Jira "Blocks" links between tasks: "A blocks B" means B cannot start
 *     until A is done;
 *   - structured data in issue (entity) properties: `aveoops-turnaround` on
 *     the parent (flight, stand, times, aircraft) and `aveoops-task` on each
 *     task (code, team, planned duration and times).
 *
 * Everything here is pure (no Forge or network calls) so it is unit tested in
 * tests/model.test.mjs. The Jira calls live in service.js.
 */
import { AIRCRAFT_ATTRIBUTES, DATA_MODEL_VERSION, DEPENDENCY_LINK_TYPE, PROPERTY_KEYS } from '../config.js';
import { TASK_STATES, computeSchedule, ScheduleError } from '../engine/schedule.js';
import { UserFacingError } from './errors.js';
import { parseJiraDateTime } from './jiraTime.js';
import { normaliseTaskOps, recordedTimes, activeDelay, delayConstraints, delayReasonLabel } from './taskOps.js';

// Re-exported so existing imports (`from './model'`) keep working; both moved
// to small modules of their own so taskOps.js can share them.
export { UserFacingError, parseJiraDateTime };

const MINUTE_MS = 60 * 1000;

/** Shortest and longest scheduled turnaround the create form accepts. */
export const MIN_TURNAROUND_MIN = 10;
export const MAX_TURNAROUND_MIN = 12 * 60;

// ---------------------------------------------------------------------------
// Create form input
// ---------------------------------------------------------------------------

/**
 * Validates and normalises the "new turnaround" form.
 *
 * Flight numbers are stored without spaces in upper case ("ai 504" -> "AI504"):
 * a 2-3 character airline code followed by 1-4 digits and an optional suffix.
 *
 * @param {object} input Raw values from the browser.
 * @returns {{ errors: Record<string, string>, value: {
 *   aircraftObjectId: string, flightNumber: string, stand: string,
 *   scheduledOnBlock: string, scheduledOffBlock: string } }}
 */
export function validateCreateInput(input = {}) {
  const errors = {};

  const aircraftObjectId = String(input.aircraftObjectId ?? '').trim();
  if (!/^\d+$/.test(aircraftObjectId)) errors.aircraftObjectId = 'Choose an aircraft.';

  const flightNumber = String(input.flightNumber ?? '').replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z0-9]{2,3}\d{1,4}[A-Z]?$/.test(flightNumber)) {
    errors.flightNumber = 'Enter a flight number such as AI504 (airline code and 1-4 digits).';
  }

  const stand = String(input.stand ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{0,9}$/.test(stand)) errors.stand = 'Enter a stand such as 12 or B4 (up to 10 letters, digits or dashes).';

  const onBlockMs = Date.parse(input.scheduledOnBlock);
  const offBlockMs = Date.parse(input.scheduledOffBlock);
  if (Number.isNaN(onBlockMs)) errors.scheduledOnBlock = 'Enter the scheduled on-block time.';
  if (Number.isNaN(offBlockMs)) errors.scheduledOffBlock = 'Enter the scheduled off-block time.';
  if (!errors.scheduledOnBlock && !errors.scheduledOffBlock) {
    const minutes = (offBlockMs - onBlockMs) / MINUTE_MS;
    if (minutes < MIN_TURNAROUND_MIN) {
      errors.scheduledOffBlock = `Off-block must be at least ${MIN_TURNAROUND_MIN} minutes after on-block.`;
    } else if (minutes > MAX_TURNAROUND_MIN) {
      errors.scheduledOffBlock = `Off-block must be within ${MAX_TURNAROUND_MIN / 60} hours of on-block.`;
    }
  }

  return {
    errors,
    value: {
      aircraftObjectId,
      flightNumber,
      stand,
      scheduledOnBlock: Number.isNaN(onBlockMs) ? null : new Date(onBlockMs).toISOString(),
      scheduledOffBlock: Number.isNaN(offBlockMs) ? null : new Date(offBlockMs).toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// Aircraft from Assets
// ---------------------------------------------------------------------------

/**
 * Turns an Assets object into the aircraft facts AveoOps needs.
 *
 * Assets returns attribute values keyed by attribute *id*; the names come
 * either embedded (`attribute.objectTypeAttribute.name`, from GET /object/{id})
 * or in a separate list (`objectTypeAttributes`, from AQL search). Both shapes
 * are handled.
 *
 * @param {object} object An Assets object with `attributes`.
 * @param {Array<{id: string, name: string}>} [attributeDefinitions] AQL's top-level `objectTypeAttributes`.
 */
export function mapAircraft(object, attributeDefinitions = []) {
  const namesById = new Map(attributeDefinitions.map((definition) => [String(definition.id), definition.name]));

  // Build "attribute name (lower case) -> first display value".
  const values = new Map();
  for (const attribute of object.attributes ?? []) {
    const name = attribute.objectTypeAttribute?.name ?? namesById.get(String(attribute.objectTypeAttributeId));
    const first = attribute.objectAttributeValues?.[0];
    const value = first?.displayValue ?? first?.value ?? first?.referencedObject?.label;
    if (name && value !== undefined && value !== null && value !== '') values.set(name.trim().toLowerCase(), String(value));
  }
  const pick = (candidates) => candidates.map((name) => values.get(name.toLowerCase())).find(Boolean) ?? null;

  return {
    objectId: String(object.id),
    objectKey: object.objectKey ?? null,
    globalId: object.globalId ?? null,
    workspaceId: object.workspaceId ?? null,
    objectSchemaId: object.objectType?.objectSchemaId ?? null,
    objectTypeName: object.objectType?.name ?? null,
    // The object label is what Assets shows everywhere; usually the registration.
    registration: pick(AIRCRAFT_ATTRIBUTES.registration) ?? object.label ?? null,
    aircraftType: pick(AIRCRAFT_ATTRIBUTES.aircraftType),
    operator: pick(AIRCRAFT_ATTRIBUTES.operator),
    label: object.label ?? null,
  };
}

// ---------------------------------------------------------------------------
// Jira payloads
// ---------------------------------------------------------------------------

/** "14:20 UTC, 11 Dec" — times in Jira text are UTC so every reader sees the same value. */
export function formatUtc(iso) {
  const date = new Date(iso);
  const time = date.toISOString().slice(11, 16);
  const day = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return `${time} UTC, ${day}`;
}

/** Builds a minimal Atlassian Document Format (ADF) document from lines of text. */
export function adfDocument(lines) {
  return {
    type: 'doc',
    version: 1,
    content: lines.map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })),
  };
}

/** Summary of the Turnaround work item, e.g. "AI504 · VT-ABC · Stand 12 · 14:20 UTC, 11 Dec". */
export function turnaroundSummary({ flightNumber, aircraft, stand, scheduledOnBlock }) {
  return `${flightNumber} · ${aircraft.registration ?? aircraft.label} · Stand ${stand} · ${formatUtc(scheduledOnBlock)}`.slice(0, 250);
}

/** Summary of a Turnaround Task work item, e.g. "Refuelling · AI504 VT-ABC". */
export function taskSummary(task, { flightNumber, aircraft }) {
  return `${task.name} · ${flightNumber} ${aircraft.registration ?? aircraft.label}`.slice(0, 250);
}

/**
 * Value of the `aveoops-turnaround` property on the parent work item.
 * `tasks` is filled in after the task work items exist.
 */
export function turnaroundProperty({ input, aircraft, template, plan, setup, accountId, tasks = [], setupComplete = false }) {
  return {
    schemaVersion: DATA_MODEL_VERSION,
    flightNumber: input.flightNumber,
    stand: input.stand,
    scheduledOnBlock: input.scheduledOnBlock,
    scheduledOffBlock: input.scheduledOffBlock,
    plannedOffBlock: plan.predictedEnd,
    aircraft: {
      objectId: aircraft.objectId,
      objectKey: aircraft.objectKey,
      globalId: aircraft.globalId,
      workspaceId: aircraft.workspaceId,
      registration: aircraft.registration,
      aircraftType: aircraft.aircraftType,
      operator: aircraft.operator,
    },
    templateId: template.id,
    taskLinkMode: setup.taskLinkMode,
    createdBy: accountId ?? null,
    createdAt: new Date().toISOString(),
    setupComplete,
    tasks,
  };
}

/** Value of the `aveoops-task` property on each task work item. */
export function taskProperty({ task, plan, turnaroundKey }) {
  const planned = plan.tasks[task.code];
  return {
    schemaVersion: DATA_MODEL_VERSION,
    turnaroundKey,
    code: task.code,
    name: task.name,
    team: task.team,
    plannedDurationMin: task.durationMin,
    plannedStart: planned.start,
    plannedFinish: planned.finish,
    // The template's dependencies, kept for comparison; the live source of truth is the Blocks links.
    templatePredecessors: task.predecessors,
    actualStart: null,
    actualFinish: null,
  };
}

/**
 * Description of a task work item, so people reading Jira directly see the plan.
 */
export function taskDescription({ task, plan, template }) {
  const planned = plan.tasks[task.code];
  const before = task.predecessors.map((code) => template.tasks.find((candidate) => candidate.code === code)?.name ?? code);
  return adfDocument([
    `Team: ${task.team}. Planned duration: ${task.durationMin} min.`,
    `Planned start ${formatUtc(planned.start)}; planned finish ${formatUtc(planned.finish)}.`,
    before.length > 0 ? `Starts after: ${before.join(', ')}.` : 'First task of the turnaround.',
    'Created by AveoOps. Dependencies are the "is blocked by" links on this work item.',
  ]);
}

/** Description of the turnaround work item. */
export function turnaroundDescription({ input, aircraft, template, plan }) {
  return adfDocument([
    `Flight ${input.flightNumber} on stand ${input.stand}.`,
    `Aircraft ${aircraft.registration ?? aircraft.label}${aircraft.aircraftType ? ` (${aircraft.aircraftType})` : ''}${aircraft.operator ? `, ${aircraft.operator}` : ''}; Assets object ${aircraft.objectKey ?? aircraft.objectId}.`,
    `Scheduled on-block ${formatUtc(input.scheduledOnBlock)}; scheduled off-block ${formatUtc(input.scheduledOffBlock)}.`,
    `Planned off-block from the ${template.name} template: ${formatUtc(plan.predictedEnd)}.`,
    'Created by AveoOps. The ground tasks are the child (or linked) Turnaround Task work items.',
  ]);
}

// ---------------------------------------------------------------------------
// Reading turnarounds back from Jira
// ---------------------------------------------------------------------------

/**
 * Maps a Jira status category key to an AveoOps task state. Using the category
 * (not the status name) works with any workflow: "To Do"-like statuses are
 * `new`, "In Progress"-like are `indeterminate`, "Done"-like are `done`.
 *
 * @param {string|undefined} categoryKey `fields.status.statusCategory.key`
 */
export function taskStateFromStatusCategory(categoryKey) {
  if (categoryKey === 'done') return TASK_STATES.done;
  if (categoryKey === 'indeterminate') return TASK_STATES.inProgress;
  return TASK_STATES.notStarted;
}

/**
 * Overall state of a turnaround from its tasks' states.
 * @param {string[]} states
 * @returns {'planned'|'inProgress'|'completed'}
 */
export function turnaroundState(states) {
  if (states.length > 0 && states.every((state) => state === TASK_STATES.done)) return 'completed';
  if (states.some((state) => state !== TASK_STATES.notStarted)) return 'inProgress';
  return 'planned';
}

/**
 * True when an issue link is of the dependency type ("Blocks"). Matched by name,
 * case-insensitively, because some sites rename link types.
 */
const isLinkType = (link, linkTypeName) => link.type?.name?.toLowerCase() === linkTypeName.toLowerCase();

/**
 * Builds the body for POST /rest/api/3/issueLink so that Jira records
 * "blockerKey blocks blockedKey".
 *
 * Careful: Jira's create endpoint is the mirror image of how links are read.
 * The request's `inwardIssue` is the work item that receives the link type's
 * OUTWARD description ("blocks"), and `outwardIssue` receives the INWARD one
 * ("is blocked by"). The REST docs call outwardIssue the "from" issue, but
 * live testing (Phase 1, TURN-3..14) proved the reverse: sending
 * { outwardIssue: predecessor, inwardIssue: task } made every task block its
 * own predecessor. The UI's "Link work item" dialog behaves the same way.
 *
 * After this call, reading the work items back (see `blockingKeys`) gives:
 *  - on blockedKey: an entry with `inwardIssue: blockerKey` ("is blocked by")
 *  - on blockerKey: an entry with `outwardIssue: blockedKey` ("blocks")
 *
 * @param {string} linkTypeName Dependency link type name, usually "Blocks".
 * @param {string} blockerKey Work item that must finish first (predecessor).
 * @param {string} blockedKey Work item that waits for it (successor).
 * @returns {{type: {name: string}, inwardIssue: {key: string}, outwardIssue: {key: string}}}
 */
export function blocksLinkRequest(linkTypeName, blockerKey, blockedKey) {
  return {
    type: { name: linkTypeName },
    inwardIssue: { key: blockerKey },
    outwardIssue: { key: blockedKey },
  };
}

/**
 * Reads the work items that block this one, from its `issuelinks` field.
 *
 * On a work item, a "Blocks" link entry that carries `inwardIssue` is read with
 * the inward description: "this work item *is blocked by* inwardIssue". Those
 * are its predecessors. Entries with `outwardIssue` are work items it blocks.
 *
 * @param {object} issue Jira issue with `fields.issuelinks`.
 * @param {string} linkTypeName Usually "Blocks".
 * @param {Set<string>} [memberKeys] If given, only predecessors in this set count.
 * @returns {string[]} Keys of the blocking work items.
 */
export function blockingKeys(issue, linkTypeName, memberKeys) {
  const keys = (issue.fields?.issuelinks ?? [])
    .filter((link) => isLinkType(link, linkTypeName) && link.inwardIssue?.key)
    .map((link) => link.inwardIssue.key);
  return [...new Set(memberKeys ? keys.filter((key) => memberKeys.has(key)) : keys)];
}

/**
 * Compares the dependencies found in Jira with the template's, by task code.
 * Used right after creation to prove the Blocks links point the right way.
 *
 * @param {Array<{code: string, key: string}>} createdTasks
 * @param {Map<string, string[]>} predecessorKeysByKey Task key -> keys that block it (from Jira).
 * @param {{tasks: Array<{code: string, predecessors: string[]}>}} template
 * @returns {{ ok: boolean, expected: number, found: number, mismatches: string[] }}
 */
export function compareDependencies(createdTasks, predecessorKeysByKey, template) {
  const codeByKey = new Map(createdTasks.map((task) => [task.key, task.code]));
  const keyByCode = new Map(createdTasks.map((task) => [task.code, task.key]));
  const mismatches = [];
  let expected = 0;
  let found = 0;

  for (const task of template.tasks) {
    const key = keyByCode.get(task.code);
    const actual = (predecessorKeysByKey.get(key) ?? []).map((predecessorKey) => codeByKey.get(predecessorKey)).sort();
    const wanted = [...task.predecessors].sort();
    expected += wanted.length;
    found += actual.length;
    if (actual.join(',') !== wanted.join(',')) {
      mismatches.push(`${task.code} (${key}): expected blocked by [${wanted.join(', ')}], Jira shows [${actual.join(', ')}]`);
    }
  }
  return { ok: mismatches.length === 0, expected, found, mismatches };
}

/**
 * Where a task's actual start or finish time came from:
 *  - `recorded`: recorded by a crew action (Phase 2) in the `aveoops-task-ops`
 *    property. A real operational timestamp.
 *  - `statusChange`: approximated from Jira's `statuscategorychangedate`.
 *  - `null`: unknown; the engine assumes the plan (or now).
 */
export const TIME_SOURCES = { recorded: 'recorded', statusChange: 'statusChange' };

/**
 * Works out a task's actual start and finish, as far as we know them.
 *
 * Recorded times always win. Without them, Jira's `statuscategorychangedate`
 * (when the work item last moved between To Do, In Progress and Done) stands
 * in for the missing time:
 *  - In Progress: it is when the task entered In Progress, so it is the start.
 *    Moving between two In Progress statuses does not change it.
 *  - Done: it is when the task entered Done, so it is the finish. The start
 *    stays unknown and the engine assumes "finish minus duration".
 *  - To Do: nothing has happened yet, so it is ignored.
 *
 * This is an APPROXIMATION, not an operational timestamp: it records when
 * someone clicked the status in Jira, which may be minutes after the work
 * really started, and it moves again if the task is reopened.
 *
 * A status change can never be later than the moment we looked (`observedAt`);
 * it is clamped so a slightly fast Jira clock cannot put a start in the future.
 *
 * @param {object} params
 * @param {string} params.state Task state (TASK_STATES).
 * @param {object} params.data The task's `aveoops-task` property.
 * @param {unknown} params.statusCategoryChangedAt Jira's `statuscategorychangedate` field.
 * @param {number} params.observedAt When the work item was read (ms).
 * @returns {{ actualStart: string|null, actualFinish: string|null, timeSource: string|null }}
 */
export function observedActualTimes({ state, data, statusCategoryChangedAt, observedAt }) {
  const recordedStart = data.actualStart ?? null;
  const recordedFinish = data.actualFinish ?? null;
  const changedMs = parseJiraDateTime(statusCategoryChangedAt);
  const changedAt = changedMs === null ? null : new Date(Math.min(changedMs, observedAt)).toISOString();

  if (state === TASK_STATES.inProgress) {
    if (recordedStart) return { actualStart: recordedStart, actualFinish: null, timeSource: TIME_SOURCES.recorded };
    if (changedAt) return { actualStart: changedAt, actualFinish: null, timeSource: TIME_SOURCES.statusChange };
    return { actualStart: null, actualFinish: null, timeSource: null };
  }
  if (state === TASK_STATES.done) {
    if (recordedFinish) return { actualStart: recordedStart, actualFinish: recordedFinish, timeSource: TIME_SOURCES.recorded };
    if (changedAt) return { actualStart: recordedStart, actualFinish: changedAt, timeSource: TIME_SOURCES.statusChange };
    return { actualStart: recordedStart, actualFinish: null, timeSource: null };
  }
  return { actualStart: null, actualFinish: null, timeSource: null };
}

/**
 * Builds the schedule-engine input from the task work items read from Jira.
 *
 * Two properties feed each task: the baseline plan (`aveoops-task`) and, from
 * Phase 2, the crew's record (`aveoops-task-ops`). Recorded times that belong
 * to the task's current run (see taskOps.recordedTimes) win over the
 * status-change approximation; the latest delay report becomes a
 * `notBefore` / `finishNotBefore` constraint for the engine.
 *
 * @param {Array<object>} issues Task issues with `fields.status`, `fields.issuelinks`,
 *   `fields.statuscategorychangedate`, `properties['aveoops-task']` and
 *   (optionally) `properties['aveoops-task-ops']`.
 * @param {string} propertyKey Usually PROPERTY_KEYS.task.
 * @param {string} linkTypeName Usually "Blocks".
 * @param {number} observedAt When the work items were read (ms), see observedActualTimes.
 * @returns {{ engineTasks: Array<object>, skipped: string[], timeSources: Map<string, string|null>,
 *   opsByKey: Map<string, object>, delayByKey: Map<string, object|null> }}
 */
export function engineTasksFromIssues(issues, propertyKey, linkTypeName, observedAt = Date.now()) {
  const memberKeys = new Set(issues.map((issue) => issue.key));
  const engineTasks = [];
  const skipped = [];
  const timeSources = new Map();
  const opsByKey = new Map();
  const delayByKey = new Map();

  for (const issue of issues) {
    const data = issue.properties?.[propertyKey];
    if (!data || !Number.isFinite(data.plannedDurationMin)) {
      skipped.push(issue.key);
      continue;
    }
    const state = taskStateFromStatusCategory(issue.fields?.status?.statusCategory?.key);
    const statusCategoryChangedAt = issue.fields?.statuscategorychangedate;
    const ops = normaliseTaskOps(issue.properties?.[PROPERTY_KEYS.taskOps], data.turnaroundKey);
    const recorded = recordedTimes({ state, ops, statusCategoryChangedAt });
    const { actualStart, actualFinish, timeSource } = observedActualTimes({
      state,
      // The ops record first; the plan property's own fields (always null so
      // far) remain a fallback for data written before Phase 2.
      data: { actualStart: recorded.actualStart ?? data.actualStart ?? null, actualFinish: recorded.actualFinish ?? data.actualFinish ?? null },
      statusCategoryChangedAt,
      observedAt,
    });
    const delay = activeDelay({ state, ops, statusCategoryChangedAt });
    timeSources.set(issue.key, timeSource);
    opsByKey.set(issue.key, ops);
    delayByKey.set(issue.key, delay);
    engineTasks.push({
      id: issue.key,
      durationMin: data.plannedDurationMin,
      predecessors: blockingKeys(issue, linkTypeName, memberKeys),
      state,
      actualStart,
      actualFinish,
      ...delayConstraints(delay),
    });
  }
  return { engineTasks, skipped, timeSources, opsByKey, delayByKey };
}

/**
 * One task as the task actions need it: its state, crew record, recorded
 * times for the current run, and the blockers that are not Done yet.
 *
 * @param {object} issue The task work item (same shape as for engineTasksFromIssues).
 * @param {Array<object>} siblings All task work items of the turnaround (for blocker states and names).
 * @returns {import('./taskOps.js').TaskSnapshot & { turnaroundKey: string|null, statusCategoryChangedAt: unknown }}
 */
export function taskSnapshot(issue, siblings = []) {
  const data = issue.properties?.[PROPERTY_KEYS.task] ?? {};
  const state = taskStateFromStatusCategory(issue.fields?.status?.statusCategory?.key);
  const statusCategoryChangedAt = issue.fields?.statuscategorychangedate;
  const ops = normaliseTaskOps(issue.properties?.[PROPERTY_KEYS.taskOps], data.turnaroundKey);
  const byKey = new Map(siblings.map((sibling) => [sibling.key, sibling]));
  const memberKeys = new Set(siblings.map((sibling) => sibling.key));
  const openBlockers = blockingKeys(issue, DEPENDENCY_LINK_TYPE, memberKeys.size > 0 ? memberKeys : undefined)
    .map((key) => byKey.get(key))
    .filter((blocker) => blocker && taskStateFromStatusCategory(blocker.fields?.status?.statusCategory?.key) !== TASK_STATES.done)
    .map((blocker) => ({
      key: blocker.key,
      code: blocker.properties?.[PROPERTY_KEYS.task]?.code ?? blocker.key,
      name: blocker.properties?.[PROPERTY_KEYS.task]?.name ?? blocker.fields?.summary ?? '',
    }));
  return {
    key: issue.key,
    code: data.code ?? issue.key,
    name: data.name ?? issue.fields?.summary ?? '',
    turnaroundKey: data.turnaroundKey ?? null,
    state,
    statusCategoryChangedAt,
    ops,
    recorded: recordedTimes({ state, ops, statusCategoryChangedAt }),
    openBlockers,
  };
}

/** A task more than this late against its plan is flagged in the UI. */
const LATE_GRACE_MS = MINUTE_MS;

/** Milliseconds (or null) as an ISO 8601 string (or null). */
const toIsoOrNull = (ms) => (ms === null || !Number.isFinite(ms) ? null : new Date(ms).toISOString());

/**
 * Builds everything the detail view needs from the work items read from Jira:
 * the task rows, the live forecast (engine run with `now`), and the overall
 * turnaround state.
 *
 * @param {object} params
 * @param {string} params.key Turnaround work item key.
 * @param {object} params.parentIssue The Turnaround issue (fields.summary, fields.status).
 * @param {object} params.data Its `aveoops-turnaround` property value.
 * @param {Array<object>} params.taskIssues Task issues with fields.summary/status/issuelinks and properties.
 * @param {number} params.now The time to forecast at (ms). Normally the real
 *   current time; a what-if simulation passes a later, simulated time.
 * @param {number} [params.observedAt] When the work items were read from Jira
 *   (ms). Defaults to `now`. Only differs from `now` in a simulation.
 */
export function buildTurnaroundView({ key, parentIssue, data, taskIssues, now, observedAt = now }) {
  const warnings = [];
  const { engineTasks, skipped, timeSources, opsByKey, delayByKey } = engineTasksFromIssues(
    taskIssues,
    PROPERTY_KEYS.task,
    DEPENDENCY_LINK_TYPE,
    observedAt,
  );
  const stateByKey = new Map(engineTasks.map((task) => [task.id, task.state]));
  if (skipped.length > 0) warnings.push(`Ignored work items without AveoOps task data: ${skipped.join(', ')}.`);

  const foundKeys = new Set(taskIssues.map((issue) => issue.key));
  const missing = (data.tasks ?? []).filter((task) => !foundKeys.has(task.key)).map((task) => task.key);
  if (missing.length > 0) warnings.push(`Tasks no longer in Jira (deleted or no permission): ${missing.join(', ')}.`);
  if (!data.setupComplete) warnings.push('This turnaround was not fully set up; some tasks or links may be missing.');

  let forecast = null;
  let forecastError = null;
  try {
    forecast = computeSchedule({ startAt: data.scheduledOnBlock, deadline: data.scheduledOffBlock, now, tasks: engineTasks });
    warnings.push(...forecast.warnings);
  } catch (error) {
    if (!(error instanceof ScheduleError)) throw error;
    forecastError = error.message;
  }

  const codeByKey = new Map(taskIssues.map((issue) => [issue.key, issue.properties?.[PROPERTY_KEYS.task]?.code ?? issue.key]));
  const rows = engineTasks.map((task) => {
    const issue = taskIssues.find((candidate) => candidate.key === task.id);
    const taskData = issue.properties[PROPERTY_KEYS.task];
    const live = forecast?.tasks[task.id] ?? null;

    // Lateness is judged against the baseline plan saved at creation.
    const flags = [];
    if (task.state === TASK_STATES.notStarted && now > Date.parse(taskData.plannedStart) + LATE_GRACE_MS) flags.push('lateStart');

    // "Overrunning" means running longer than the task's duration. When we
    // know (or can approximate) when it started, measure from that start, so a
    // task started early or late is judged fairly. Otherwise use the plan.
    const expectedFinishMs = task.actualStart
      ? Date.parse(task.actualStart) + task.durationMin * MINUTE_MS
      : Date.parse(taskData.plannedFinish);
    if (task.state === TASK_STATES.inProgress && now > expectedFinishMs + LATE_GRACE_MS) flags.push('overrunning');

    if (live && task.state !== TASK_STATES.done && Date.parse(live.finish) > Date.parse(taskData.plannedFinish) + LATE_GRACE_MS) {
      flags.push('behindPlan');
    }

    // Jira lets anyone start a work item while its blockers are still open.
    // The forecast trusts the status, but the crew lead should know.
    if (task.state !== TASK_STATES.notStarted && task.predecessors.some((predecessor) => stateByKey.get(predecessor) !== TASK_STATES.done)) {
      flags.push('outOfSequence');
    }

    // Phase 2: what the crew recorded.
    const ops = opsByKey.get(task.id);
    const delay = delayByKey.get(task.id) ?? null;
    if (delay) flags.push('delayReported');
    // A confirmed "start anyway" stays visible for good, even after the blockers finish.
    if (ops.outOfSequence) flags.push('outOfSequenceConfirmed');

    return {
      key: task.id,
      code: taskData.code,
      name: taskData.name,
      team: taskData.team,
      summary: issue.fields?.summary ?? '',
      status: { name: issue.fields?.status?.name ?? 'Unknown', category: issue.fields?.status?.statusCategory?.key ?? 'new' },
      state: task.state,
      // When Jira last moved the task between To Do / In Progress / Done (ISO,
      // or null). Phase 3 uses it to tell one "waiting to start" period from
      // the next, for example after a task is reopened.
      statusChangedAt: toIsoOrNull(parseJiraDateTime(issue.fields?.statuscategorychangedate)),
      plannedDurationMin: taskData.plannedDurationMin,
      plannedStart: taskData.plannedStart,
      plannedFinish: taskData.plannedFinish,
      blockedBy: task.predecessors.map((predecessorKey) => ({ key: predecessorKey, code: codeByKey.get(predecessorKey) })),
      // Actual times, if known, and where they came from (see TIME_SOURCES).
      actualStart: task.actualStart,
      actualFinish: task.actualFinish,
      timeSource: timeSources.get(task.id) ?? null,
      forecastStart: live?.start ?? null,
      forecastFinish: live?.finish ?? null,
      slackMin: live?.slackMin ?? null,
      critical: live?.critical ?? false,
      flags,
      // Who recorded the times, and how far back a start was dated.
      startedByName: timeSources.get(task.id) === TIME_SOURCES.recorded && task.actualStart ? ops.startedByName : null,
      finishedByName: timeSources.get(task.id) === TIME_SOURCES.recorded && task.actualFinish ? ops.finishedByName : null,
      startOffsetMin: timeSources.get(task.id) === TIME_SOURCES.recorded && task.actualStart ? ops.startOffsetMin : null,
      // The delay that currently holds the task back, if any.
      activeDelay: delay && {
        phase: delay.phase,
        reasonCode: delay.reasonCode,
        reasonLabel: delayReasonLabel(delay.reasonCode),
        minutes: delay.minutes,
        note: delay.note ?? null,
        reportedAt: delay.reportedAt,
        reportedByName: delay.reportedByName ?? null,
        // Account id: "Who can help?" does not suggest the person who reported the delay.
        reportedBy: delay.reportedBy ?? null,
        expectedAt: delay.expectedAt,
      },
      // Every delay report on the task, newest first.
      delays: [...ops.delays]
        .sort((a, b) => Date.parse(b.reportedAt) - Date.parse(a.reportedAt))
        .map((entry) => ({
          phase: entry.phase,
          reasonCode: entry.reasonCode,
          reasonLabel: delayReasonLabel(entry.reasonCode),
          minutes: entry.minutes,
          note: entry.note ?? null,
          reportedAt: entry.reportedAt,
          reportedByName: entry.reportedByName ?? null,
          commentId: entry.commentId ?? null,
        })),
      outOfSequenceOverride: ops.outOfSequence
        ? {
            confirmedByName: ops.outOfSequence.confirmedByName ?? null,
            confirmedAt: ops.outOfSequence.confirmedAt ?? null,
            openBlockers: ops.outOfSequence.openBlockers ?? [],
          }
        : null,
    };
  });
  rows.sort((a, b) => Date.parse(a.forecastStart ?? a.plannedStart) - Date.parse(b.forecastStart ?? b.plannedStart) || a.code.localeCompare(b.code));

  const state = turnaroundState(rows.map((row) => row.state));
  const forecastSummary = forecast && {
    computedAt: new Date(now).toISOString(),
    predictedOffBlock: forecast.predictedEnd,
    delayMin: forecast.delayMin,
    criticalPath: forecast.criticalPath.map((taskKey) => codeByKey.get(taskKey)),
    state,
  };

  return {
    key,
    summary: parentIssue.fields?.summary ?? '',
    jiraStatus: { name: parentIssue.fields?.status?.name ?? 'Unknown', category: parentIssue.fields?.status?.statusCategory?.key ?? 'new' },
    flightNumber: data.flightNumber,
    stand: data.stand,
    aircraft: data.aircraft,
    scheduledOnBlock: data.scheduledOnBlock,
    scheduledOffBlock: data.scheduledOffBlock,
    plannedOffBlock: data.plannedOffBlock,
    templateId: data.templateId,
    taskLinkMode: data.taskLinkMode,
    setupComplete: Boolean(data.setupComplete),
    state,
    forecast: forecastSummary,
    forecastError,
    // True when any actual time was approximated from a Jira status change,
    // so the page can explain that those times are not operational timestamps.
    timesApproximated: rows.some((row) => row.timeSource === TIME_SOURCES.statusChange),
    // When Jira was read, by the server's clock. The page uses it to correct
    // for a browser clock that is fast or slow (the "now" line, the Start preview).
    observedAt: new Date(observedAt).toISOString(),
    tasks: rows,
    warnings,
  };
}
