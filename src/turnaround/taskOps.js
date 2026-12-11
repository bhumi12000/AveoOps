/**
 * Crew task actions (Phase 2): Start, Complete and Report delay, as pure logic.
 *
 * What really happens on the ramp is stored in a second issue property on each
 * task, `aveoops-task-ops`, next to the untouched baseline plan in
 * `aveoops-task`. This module decides everything about that record without
 * touching the network, so every rule is unit tested (tests/taskOps.test.mjs):
 *
 *   - validateTaskActionInput: checks what the browser sent;
 *   - planTaskAction: given the task as it is now, decides "already done",
 *     "refused, because…" or "apply this change (and move the Jira status)";
 *   - mergeTaskOps: applies that change to a freshly re-read record, so the
 *     first person to record a time wins if two people act at once;
 *   - recordedTimes / activeDelay: how the read path (the forecast) uses the
 *     record, including ignoring times left over from before a task was reopened;
 *   - helpers for transitions, permissions and the delay comment.
 *
 * The Forge calls that use these live in taskActions.js.
 *
 * Every time written here comes from the server's clock (`now` is passed in by
 * the caller); the browser only sends choices from fixed lists.
 */
import { TASK_STATES } from '../engine/schedule.js';
import { UserFacingError } from './errors.js';
import { parseJiraDateTime } from './jiraTime.js';

const MINUTE_MS = 60 * 1000;

/** The three crew actions. */
export const TASK_ACTIONS = Object.freeze({ start: 'start', complete: 'complete', reportDelay: 'reportDelay' });

/** How far back a Start may be recorded (approved decision 1). Complete is never backdated. */
export const START_OFFSETS_MIN = Object.freeze([0, 2, 5, 10]);

/** Allowed length of a reported delay, in whole minutes. */
export const DELAY_MINUTES = Object.freeze({ min: 1, max: 120 });

/** Longest note on a delay report. */
export const MAX_NOTE_LENGTH = 500;

/** Most delay reports kept on one task, so the property stays far below Jira's 32 KB limit. */
export const MAX_DELAYS_PER_TASK = 20;

/** Most entries kept in a task's action log (oldest dropped first). */
export const MAX_EVENTS_PER_TASK = 50;

/** Why a task is late. The code is stored; the label is shown and written into the Jira comment. */
export const DELAY_REASONS = Object.freeze([
  { code: 'EQUIPMENT', label: 'Equipment not available' },
  { code: 'STAFF', label: 'Staff not available' },
  { code: 'PREVIOUS_TASK', label: 'Waiting for a previous task' },
  { code: 'AIRCRAFT_TECHNICAL', label: 'Aircraft technical issue' },
  { code: 'PASSENGERS', label: 'Passengers' },
  { code: 'WEATHER', label: 'Weather' },
  { code: 'OTHER', label: 'Other (see note)' },
]);

/** Label for a reason code ("EQUIPMENT" -> "Equipment not available"). */
export const delayReasonLabel = (code) => DELAY_REASONS.find((reason) => reason.code === code)?.label ?? code;

/**
 * Machine-readable error codes, sent to the browser in `details.code` so the
 * UI can react (for example, offer "Start anyway" for OUT_OF_SEQUENCE).
 */
export const ACTION_ERROR_CODES = Object.freeze({
  validation: 'VALIDATION',
  permission: 'PERMISSION',
  notFound: 'NOT_FOUND',
  notInTurnaround: 'NOT_IN_TURNAROUND',
  invalidState: 'INVALID_STATE',
  outOfSequence: 'OUT_OF_SEQUENCE',
  noTransition: 'NO_TRANSITION',
  transitionNeedsFields: 'TRANSITION_NEEDS_FIELDS',
  conflict: 'CONFLICT',
});

/**
 * A recorded time belongs to the task's *current* run only if Jira's
 * `statuscategorychangedate` (when the task entered its current status
 * category) is no later than this long after we recorded it. Our own status
 * change happens a second or two after we take the time, so one minute is
 * plenty; a task moved back and forth in Jira later than that has started a
 * new run, and the old recorded time is ignored.
 */
export const RECORD_GRACE_MS = MINUTE_MS;

/** Version of the `aveoops-task-ops` value, for future migrations. */
export const TASK_OPS_SCHEMA_VERSION = 1;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;
/** Control characters other than tab and newline are removed from notes. */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const toIso = (ms) => new Date(ms).toISOString();
const isoOrNull = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null);

/**
 * Builds a user-facing error carrying a machine-readable code.
 * @param {string} code One of ACTION_ERROR_CODES.
 * @param {string} message
 * @param {object} [details]
 */
export function actionError(code, message, details = {}) {
  return new UserFacingError(message, { ...details, code });
}

/** The choices the UI offers, from the same constants the server validates against. */
export function taskActionOptions() {
  return {
    startOffsetsMin: [...START_OFFSETS_MIN],
    delayReasons: DELAY_REASONS.map((reason) => ({ ...reason })),
    delayMinutes: { ...DELAY_MINUTES },
    maxNoteLength: MAX_NOTE_LENGTH,
  };
}

// ---------------------------------------------------------------------------
// Input from the browser
// ---------------------------------------------------------------------------

/**
 * Validates and normalises a task action request.
 *
 * @param {'start'|'complete'|'reportDelay'} action
 * @param {object} payload What the browser sent.
 * @returns {{ action: string, turnaroundKey: string, taskKey: string, requestId: string,
 *   startOffsetMin?: number, confirmOutOfSequence?: boolean,
 *   reasonCode?: string, minutes?: number, note?: string|null }}
 * @throws {UserFacingError} code VALIDATION, with `fieldErrors`.
 */
export function validateTaskActionInput(action, payload = {}) {
  if (!Object.values(TASK_ACTIONS).includes(action)) {
    throw actionError(ACTION_ERROR_CODES.validation, `Unknown task action "${action}".`);
  }
  const input = payload ?? {};
  const fieldErrors = {};
  const value = { action };

  for (const field of ['turnaroundKey', 'taskKey']) {
    const key = typeof input[field] === 'string' ? input[field].trim().toUpperCase() : '';
    if (!ISSUE_KEY_PATTERN.test(key)) fieldErrors[field] = 'A Jira work item key such as TURN-12 is required.';
    value[field] = key;
  }

  // One id per confirmed click; a retry of the same click reuses it.
  const requestId = typeof input.requestId === 'string' ? input.requestId.trim().toLowerCase() : '';
  if (!UUID_PATTERN.test(requestId)) fieldErrors.requestId = 'A request id (UUID) is required.';
  value.requestId = requestId;

  if (action === TASK_ACTIONS.start) {
    const offset = input.startOffsetMin === undefined || input.startOffsetMin === null ? 0 : Number(input.startOffsetMin);
    if (!START_OFFSETS_MIN.includes(offset)) {
      fieldErrors.startOffsetMin = `Choose when the task started: ${START_OFFSETS_MIN.map((minutes) => (minutes === 0 ? 'now' : `${minutes} min ago`)).join(', ')}.`;
    }
    value.startOffsetMin = offset;
    value.confirmOutOfSequence = input.confirmOutOfSequence === true;
  }

  if (action === TASK_ACTIONS.reportDelay) {
    const reasonCode = typeof input.reasonCode === 'string' ? input.reasonCode.trim().toUpperCase() : '';
    if (!DELAY_REASONS.some((reason) => reason.code === reasonCode)) fieldErrors.reasonCode = 'Choose a delay reason.';
    value.reasonCode = reasonCode;

    const minutes = Number(input.minutes);
    if (!Number.isInteger(minutes) || minutes < DELAY_MINUTES.min || minutes > DELAY_MINUTES.max) {
      fieldErrors.minutes = `Enter whole minutes from ${DELAY_MINUTES.min} to ${DELAY_MINUTES.max}.`;
    }
    value.minutes = minutes;

    if (input.note !== undefined && input.note !== null && typeof input.note !== 'string') {
      fieldErrors.note = 'The note must be text.';
    }
    const note = typeof input.note === 'string' ? input.note.replace(CONTROL_CHARACTERS, '').trim() : '';
    if (note.length > MAX_NOTE_LENGTH) fieldErrors.note = `Keep the note under ${MAX_NOTE_LENGTH} characters.`;
    if (reasonCode === 'OTHER' && note === '' && !fieldErrors.note) fieldErrors.note = 'Add a note explaining the delay.';
    value.note = note === '' ? null : note;
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw actionError(ACTION_ERROR_CODES.validation, 'Please correct the highlighted fields.', { fieldErrors });
  }
  return value;
}

// ---------------------------------------------------------------------------
// The ops record
// ---------------------------------------------------------------------------

/**
 * Returns a complete, well-formed ops record from whatever is stored (or
 * nothing), so the rest of the code never has to check for missing fields.
 *
 * @param {object|null|undefined} raw The stored `aveoops-task-ops` value.
 * @param {string|null} [turnaroundKey]
 */
export function normaliseTaskOps(raw, turnaroundKey = null) {
  const ops = raw && typeof raw === 'object' ? raw : {};
  return {
    schemaVersion: TASK_OPS_SCHEMA_VERSION,
    turnaroundKey: ops.turnaroundKey ?? turnaroundKey ?? null,
    actualStart: isoOrNull(ops.actualStart),
    startRecordedAt: isoOrNull(ops.startRecordedAt),
    startOffsetMin: Number.isFinite(ops.startOffsetMin) ? ops.startOffsetMin : null,
    startedBy: ops.startedBy ?? null,
    startedByName: ops.startedByName ?? null,
    actualFinish: isoOrNull(ops.actualFinish),
    finishedBy: ops.finishedBy ?? null,
    finishedByName: ops.finishedByName ?? null,
    outOfSequence: ops.outOfSequence && typeof ops.outOfSequence === 'object' ? ops.outOfSequence : null,
    delays: Array.isArray(ops.delays) ? ops.delays.filter((delay) => delay && typeof delay === 'object') : [],
    events: Array.isArray(ops.events) ? ops.events.filter((event) => event && typeof event === 'object') : [],
  };
}

/**
 * The recorded start and finish that apply to the task's current run.
 *
 * A task moved back to To Do and started again in Jira keeps its old record
 * until someone records a new time. Comparing the record with Jira's
 * `statuscategorychangedate` tells the two runs apart:
 *  - In Progress: the start counts if the task entered In Progress no later
 *    than shortly after we recorded the start (RECORD_GRACE_MS).
 *  - Done: the finish counts on the same rule against the time it entered
 *    Done; the start counts with a valid finish, or if it was recorded before
 *    the task entered Done.
 *  - To Do: nothing has happened in the current run.
 * Without `statuscategorychangedate`, recorded times are trusted.
 *
 * @param {object} params
 * @param {string} params.state Task state (TASK_STATES).
 * @param {ReturnType<typeof normaliseTaskOps>} params.ops
 * @param {unknown} params.statusCategoryChangedAt Jira's field, as returned.
 * @returns {{ actualStart: string|null, actualFinish: string|null }}
 */
export function recordedTimes({ state, ops, statusCategoryChangedAt }) {
  const changedMs = parseJiraDateTime(statusCategoryChangedAt);
  const startAnchor = ops.startRecordedAt ?? ops.actualStart;
  const enteredByRecord = (recordedIso) => changedMs === null || changedMs <= Date.parse(recordedIso) + RECORD_GRACE_MS;

  if (state === TASK_STATES.inProgress) {
    return { actualStart: ops.actualStart && enteredByRecord(startAnchor) ? ops.actualStart : null, actualFinish: null };
  }
  if (state === TASK_STATES.done) {
    const finishValid = Boolean(ops.actualFinish) && enteredByRecord(ops.actualFinish);
    const startValid =
      Boolean(ops.actualStart) && (finishValid || changedMs === null || Date.parse(startAnchor) <= changedMs + RECORD_GRACE_MS);
    return { actualStart: startValid ? ops.actualStart : null, actualFinish: finishValid ? ops.actualFinish : null };
  }
  return { actualStart: null, actualFinish: null };
}

/**
 * The delay report that currently constrains the forecast, if any: the latest
 * one for the task's current state (a "start" delay while it waits, a
 * "finish" delay while it runs), reported during the current run.
 *
 * @param {object} params
 * @param {string} params.state
 * @param {ReturnType<typeof normaliseTaskOps>} params.ops
 * @param {unknown} params.statusCategoryChangedAt
 * @returns {(object & { expectedAt: string }) | null}
 */
export function activeDelay({ state, ops, statusCategoryChangedAt }) {
  if (state === TASK_STATES.done) return null;
  const phase = state === TASK_STATES.inProgress ? 'finish' : 'start';
  const changedMs = parseJiraDateTime(statusCategoryChangedAt);
  let latest = null;
  for (const delay of ops.delays) {
    const reportedMs = Date.parse(delay.reportedAt);
    if (delay.phase !== phase || Number.isNaN(reportedMs) || !Number.isFinite(delay.minutes)) continue;
    // A delay reported before the task entered its current state belongs to an earlier run.
    if (changedMs !== null && reportedMs < changedMs - RECORD_GRACE_MS) continue;
    if (!latest || reportedMs >= Date.parse(latest.reportedAt)) latest = delay;
  }
  if (!latest) return null;
  return { ...latest, expectedAt: toIso(Date.parse(latest.reportedAt) + latest.minutes * MINUTE_MS) };
}

/**
 * The engine inputs for a delay: `notBefore` for a task waiting to start,
 * `finishNotBefore` for a running one.
 *
 * @param {ReturnType<typeof activeDelay>} delay
 */
export function delayConstraints(delay) {
  if (!delay) return { notBefore: null, finishNotBefore: null };
  return delay.phase === 'start'
    ? { notBefore: delay.expectedAt, finishNotBefore: null }
    : { notBefore: null, finishNotBefore: delay.expectedAt };
}

/** A note as compared for duplicates: trimmed, spaces collapsed, case ignored; empty = none. */
const comparableNote = (note) => (typeof note === 'string' ? note.trim().replace(/\s+/g, ' ').toLowerCase() : '');

/**
 * Content-based duplicate detection for Report delay (Phase 2 live test 6).
 *
 * The request id only protects a retry of the *same* click. A crew member who
 * submits the same report again (or two people reporting the same thing from
 * two screens) sends a new request id each time, so the id alone cannot catch
 * it. A new report is therefore also a duplicate when it repeats the task's
 * **active** delay while that delay is still running:
 *   - same phase and run (activeDelay only returns the delay for the task's
 *     current state, reported since it entered that state);
 *   - same reason, same minutes, same note (spaces and case ignored);
 *   - submitted before the active delay's expected time has passed.
 *
 * Still accepted as separate reports, on purpose:
 *   - a different reason, a revised number of minutes, or a different note;
 *   - the same report after the previous one has run out ("still not here,
 *     another 10 min");
 *   - a report after the task changed state (start delay → finish delay), or
 *     after it was reopened;
 *   - repeating an older report when a different one is now the active one
 *     (it becomes the latest again, which changes the forecast).
 * The reporter is not compared: the same delay reported by a second person is
 * the same operational fact.
 *
 * @param {object} params
 * @param {string} params.state The task's state now.
 * @param {ReturnType<typeof normaliseTaskOps>} params.ops
 * @param {unknown} params.statusCategoryChangedAt
 * @param {{ reasonCode: string, minutes: number, note?: string|null }} params.report The new report.
 * @param {number} params.nowMs Server time of the new report.
 * @returns {(object & { expectedAt: string }) | null} The active delay it repeats, or null.
 */
export function findDuplicateDelay({ state, ops, statusCategoryChangedAt, report, nowMs }) {
  const active = activeDelay({ state, ops, statusCategoryChangedAt });
  if (!active) return null;
  if (!(nowMs < Date.parse(active.expectedAt))) return null;
  if (active.reasonCode !== report.reasonCode || active.minutes !== report.minutes) return null;
  if (comparableNote(active.note) !== comparableNote(report.note)) return null;
  return active;
}

/** The answer for a duplicate report: what is already there, and how to report something new. */
function duplicateDelayMessage(code, delay) {
  const who = delay.reportedByName ? ` by ${delay.reportedByName}` : '';
  return (
    `This delay is already reported on ${code}: ${delayReasonLabel(delay.reasonCode)}, ${delay.minutes} min, ` +
    `at ${timeOfDay(delay.reportedAt)}${who}. Nothing was added and no comment was posted. ` +
    'To report a new delay, change the reason, the minutes or the note.'
  );
}

// ---------------------------------------------------------------------------
// Deciding what an action does
// ---------------------------------------------------------------------------

/**
 * @typedef {object} TaskSnapshot The task as read from Jira just now (see model.js, taskSnapshot).
 * @property {string} key
 * @property {string} code
 * @property {string} name
 * @property {'notStarted'|'inProgress'|'done'} state
 * @property {ReturnType<typeof normaliseTaskOps>} ops
 * @property {{ actualStart: string|null, actualFinish: string|null }} recorded From recordedTimes.
 * @property {Array<{key: string, code: string, name: string}>} openBlockers Predecessors that are not Done.
 */

/**
 * @typedef {object} ActingUser
 * @property {string|null} accountId From the Forge resolver context, never the payload.
 * @property {string|null} displayName
 */

const timeOfDay = (iso) => `${new Date(iso).toISOString().slice(11, 16)} UTC`;

/**
 * Decides what an action does, from the task as it is now. Pure.
 *
 * @param {object} params
 * @param {ReturnType<typeof validateTaskActionInput>} params.input
 * @param {TaskSnapshot} params.snapshot
 * @param {number} params.now Server time (ms).
 * @param {ActingUser} params.user
 * @returns {{ kind: 'alreadyApplied', message: string }
 *   | { kind: 'apply', transitionTo: 'indeterminate'|'done'|null, change: object }}
 * @throws {UserFacingError} When the action is refused (INVALID_STATE, OUT_OF_SEQUENCE, VALIDATION).
 */
export function planTaskAction({ input, snapshot, now, user }) {
  const nowIso = toIso(now);
  const { ops, state, recorded, code } = snapshot;
  const base = { requestId: input.requestId, at: nowIso, by: user.accountId ?? null, byName: user.displayName ?? null };

  // The same click arriving twice (a retry, a double submit): nothing more to do.
  // Report delay is the exception: its comment may still be missing, so it goes on.
  if (input.action !== TASK_ACTIONS.reportDelay && ops.events.some((event) => event.requestId === input.requestId)) {
    return { kind: 'alreadyApplied', message: 'This update was already recorded.' };
  }

  if (input.action === TASK_ACTIONS.start) {
    if (state === TASK_STATES.done) {
      throw actionError(ACTION_ERROR_CODES.invalidState, `${code} is already Done. If it really restarted, move it back to In Progress in Jira first.`, {
        state,
      });
    }
    if (state === TASK_STATES.inProgress && recorded.actualStart) {
      const who = ops.startedByName ? ` by ${ops.startedByName}` : '';
      return { kind: 'alreadyApplied', message: `${code} was already started at ${timeOfDay(recorded.actualStart)}${who}.` };
    }
    if (snapshot.openBlockers.length > 0 && !input.confirmOutOfSequence) {
      const names = snapshot.openBlockers.map((blocker) => `${blocker.code} ${blocker.name}`).join(', ');
      throw actionError(ACTION_ERROR_CODES.outOfSequence, `${code} is still blocked by: ${names}. Confirm to start it anyway.`, {
        openBlockers: snapshot.openBlockers,
      });
    }
    return {
      kind: 'apply',
      // A task already In Progress in Jira (moved there by hand) only needs its time recorded.
      transitionTo: state === TASK_STATES.notStarted ? 'indeterminate' : null,
      change: {
        ...base,
        type: TASK_ACTIONS.start,
        actualStart: toIso(now - input.startOffsetMin * MINUTE_MS),
        startRecordedAt: nowIso,
        startOffsetMin: input.startOffsetMin,
        outOfSequence:
          snapshot.openBlockers.length > 0
            ? { confirmedBy: base.by, confirmedByName: base.byName, confirmedAt: nowIso, openBlockers: snapshot.openBlockers.map((blocker) => blocker.code) }
            : null,
      },
    };
  }

  if (input.action === TASK_ACTIONS.complete) {
    if (state === TASK_STATES.notStarted) {
      throw actionError(ACTION_ERROR_CODES.invalidState, `${code} has not started. Start it first, then complete it.`, { state });
    }
    if (state === TASK_STATES.done && recorded.actualFinish) {
      const who = ops.finishedByName ? ` by ${ops.finishedByName}` : '';
      return { kind: 'alreadyApplied', message: `${code} was already completed at ${timeOfDay(recorded.actualFinish)}${who}.` };
    }
    return {
      kind: 'apply',
      transitionTo: state === TASK_STATES.inProgress ? 'done' : null,
      change: { ...base, type: TASK_ACTIONS.complete, actualFinish: nowIso },
    };
  }

  // Report delay.
  if (state === TASK_STATES.done) {
    throw actionError(ACTION_ERROR_CODES.invalidState, `${code} is already Done; a delay can only be reported on a task that is waiting or running.`, {
      state,
    });
  }
  const existing = ops.delays.find((delay) => delay.requestId === input.requestId);
  if (existing) return { kind: 'apply', transitionTo: null, change: { ...base, type: TASK_ACTIONS.reportDelay, delay: existing } };
  // A new click repeating the active delay: nothing to write, no comment.
  const duplicate = findDuplicateDelay({ state, ops, statusCategoryChangedAt: snapshot.statusCategoryChangedAt, report: input, nowMs: now });
  if (duplicate) return { kind: 'alreadyApplied', message: duplicateDelayMessage(code, duplicate), duplicateOf: duplicate };
  if (ops.delays.length >= MAX_DELAYS_PER_TASK) {
    throw actionError(ACTION_ERROR_CODES.validation, `${code} already has ${MAX_DELAYS_PER_TASK} delay reports, the most AveoOps keeps on one task.`);
  }
  return {
    kind: 'apply',
    transitionTo: null,
    change: {
      ...base,
      type: TASK_ACTIONS.reportDelay,
      delay: {
        requestId: input.requestId,
        phase: state === TASK_STATES.inProgress ? 'finish' : 'start',
        reasonCode: input.reasonCode,
        minutes: input.minutes,
        note: input.note ?? null,
        reportedAt: nowIso,
        reportedBy: base.by,
        reportedByName: base.byName,
        commentId: null,
      },
    },
  };
}

/**
 * Applies a planned change to the ops record as it is *now* (re-read just
 * before writing, after any status change). Jira properties have no
 * conditional update, so this is where "the first person to record a time
 * wins" is enforced.
 *
 * @param {TaskSnapshot} fresh The task re-read after the transition.
 * @param {object} change From planTaskAction.
 * @returns {{ ops: ReturnType<typeof normaliseTaskOps>, changed: boolean,
 *   outcome: 'applied'|'alreadyApplied'|'conflict', message?: string }}
 */
export function mergeTaskOps(fresh, change) {
  const ops = structuredClone(fresh.ops);
  const event = { requestId: change.requestId, type: change.type, at: change.at, by: change.by, byName: change.byName, outcome: 'applied' };
  const finish = (message) => {
    ops.events = [...ops.events, event].slice(-MAX_EVENTS_PER_TASK);
    return { ops, changed: true, outcome: 'applied', ...(message ? { message } : {}) };
  };

  if (change.type !== TASK_ACTIONS.reportDelay && ops.events.some((existing) => existing.requestId === change.requestId)) {
    return { ops, changed: false, outcome: 'alreadyApplied', message: 'This update was already recorded.' };
  }

  if (change.type === TASK_ACTIONS.start) {
    if (fresh.state !== TASK_STATES.inProgress) {
      return { ops, changed: false, outcome: 'conflict', message: `${fresh.code} changed status while it was being started (now ${fresh.state}).` };
    }
    if (fresh.recorded.actualStart) {
      const who = ops.startedByName ? ` by ${ops.startedByName}` : '';
      return { ops, changed: false, outcome: 'alreadyApplied', message: `${fresh.code} was already started at ${timeOfDay(fresh.recorded.actualStart)}${who}.` };
    }
    // Times from an earlier run (before the task was reopened) are replaced, and kept in the log.
    if (ops.actualStart || ops.actualFinish) event.replaced = { actualStart: ops.actualStart, actualFinish: ops.actualFinish };
    Object.assign(ops, {
      actualStart: change.actualStart,
      startRecordedAt: change.startRecordedAt,
      startOffsetMin: change.startOffsetMin,
      startedBy: change.by,
      startedByName: change.byName,
      actualFinish: null,
      finishedBy: null,
      finishedByName: null,
    });
    // The override stays on the task for good (approved decision 2).
    if (change.outOfSequence) ops.outOfSequence = change.outOfSequence;
    Object.assign(event, { actualStart: change.actualStart, startOffsetMin: change.startOffsetMin, outOfSequence: Boolean(change.outOfSequence) });
    return finish();
  }

  if (change.type === TASK_ACTIONS.complete) {
    if (fresh.state !== TASK_STATES.done) {
      return { ops, changed: false, outcome: 'conflict', message: `${fresh.code} changed status while it was being completed (now ${fresh.state}).` };
    }
    if (fresh.recorded.actualFinish) {
      const who = ops.finishedByName ? ` by ${ops.finishedByName}` : '';
      return { ops, changed: false, outcome: 'alreadyApplied', message: `${fresh.code} was already completed at ${timeOfDay(fresh.recorded.actualFinish)}${who}.` };
    }
    Object.assign(ops, { actualFinish: change.actualFinish, finishedBy: change.by, finishedByName: change.byName });
    event.actualFinish = change.actualFinish;
    return finish();
  }

  // Report delay: add it once; a retry finds it already there.
  if (ops.delays.some((delay) => delay.requestId === change.delay.requestId)) {
    return { ops, changed: false, outcome: 'applied' };
  }
  if (fresh.state === TASK_STATES.done) {
    return { ops, changed: false, outcome: 'conflict', message: `${fresh.code} was completed while the delay was being reported.` };
  }
  // Checked again on the fresh record: the same report may have been stored
  // from another screen between this request's first read and now.
  const duplicate = findDuplicateDelay({
    state: fresh.state,
    ops,
    statusCategoryChangedAt: fresh.statusCategoryChangedAt,
    report: change.delay,
    nowMs: Date.parse(change.at),
  });
  if (duplicate) return { ops, changed: false, outcome: 'alreadyApplied', message: duplicateDelayMessage(fresh.code, duplicate) };
  if (ops.delays.length >= MAX_DELAYS_PER_TASK) {
    throw actionError(ACTION_ERROR_CODES.validation, `${fresh.code} already has ${MAX_DELAYS_PER_TASK} delay reports, the most AveoOps keeps on one task.`);
  }
  // The phase follows the task's state now, in case it changed since the click.
  const delay = { ...change.delay, phase: fresh.state === TASK_STATES.inProgress ? 'finish' : 'start' };
  ops.delays = [...ops.delays, delay];
  Object.assign(event, { reasonCode: delay.reasonCode, minutes: delay.minutes, phase: delay.phase });
  return finish();
}

/**
 * Stores the id of the Jira comment that announced a delay.
 * @param {ReturnType<typeof normaliseTaskOps>} ops
 * @param {string} requestId
 * @param {string} commentId
 */
export function withDelayCommentId(ops, requestId, commentId) {
  return { ...ops, delays: ops.delays.map((delay) => (delay.requestId === requestId ? { ...delay, commentId: String(commentId) } : delay)) };
}

// ---------------------------------------------------------------------------
// Jira helpers: permissions, transitions, the delay comment
// ---------------------------------------------------------------------------

/** Jira project permissions each action needs (checked before anything changes). */
export const REQUIRED_PERMISSIONS = Object.freeze({
  [TASK_ACTIONS.start]: ['TRANSITION_ISSUES', 'EDIT_ISSUES'],
  [TASK_ACTIONS.complete]: ['TRANSITION_ISSUES', 'EDIT_ISSUES'],
  [TASK_ACTIONS.reportDelay]: ['EDIT_ISSUES', 'ADD_COMMENTS'],
});

const PERMISSION_NAMES = { TRANSITION_ISSUES: 'Transition work items', EDIT_ISSUES: 'Edit work items', ADD_COMMENTS: 'Add comments' };

/**
 * Lists the permissions the user lacks for an action, by their Jira names.
 * @param {string} action
 * @param {{ permissions?: Record<string, { havePermission?: boolean }> }} myPermissions GET /mypermissions response.
 * @returns {string[]}
 */
export function missingPermissions(action, myPermissions) {
  return REQUIRED_PERMISSIONS[action]
    .filter((key) => myPermissions?.permissions?.[key]?.havePermission !== true)
    .map((key) => PERMISSION_NAMES[key]);
}

/**
 * Picks the workflow transition that moves a work item into a status category
 * ('indeterminate' = In Progress, 'done' = Done). Works with any workflow
 * because it goes by category, not by name.
 *
 * @param {Array<object>} transitions GET /issue/{key}/transitions?expand=transitions.fields
 * @param {'indeterminate'|'done'} targetCategory
 * @returns {{ id: string, name: string }}
 * @throws {UserFacingError} NO_TRANSITION, or TRANSITION_NEEDS_FIELDS if it asks for required fields.
 */
export function pickTransition(transitions, targetCategory) {
  const label = targetCategory === 'done' ? 'Done' : 'In Progress';
  const candidates = (transitions ?? []).filter(
    (transition) => transition?.to?.statusCategory?.key === targetCategory && transition.isAvailable !== false,
  );
  if (candidates.length === 0) {
    throw actionError(ACTION_ERROR_CODES.noTransition, `No workflow transition to an ${label} status is available to you on this work item.`, {
      targetCategory,
    });
  }
  const requiredFields = (transition) =>
    Object.entries(transition.fields ?? {})
      .filter(([, field]) => field?.required && !field?.hasDefaultValue)
      .map(([id, field]) => field?.name ?? id);
  const usable = candidates.find((transition) => requiredFields(transition).length === 0);
  if (!usable) {
    const fields = requiredFields(candidates[0]);
    throw actionError(
      ACTION_ERROR_CODES.transitionNeedsFields,
      `The "${candidates[0].name}" transition asks for ${fields.join(', ')}. Update this work item in Jira instead.`,
      { targetCategory, fields },
    );
  }
  return { id: String(usable.id), name: usable.name };
}

/**
 * The body of the Jira comment that announces a delay, in Atlassian Document
 * Format. All user text goes into plain text nodes, so a note cannot inject
 * links or formatting. The reporter is a mention node, which Jira renders as
 * their current name.
 *
 * @param {object} params
 * @param {{ code: string, name: string }} params.task
 * @param {string} [params.flightNumber]
 * @param {object} params.delay The stored delay entry.
 * @returns {object} ADF document.
 */
export function delayCommentBody({ task, flightNumber, delay }) {
  const expectedAt = toIso(Date.parse(delay.reportedAt) + delay.minutes * MINUTE_MS);
  const what = delay.phase === 'finish' ? 'Expected to finish no earlier than' : 'Expected to start no earlier than';
  const text = (value, marks) => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });
  const reporter = delay.reportedBy
    ? { type: 'mention', attrs: { id: delay.reportedBy, ...(delay.reportedByName ? { text: `@${delay.reportedByName}` } : {}) } }
    : text(delay.reportedByName ?? 'an AveoOps user');

  const content = [
    {
      type: 'paragraph',
      content: [
        text('AveoOps delay report: ', [{ type: 'strong' }]),
        text(`${task.name} (${task.code})${flightNumber ? `, flight ${flightNumber}` : ''}, ${delay.minutes} min, ${delayReasonLabel(delay.reasonCode)}.`),
      ],
    },
    {
      type: 'paragraph',
      content: [text(`${what} ${timeOfDay(expectedAt)}. Reported by `), reporter, text(` at ${timeOfDay(delay.reportedAt)}.`)],
    },
  ];
  if (delay.note) content.push({ type: 'paragraph', content: [text('Note: ', [{ type: 'strong' }]), text(delay.note)] });
  return { type: 'doc', version: 1, content };
}

/**
 * Comments that could be the one an earlier attempt of this delay report
 * added: written by the same person, no earlier than the report (minus a
 * little clock tolerance). Their `aveoops-delay` property is then checked.
 *
 * @param {Array<object>} comments GET /issue/{key}/comment `comments`.
 * @param {{ accountId: string|null, reportedAt: string }} delay
 * @returns {string[]} Comment ids, newest first as given.
 */
export function delayCommentCandidates(comments, { accountId, reportedAt }) {
  const earliest = Date.parse(reportedAt) - 5 * 1000;
  return (comments ?? [])
    .filter((comment) => (accountId ? comment?.author?.accountId === accountId : true))
    .filter((comment) => {
      const created = parseJiraDateTime(comment?.created);
      return created !== null && created >= earliest;
    })
    .map((comment) => String(comment.id));
}
