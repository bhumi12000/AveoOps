/**
 * Crew task actions on Forge: Start, Complete and Report delay.
 *
 * The decisions and the order of steps live in the pure modules taskOps.js
 * and taskActionFlow.js (unit tested). This file only supplies the real
 * operations ("ports") the flow calls. Every Jira call runs as the signed-in
 * user (`asUser`, through jiraRequest), so Jira itself enforces the Browse,
 * Transition, Edit and Add comments permissions for that person. Forge KVS
 * (as the app) only holds the turnaround's change token.
 */
import { route } from '@forge/api';
import { DELAY_COMMENT_PROPERTY_KEY, PROPERTY_KEYS } from '../config';
import { jiraRequest } from './jiraClient';
import { runTaskAction } from './taskActionFlow';
import { taskActionOptions, TASK_ACTIONS } from './taskOps';
import { UserFacingError } from './errors';
import { requestEvaluation } from '../lib/escalationPorts';
import {
  assertIssueKey,
  bumpTurnaroundRevision,
  getTurnaround,
  jiraReader,
  readTaskIssue,
  readTaskIssues,
} from './service';

/** Comments searched when a retried delay report looks for the comment an earlier attempt added. */
const RECENT_COMMENTS = 50;

/** The real Jira and storage operations used by the action flow. */
const forgePorts = Object.freeze({
  readTurnaroundIssue: (key) => jiraReader.readTurnaroundIssue(key),
  readTaskIssues: (refs) => readTaskIssues(refs, 'Read the turnaround tasks'),
  readTaskIssue: (key) => readTaskIssue(key),

  getMyPermissions: (key) =>
    jiraRequest({
      label: 'Check your Jira permissions',
      path: route`/rest/api/3/mypermissions?issueKey=${key}&permissions=${'TRANSITION_ISSUES,EDIT_ISSUES,ADD_COMMENTS'}`,
    }),

  getMyself: () => jiraRequest({ label: 'Read your Jira profile', path: route`/rest/api/3/myself` }),

  getTransitions: async (key) => {
    const data = await jiraRequest({
      label: `Read the workflow transitions of ${key}`,
      path: route`/rest/api/3/issue/${key}/transitions?expand=${'transitions.fields'}`,
    });
    return data?.transitions ?? [];
  },

  doTransition: (key, transitionId) =>
    jiraRequest({
      label: `Change the status of ${key}`,
      method: 'POST',
      path: route`/rest/api/3/issue/${key}/transitions`,
      body: { transition: { id: transitionId } },
    }),

  putTaskOps: (key, value) =>
    jiraRequest({
      label: `Save the recorded times of ${key}`,
      method: 'PUT',
      path: route`/rest/api/3/issue/${key}/properties/${PROPERTY_KEYS.taskOps}`,
      body: value,
    }),

  listRecentComments: async (key) => {
    const data = await jiraRequest({
      label: `Read recent comments on ${key}`,
      path: route`/rest/api/3/issue/${key}/comment?orderBy=${'-created'}&maxResults=${String(RECENT_COMMENTS)}`,
    });
    return data?.comments ?? [];
  },

  getDelayCommentProperty: async (commentId) => {
    try {
      const data = await jiraRequest({
        label: `Read comment ${commentId}`,
        path: route`/rest/api/3/comment/${commentId}/properties/${DELAY_COMMENT_PROPERTY_KEY}`,
      });
      return data?.value ?? null;
    } catch (error) {
      // 404: the comment has no AveoOps property, so it is not ours.
      if (error.details?.status === 404) return null;
      throw error;
    }
  },

  addComment: (key, body, propertyValue) =>
    jiraRequest({
      label: `Add the delay comment on ${key}`,
      method: 'POST',
      path: route`/rest/api/3/issue/${key}/comment`,
      body: { body, properties: [{ key: DELAY_COMMENT_PROPERTY_KEY, value: propertyValue }] },
    }),

  bumpRevision: (turnaroundKey) => bumpTurnaroundRevision(turnaroundKey),
  // Phase 3: no delay, so an escalation follows the crew's report within seconds.
  requestEvaluation: (turnaroundKey) => requestEvaluation(turnaroundKey, 'action', { delaySeconds: 0 }),
  refreshTurnaround: (turnaroundKey) => getTurnaround(turnaroundKey),
  logWarning: (message, error) => console.warn(message, error?.message ?? error),
});

/**
 * Runs a crew action for the signed-in user.
 *
 * @param {'start'|'complete'|'reportDelay'} action
 * @param {object} payload From the browser (see docs/PHASE2_ARCHITECTURE.md, section 4).
 * @param {{ accountId?: string }} context Forge resolver context.
 */
export function performTaskAction(action, payload, context) {
  return runTaskAction({ action, payload, context, ports: forgePorts, clock: Date.now });
}

export const startTask = (payload, context) => performTaskAction(TASK_ACTIONS.start, payload, context);
export const completeTask = (payload, context) => performTaskAction(TASK_ACTIONS.complete, payload, context);
export const reportDelay = (payload, context) => performTaskAction(TASK_ACTIONS.reportDelay, payload, context);

/** The fixed choices for the action forms (offsets, reasons, limits). */
export const getTaskActionOptions = () => taskActionOptions();

/**
 * Everything the ramp-team panel on a Jira work item needs: whether it is an
 * AveoOps ground task, its row from the live turnaround view, and the
 * turnaround's headline figures.
 *
 * @param {string} taskKey The work item the panel is shown on.
 */
export async function getTaskContext(taskKey) {
  assertIssueKey(taskKey);
  const issue = await readTaskIssue(taskKey);
  const turnaroundKey = issue?.properties?.[PROPERTY_KEYS.task]?.turnaroundKey;
  if (!turnaroundKey) return { isAveoOpsTask: false, taskKey };

  const view = await getTurnaround(turnaroundKey);
  const task = view.tasks.find((row) => row.key === taskKey);
  if (!task) throw new UserFacingError(`${taskKey} is not part of turnaround ${turnaroundKey} any more.`);
  return {
    isAveoOpsTask: true,
    taskKey,
    turnaroundKey,
    task,
    turnaround: {
      key: view.key,
      flightNumber: view.flightNumber,
      registration: view.aircraft?.registration ?? null,
      stand: view.stand,
      scheduledOffBlock: view.scheduledOffBlock,
      forecast: view.forecast,
      state: view.state,
      // Phase 3: is the turnaround escalated (banner in the panel)?
      escalation: view.escalation
        ? { escalated: view.escalation.escalated, status: view.escalation.status, escalationKey: view.escalation.escalationKey }
        : null,
    },
    // Phase 3: "Flagged by AveoOps: not started on time" on this task.
    aveoOpsFlag: view.escalation?.flaggedTasks?.find((flag) => flag.key === taskKey) ?? null,
    observedAt: view.observedAt,
    options: taskActionOptions(),
  };
}
