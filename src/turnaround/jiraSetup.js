/**
 * Works out how this Jira site is set up for turnarounds, before anything is created.
 *
 * Jira projects differ: work item types can sit at different hierarchy levels,
 * create screens can require extra fields, and link types can be renamed. Rather
 * than assume, AveoOps reads the TURN project's configuration (as the current
 * user) and decides:
 *
 *   - which work item type ids to use for "Turnaround" and "Turnaround Task";
 *   - how a task is attached to its turnaround (`taskLinkMode`):
 *       'parent'   - Jira's parent field, when "Turnaround Task" sits one level
 *                    below "Turnaround" (or is a subtask type);
 *       'link'     - a "Relates" issue link, when both are on the same level;
 *       'property' - only the AveoOps issue properties, if "Relates" is missing;
 *   - whether the description field is on each create screen;
 *   - the exact name of the dependency link type ("Blocks").
 *
 * Any blocker is returned as a plain-language problem for the UI to show.
 */
import { route } from '@forge/api';
import { checkedRequest } from '../lib/productRequest';
import { normalise } from '../lib/assetsSchema';
import {
  TURN_PROJECT_KEY,
  TURNAROUND_WORK_ITEM_TYPE,
  TASK_WORK_ITEM_TYPE,
  DEPENDENCY_LINK_TYPE,
  MEMBERSHIP_LINK_TYPE,
} from '../config';

/** Fields AveoOps fills (or Jira fills by itself) when it creates work items. */
const FIELDS_WE_SET = new Set(['project', 'issuetype', 'summary', 'description', 'parent', 'reporter']);

/**
 * Reads the create-screen fields of one work item type in TURN.
 * @param {string} issueTypeId
 */
async function readCreateFields(issueTypeId) {
  const result = await checkedRequest({
    label: 'Read create screen',
    identity: 'user',
    path: route`/rest/api/3/issue/createmeta/${TURN_PROJECT_KEY}/issuetypes/${issueTypeId}?maxResults=${'200'}`,
  });
  return { ok: result.ok, status: result.status, fields: result.data?.fields ?? result.data?.results ?? [] };
}

/**
 * @returns {Promise<{
 *   ok: boolean, problems: string[], warnings: string[],
 *   project?: {id: string, key: string, name: string, style: string|null},
 *   turnaroundType?: {id: string, name: string, hierarchyLevel: number, subtask: boolean},
 *   taskType?: {id: string, name: string, hierarchyLevel: number, subtask: boolean},
 *   blocksLinkType?: {name: string, inward: string, outward: string},
 *   membershipLinkType?: string|null,
 *   taskLinkMode?: 'parent'|'link'|'property',
 *   descriptionOnCreate?: {turnaround: boolean, task: boolean},
 * }>}
 */
export async function detectJiraSetup() {
  const problems = [];
  const warnings = [];

  const [project, linkTypes] = await Promise.all([
    checkedRequest({ label: 'Read project', identity: 'user', path: route`/rest/api/3/project/${TURN_PROJECT_KEY}` }),
    checkedRequest({ label: 'Read link types', identity: 'user', path: route`/rest/api/3/issueLinkType` }),
  ]);

  if (!project.ok) {
    problems.push(
      project.status === 404
        ? `Project ${TURN_PROJECT_KEY} was not found, or you do not have permission to browse it.`
        : `Could not read project ${TURN_PROJECT_KEY} (HTTP ${project.status ?? 'error'}).`,
    );
    return { ok: false, problems, warnings };
  }

  // --- Work item types --------------------------------------------------------
  const types = project.data.issueTypes ?? [];
  const findType = (name) => types.find((type) => normalise(type.name) === normalise(name));
  const describeType = (type) =>
    type && { id: type.id, name: type.name, hierarchyLevel: type.hierarchyLevel ?? 0, subtask: Boolean(type.subtask) };
  const turnaroundType = describeType(findType(TURNAROUND_WORK_ITEM_TYPE));
  const taskType = describeType(findType(TASK_WORK_ITEM_TYPE));
  if (!turnaroundType) problems.push(`Add the work item type "${TURNAROUND_WORK_ITEM_TYPE}" to project ${TURN_PROJECT_KEY}.`);
  if (!taskType) problems.push(`Add the work item type "${TASK_WORK_ITEM_TYPE}" to project ${TURN_PROJECT_KEY}.`);
  if (turnaroundType?.subtask) problems.push(`"${TURNAROUND_WORK_ITEM_TYPE}" is a subtask type; it must be a standard (or higher) work item type.`);

  // --- Link types ---------------------------------------------------------------
  const allLinkTypes = linkTypes.data?.issueLinkTypes ?? [];
  const findLinkType = (name) => allLinkTypes.find((type) => normalise(type.name) === normalise(name));
  const blocks = findLinkType(DEPENDENCY_LINK_TYPE);
  const relates = findLinkType(MEMBERSHIP_LINK_TYPE);
  if (!linkTypes.ok) problems.push('Could not read the issue link types. Is issue linking enabled on this site?');
  else if (!blocks) problems.push(`The "${DEPENDENCY_LINK_TYPE}" issue link type is missing (Jira settings → Work items → Issue linking).`);

  if (!turnaroundType || !taskType) return { ok: false, problems, warnings };

  // --- Create screens -------------------------------------------------------------
  const [turnaroundFields, taskFields] = await Promise.all([readCreateFields(turnaroundType.id), readCreateFields(taskType.id)]);
  if (!turnaroundFields.ok || !taskFields.ok) {
    problems.push(`You need the "Create work items" permission in ${TURN_PROJECT_KEY} to create turnarounds.`);
  }
  // A required field that AveoOps does not fill (and that has no default) would make every create fail.
  for (const [typeName, meta] of [[turnaroundType.name, turnaroundFields], [taskType.name, taskFields]]) {
    const blocking = meta.fields.filter((field) => field.required && !field.hasDefaultValue && !FIELDS_WE_SET.has(field.fieldId ?? field.key));
    if (blocking.length > 0) {
      problems.push(`"${typeName}" requires fields AveoOps does not fill: ${blocking.map((field) => field.name).join(', ')}. Make them optional or give them a default.`);
    }
  }
  const hasField = (meta, id) => meta.fields.some((field) => (field.fieldId ?? field.key) === id);

  // --- How tasks attach to their turnaround ---------------------------------------
  // The parent field only works when the task type sits below the turnaround type.
  const parentAllowed =
    hasField(taskFields, 'parent') && (taskType.subtask || taskType.hierarchyLevel < turnaroundType.hierarchyLevel);
  let taskLinkMode = 'property';
  if (parentAllowed) taskLinkMode = 'parent';
  else if (relates) taskLinkMode = 'link';
  if (taskLinkMode !== 'parent') {
    warnings.push(
      `"${taskType.name}" is not one level below "${turnaroundType.name}" in this project, so tasks are attached with ` +
        (taskLinkMode === 'link' ? `a "${relates.name}" link instead of the parent field.` : 'AveoOps data only (no "Relates" link type found).'),
    );
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings,
    project: { id: project.data.id, key: project.data.key, name: project.data.name, style: project.data.style ?? null },
    turnaroundType,
    taskType,
    blocksLinkType: blocks ? { name: blocks.name, inward: blocks.inward, outward: blocks.outward } : null,
    membershipLinkType: relates?.name ?? null,
    taskLinkMode,
    descriptionOnCreate: { turnaround: hasField(turnaroundFields, 'description'), task: hasField(taskFields, 'description') },
  };
}
