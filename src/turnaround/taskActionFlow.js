/**
 * The step-by-step flow of a crew task action (Start, Complete, Report delay).
 *
 * This module is pure: every Jira and storage operation is passed in as a
 * function (`ports`), so tests/taskActionFlow.test.mjs runs the real flow
 * against a fake Jira that can fail at any step. taskActions.js supplies the
 * real Forge implementations (all Jira calls as the signed-in user).
 *
 * The flow (docs/PHASE2_ARCHITECTURE.md, section 5):
 *   1. validate the input;
 *   2. read the turnaround and all its tasks; check the task belongs to it;
 *   3. check the user's Jira permissions BEFORE changing anything;
 *   4. plan: already done / refused / what to change;
 *   5. move the Jira status if needed (by status category);
 *   6. re-read the task and merge the change into its record (first writer wins);
 *   7. Report delay: add exactly one Jira comment;
 *   8. write a new change token and return the refreshed turnaround.
 *
 * Order of writes: the status first, then the record. If the record cannot be
 * saved after the status moved, the action still succeeds with a warning: the
 * task shows an approximate (≈) time, and pressing the button again records
 * the exact one, because the planner then sees "In Progress without a time".
 */
import { PROPERTY_KEYS } from '../config.js';
import { taskSnapshot } from './model.js';
import {
  ACTION_ERROR_CODES,
  TASK_ACTIONS,
  actionError,
  validateTaskActionInput,
  planTaskAction,
  mergeTaskOps,
  missingPermissions,
  pickTransition,
  withDelayCommentId,
  delayCommentBody,
  delayCommentCandidates,
} from './taskOps.js';

/**
 * @typedef {object} TaskActionPorts Everything the flow does to the outside world.
 * @property {(key: string) => Promise<object>} readTurnaroundIssue Parent with its `aveoops-turnaround` property.
 * @property {(refs: Array<{key: string, id: string}>) => Promise<Array<object>>} readTaskIssues All tasks (status, links, both properties).
 * @property {(key: string) => Promise<object>} readTaskIssue One task, strongly consistent.
 * @property {(key: string) => Promise<object>} getMyPermissions GET /mypermissions for that work item.
 * @property {() => Promise<{accountId?: string, displayName?: string}>} getMyself
 * @property {(key: string) => Promise<Array<object>>} getTransitions With fields expanded.
 * @property {(key: string, transitionId: string) => Promise<void>} doTransition
 * @property {(key: string, value: object) => Promise<void>} putTaskOps Writes `aveoops-task-ops`.
 * @property {(key: string) => Promise<Array<object>>} listRecentComments Newest first.
 * @property {(commentId: string) => Promise<object|null>} getDelayCommentProperty Value of `aveoops-delay`, or null.
 * @property {(key: string, body: object, property: object) => Promise<{id: string}>} addComment
 * @property {(turnaroundKey: string) => Promise<string>} bumpRevision
 * @property {(turnaroundKey: string) => Promise<unknown>} [requestEvaluation] Phase 3: queue an escalation evaluation.
 * @property {(turnaroundKey: string) => Promise<object>} refreshTurnaround The live view (and cache).
 * @property {(message: string, error?: unknown) => void} [logWarning]
 */

/** Adds an action error code to a Jira failure (from its HTTP status) so the UI can react. */
function withErrorCode(error) {
  if (!error?.userFacing || error.details?.code) return error;
  const code = { 403: ACTION_ERROR_CODES.permission, 404: ACTION_ERROR_CODES.notFound, 409: ACTION_ERROR_CODES.conflict }[error.details?.status];
  if (!code) return error;
  error.details = { ...error.details, code };
  return error;
}

const TARGET_LABELS = { indeterminate: 'In Progress', done: 'Done' };

/**
 * Finds the comment an earlier attempt of this delay report already added, or
 * adds it. Only a retry needs the search; a first attempt cannot have one.
 *
 * @returns {Promise<string>} The comment id.
 */
async function ensureDelayComment({ ports, taskKey, turnaroundKey, snapshot, flightNumber, delay, searchFirst }) {
  if (searchFirst) {
    const comments = await ports.listRecentComments(taskKey);
    for (const commentId of delayCommentCandidates(comments, { accountId: delay.reportedBy, reportedAt: delay.reportedAt })) {
      const property = await ports.getDelayCommentProperty(commentId);
      if (property?.requestId === delay.requestId) return commentId;
    }
  }
  const created = await ports.addComment(taskKey, delayCommentBody({ task: snapshot, flightNumber, delay }), {
    requestId: delay.requestId,
    turnaroundKey,
    taskKey,
  });
  return String(created.id);
}

/**
 * Runs one crew action.
 *
 * @param {object} params
 * @param {'start'|'complete'|'reportDelay'} params.action
 * @param {object} params.payload From the browser.
 * @param {{ accountId?: string }} [params.context] Forge resolver context; the only source of the user's identity.
 * @param {TaskActionPorts} params.ports
 * @param {() => number} params.clock Server time.
 * @returns {Promise<{ action: string, outcome: 'applied'|'alreadyApplied', message: string|null,
 *   taskKey: string, turnaroundKey: string, recorded: object|null, warnings: Array<{code: string, message: string}>, view: object|null }>}
 */
export async function runTaskAction({ action, payload, context, ports, clock }) {
  try {
    return await run({ action, payload, context, ports, clock });
  } catch (error) {
    throw withErrorCode(error);
  }
}

async function run({ action, payload, context, ports, clock }) {
  const now = clock();
  const input = validateTaskActionInput(action, payload);
  const { turnaroundKey, taskKey } = input;

  // --- 2. The turnaround, its tasks, and membership --------------------------------
  const parent = await ports.readTurnaroundIssue(turnaroundKey);
  const data = parent?.properties?.[PROPERTY_KEYS.turnaround];
  if (!data) throw actionError(ACTION_ERROR_CODES.notFound, `${turnaroundKey} is not an AveoOps turnaround.`);
  if (!data.setupComplete) {
    throw actionError(ACTION_ERROR_CODES.invalidState, `${turnaroundKey} was not fully set up, so its tasks cannot be updated from AveoOps.`);
  }
  if (!(data.tasks ?? []).some((ref) => ref.key === taskKey)) {
    throw actionError(ACTION_ERROR_CODES.notInTurnaround, `${taskKey} is not one of the ground tasks of ${turnaroundKey}.`);
  }

  // --- 3. Tasks, permissions and the user's name, in parallel ------------------------
  const [taskIssues, permissions, myself] = await Promise.all([
    ports.readTaskIssues(data.tasks),
    ports.getMyPermissions(taskKey),
    // The name is only for display in the record; never fail the action for it.
    ports.getMyself().catch(() => null),
  ]);
  const issue = taskIssues.find((candidate) => candidate.key === taskKey);
  if (!issue) throw actionError(ACTION_ERROR_CODES.notFound, `${taskKey} is no longer in Jira, or you cannot see it.`);
  const snapshot = taskSnapshot(issue, taskIssues);
  if (snapshot.turnaroundKey && snapshot.turnaroundKey !== turnaroundKey) {
    throw actionError(ACTION_ERROR_CODES.notInTurnaround, `${taskKey} belongs to ${snapshot.turnaroundKey}, not ${turnaroundKey}.`);
  }
  const missing = missingPermissions(action, permissions);
  if (missing.length > 0) {
    throw actionError(ACTION_ERROR_CODES.permission, `You need the ${missing.join(' and ')} permissions in this Jira project to do that. Nothing was changed.`, {
      missingPermissions: missing,
    });
  }
  const user = { accountId: context?.accountId ?? myself?.accountId ?? null, displayName: myself?.displayName ?? null };

  // --- 4. Plan ---------------------------------------------------------------------------
  const plan = planTaskAction({ input, snapshot, now, user });
  const warnings = [];
  let outcome = 'alreadyApplied';
  let message = plan.kind === 'alreadyApplied' ? plan.message : null;
  let recorded = null;

  if (plan.kind === 'apply') {
    // --- 5. Status ------------------------------------------------------------------------
    // M0: TURN's transitions are global, so Jira would accept a move to the
    // status the task is already in; the planner only asks for a real change.
    let transitioned = false;
    if (plan.transitionTo) {
      const transition = pickTransition(await ports.getTransitions(taskKey), plan.transitionTo);
      await ports.doTransition(taskKey, transition.id);
      transitioned = true;
    }

    // --- 6. Re-read and merge (first writer wins) ------------------------------------------
    const fresh = taskSnapshot(await ports.readTaskIssue(taskKey), taskIssues);
    const merged = mergeTaskOps(fresh, plan.change);
    if (merged.outcome === 'conflict') {
      throw actionError(ACTION_ERROR_CODES.conflict, `${merged.message} Someone else just updated this task; it has been reloaded.`);
    }
    outcome = merged.outcome;
    message = merged.message ?? null;
    let ops = merged.ops;
    let saved = !merged.changed;
    if (merged.changed) {
      try {
        await ports.putTaskOps(taskKey, ops);
        saved = true;
      } catch (error) {
        // Nothing changed yet: report the failure as it is.
        if (!transitioned) throw error;
        // The status already moved: keep the action, say what is missing.
        ports.logWarning?.(`Recording ${action} on ${taskKey} failed after the status change`, error);
        warnings.push({
          code: 'PARTIAL',
          message: `${snapshot.code} is now ${TARGET_LABELS[plan.transitionTo]} in Jira, but the exact time could not be saved (${error.message}). It shows an approximate time; press the button again to record the exact one.`,
        });
      }
    }

    if (saved) {
      if (plan.change.type === TASK_ACTIONS.start) recorded = { actualStart: ops.actualStart, startOffsetMin: ops.startOffsetMin };
      if (plan.change.type === TASK_ACTIONS.complete) recorded = { actualFinish: ops.actualFinish };
    }

    // --- 7. Report delay: exactly one Jira comment ---------------------------------------
    if (plan.change.type === TASK_ACTIONS.reportDelay && saved) {
      const delay = ops.delays.find((entry) => entry.requestId === input.requestId);
      recorded = delay ? { delay } : null;
      if (delay && !delay.commentId) {
        try {
          const commentId = await ensureDelayComment({
            ports,
            taskKey,
            turnaroundKey,
            snapshot,
            flightNumber: data.flightNumber,
            delay,
            // A delay that was already stored may have its comment from an earlier attempt.
            searchFirst: !merged.changed,
          });
          ops = withDelayCommentId(ops, input.requestId, commentId);
          recorded = { delay: ops.delays.find((entry) => entry.requestId === input.requestId) };
          try {
            await ports.putTaskOps(taskKey, ops);
          } catch (error) {
            // The comment exists; a retry finds it by its property, so it is never added twice.
            ports.logWarning?.(`Saving the comment id on ${taskKey} failed`, error);
          }
        } catch (error) {
          ports.logWarning?.(`Adding the delay comment on ${taskKey} failed`, error);
          warnings.push({
            code: 'PARTIAL',
            message: `The delay is recorded and in the forecast, but the Jira comment could not be added (${error.message}). Send the report again to add it; it will not be duplicated.`,
          });
        }
      }
      // A retry of a delay that was already complete changes nothing.
      if (!merged.changed && delay?.commentId) outcome = 'alreadyApplied';
    }
  }

  // --- 8. Tell open pages, and return the fresh view ------------------------------------------
  if (outcome === 'applied') {
    try {
      await ports.bumpRevision(turnaroundKey);
    } catch (error) {
      // Pages still pick the change up on their 30-second full refresh.
      ports.logWarning?.(`Writing the change token for ${turnaroundKey} failed`, error);
    }
    // Phase 3: have the escalation rules look at the new situation now, rather
    // than waiting for the Jira event or the 5-minute sweep (which still catch up
    // if this push fails).
    try {
      await ports.requestEvaluation?.(turnaroundKey);
    } catch (error) {
      ports.logWarning?.(`Queueing the escalation evaluation of ${turnaroundKey} failed`, error);
    }
  }
  let view = null;
  try {
    view = await ports.refreshTurnaround(turnaroundKey);
  } catch (error) {
    ports.logWarning?.(`Refreshing ${turnaroundKey} after ${action} failed`, error);
    warnings.push({ code: 'REFRESH', message: `The update was saved, but the turnaround could not be reloaded (${error.message}). Refresh the page.` });
  }

  return { action, outcome, message, taskKey, turnaroundKey, recorded, warnings, view };
}
