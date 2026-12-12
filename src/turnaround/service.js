/**
 * Turnaround operations: create, list and read turnarounds in Jira.
 *
 * Every Jira and Assets call runs as the current user (asUser), so Jira's own
 * permissions decide what each person may see and create, and work items show
 * the real person as their reporter. Forge storage (KVS) is only used as a
 * cache of the latest forecast for each turnaround, for fast lists now and
 * for background functions and Rovo actions in later phases.
 */
import { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { computeSchedule } from '../engine/schedule';
import { selectTemplate } from './template';
import {
  UserFacingError,
  validateCreateInput,
  turnaroundSummary,
  turnaroundDescription,
  turnaroundProperty,
  taskSummary,
  taskDescription,
  taskProperty,
  blocksLinkRequest,
  blockingKeys,
  compareDependencies,
  buildTurnaroundView,
} from './model';
import { detectJiraSetup } from './jiraSetup';
import { getAircraft } from './assetsAircraft';
import { jiraRequest, mapWithConcurrency } from './jiraClient';
import { refreshTurnaround, simulateTurnaround } from './turnaroundReader';
import { summarizeEscalationState } from '../escalation/summary';
import { overviewGroup, summarizeOverview } from './overview';
import {
  PROPERTY_KEYS,
  FORECAST_KEY_PREFIX,
  REVISION_KEY_PREFIX,
  TURN_PROJECT_KEY,
  TURNAROUND_WORK_ITEM_TYPE,
  ESCALATION_KEY_PREFIXES,
} from '../config';

/** Issue-link calls in flight at once while creating a turnaround. */
const LINK_CONCURRENCY = 4;

/** Keys per KVS batch read of escalation states. */
const KVS_BATCH_SIZE = 20;

/** Most turnarounds shown in the list. */
const LIST_LIMIT = 50;

/** Jira work item keys look like TURN-12. Checked before a key is put into JQL or a URL. */
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;

/** Rejects anything that is not a Jira work item key before it reaches JQL or a URL. */
export function assertIssueKey(key) {
  if (typeof key !== 'string' || !ISSUE_KEY_PATTERN.test(key)) throw new UserFacingError(`"${key}" is not a valid work item key.`);
}

/** Fields every task read asks for. statuscategorychangedate approximates actual times (model.js). */
const TASK_FIELDS = ['summary', 'status', 'issuelinks', 'statuscategorychangedate'];

/** Both task properties: the baseline plan and (Phase 2) the crew's record. */
const TASK_PROPERTIES = [PROPERTY_KEYS.task, PROPERTY_KEYS.taskOps];

/** Parallel single-item reads in the deleted-task fallback. */
const FALLBACK_READ_CONCURRENCY = 4;

/**
 * Options shared by the task readers. Phase 1 and 2 use the defaults (as the
 * signed-in user, the standard fields). Phase 3's background evaluation reads
 * as the app (there is no user) and also asks for the Flagged field and the
 * `aveoops-flag` marker.
 *
 * @typedef {object} ReadOptions
 * @property {'user'|'app'} [identity]
 * @property {string[]} [extraFields]
 * @property {string[]} [extraProperties]
 */

/** The fields and properties a task read asks for, with any extras. */
const taskReadShape = ({ extraFields = [], extraProperties = [] } = {}) => ({
  fields: [...TASK_FIELDS, ...extraFields],
  properties: [...TASK_PROPERTIES, ...extraProperties],
});

/**
 * Reads one task work item directly (strongly consistent, unlike search).
 * @param {string} key
 * @param {ReadOptions} [options]
 */
export async function readTaskIssue(key, options = {}) {
  assertIssueKey(key);
  const { fields, properties } = taskReadShape(options);
  return jiraRequest({
    label: `Read ${key}`,
    identity: options.identity ?? 'user',
    path: route`/rest/api/3/issue/${key}?fields=${fields.join(',')}&properties=${properties.join(',')}`,
  });
}

/**
 * Reads work items by key with JQL. `reconcileIssues` asks Jira for
 * read-after-write consistency, so items created moments ago are included.
 *
 * Jira rejects the whole `key in (...)` query (HTTP 400) when one of the keys
 * no longer exists, for example a task deleted by hand. In that case each task
 * is read on its own and the missing ones are left out, so the turnaround
 * still loads and the view warns "Tasks no longer in Jira" (Phase 1 open risk,
 * fixed in Phase 2).
 *
 * @param {Array<{key: string, id: string}>} refs
 * @param {string} label
 * @param {ReadOptions} [options]
 */
export async function readTaskIssues(refs, label, options = {}) {
  if (refs.length === 0) return [];
  refs.forEach((ref) => assertIssueKey(ref.key));
  const { fields, properties } = taskReadShape(options);
  try {
    const data = await jiraRequest({
      label,
      method: 'POST',
      identity: options.identity ?? 'user',
      path: route`/rest/api/3/search/jql`,
      body: {
        jql: `key in (${refs.map((ref) => ref.key).join(', ')})`,
        fields,
        properties,
        maxResults: 100,
        reconcileIssues: refs.map((ref) => Number(ref.id)).filter(Number.isFinite),
      },
    });
    return data?.issues ?? [];
  } catch (error) {
    if (error.details?.status !== 400) throw error;
    // One of the keys is gone (or hidden from this user): read them one by one.
    const results = await mapWithConcurrency(refs, FALLBACK_READ_CONCURRENCY, (ref) => readTaskIssue(ref.key, options));
    const failure = results.find((result) => result.status === 'rejected' && result.reason?.details?.status !== 404);
    if (failure) throw failure.reason;
    return results.filter((result) => result.status === 'fulfilled').map((result) => result.value);
  }
}

/** The parts of a forecast that matter to the list and to Rovo (not when it was computed). */
const forecastSignature = (forecast) =>
  JSON.stringify([forecast?.predictedOffBlock, forecast?.delayMin, forecast?.criticalPath, forecast?.state]);

/**
 * Saves the latest forecast so lists (and later, Rovo) need not recompute it.
 * With the page polling, most refreshes produce the same forecast, so it is
 * only written when it actually changed.
 *
 * @returns {Promise<boolean>} True when the cached forecast changed.
 */
export async function cacheForecast(key, forecast) {
  if (!forecast) return false;
  const storageKey = `${FORECAST_KEY_PREFIX}${key}`;
  const previous = await kvs.get(storageKey);
  if (previous && forecastSignature(previous) === forecastSignature(forecast)) return false;
  await kvs.set(storageKey, forecast);
  return true;
}

/**
 * The turnaround's change token: a new value is written whenever a task
 * action changes it. Open pages poll this (a KVS read, no Jira call) and only
 * reload the turnaround from Jira when it changes.
 *
 * @param {string} key Turnaround key.
 * @returns {Promise<string|null>}
 */
export async function getTurnaroundRevision(key) {
  assertIssueKey(key);
  const stored = await kvs.get(`${REVISION_KEY_PREFIX}${key}`);
  return stored?.rev ?? null;
}

/**
 * Writes a new change token for a turnaround. A random part keeps two changes
 * in the same millisecond distinct, so no read-modify-write is needed.
 *
 * @param {string} key Turnaround key.
 */
export async function bumpTurnaroundRevision(key) {
  assertIssueKey(key);
  const now = Date.now();
  const rev = `${now}-${Math.random().toString(36).slice(2, 10)}`;
  await kvs.set(`${REVISION_KEY_PREFIX}${key}`, { rev, at: new Date(now).toISOString() });
  return rev;
}

/** Checks the TURN project and explains anything that would make creation fail. */
export async function getSetup() {
  return detectJiraSetup();
}

/**
 * Removes the work items created so far when a create fails part-way, so a
 * failed attempt never leaves half a turnaround behind. Needs the "Delete work
 * items" permission; anything that cannot be removed is reported.
 *
 * @param {{turnaround: {key: string}|null, tasks: Array<{key: string}>}} created
 */
async function rollBack(created) {
  const keys = [...created.tasks.map((task) => task.key), ...(created.turnaround ? [created.turnaround.key] : [])];
  if (keys.length === 0) return { deleted: [], failed: [], summary: '' };

  // Tasks first, then the parent (a parent with children cannot always be deleted).
  const taskResults = await mapWithConcurrency(created.tasks, LINK_CONCURRENCY, (task) =>
    jiraRequest({ label: `Delete ${task.key}`, method: 'DELETE', path: route`/rest/api/3/issue/${task.key}` }),
  );
  const parentResult = created.turnaround
    ? (await mapWithConcurrency([created.turnaround], 1, (parent) =>
        jiraRequest({ label: `Delete ${parent.key}`, method: 'DELETE', path: route`/rest/api/3/issue/${parent.key}?deleteSubtasks=${'true'}` }),
      ))[0]
    : null;

  const results = [...taskResults, ...(parentResult ? [parentResult] : [])];
  const deleted = keys.filter((_, index) => results[index].status === 'fulfilled');
  const failed = keys.filter((_, index) => results[index].status === 'rejected');
  const summary =
    failed.length === 0
      ? `Rolled back: the ${deleted.length} work items created by this attempt were removed.`
      : `Could not remove ${failed.join(', ')}; please delete them in Jira.`;
  return { deleted, failed, summary };
}

/**
 * Creates a turnaround: the parent work item, one task work item per template
 * task, the Blocks links between tasks, and the forecast.
 *
 * Steps (all as the current user):
 *   1. validate the form, check the TURN setup and load the aircraft from Assets;
 *   2. compute the baseline plan with the schedule engine;
 *   3. create the Turnaround work item (with its aveoops-turnaround property);
 *   4. create all tasks in one bulk call (each with its aveoops-task property);
 *   5. read the tasks back and match them to template codes via their properties;
 *   6. create the Blocks links (and Relates links if the hierarchy needs them);
 *   7. read the links back and check every dependency points the right way;
 *   8. save the task list on the turnaround and cache the forecast.
 * If any step after 3 fails, everything created so far is deleted again.
 *
 * @param {object} rawInput Form values from the browser.
 * @param {{accountId?: string}} context Forge resolver context.
 */
export async function createTurnaround(rawInput, context) {
  const { errors, value: input } = validateCreateInput(rawInput);
  if (Object.keys(errors).length > 0) throw new UserFacingError('Please correct the highlighted fields.', { fieldErrors: errors });

  const [setup, aircraft] = await Promise.all([detectJiraSetup(), getAircraft(input.aircraftObjectId)]);
  if (!setup.ok) throw new UserFacingError(`Jira is not ready for turnarounds. ${setup.problems.join(' ')}`, { problems: setup.problems });

  const { template, matched } = selectTemplate(aircraft.aircraftType);
  const plan = computeSchedule({
    startAt: input.scheduledOnBlock,
    deadline: input.scheduledOffBlock,
    tasks: template.tasks.map((task) => ({ id: task.code, durationMin: task.durationMin, predecessors: task.predecessors })),
  });

  const created = { turnaround: null, tasks: [] };
  try {
    // --- 3. The Turnaround work item ------------------------------------------
    const parentFields = {
      project: { id: setup.project.id },
      issuetype: { id: setup.turnaroundType.id },
      summary: turnaroundSummary({ ...input, aircraft }),
    };
    if (setup.descriptionOnCreate.turnaround) parentFields.description = turnaroundDescription({ input, aircraft, template, plan });
    const parentData = turnaroundProperty({ input, aircraft, template, plan, setup, accountId: context?.accountId });

    const parent = await jiraRequest({
      label: 'Create the Turnaround work item',
      method: 'POST',
      path: route`/rest/api/3/issue`,
      body: { fields: parentFields, properties: [{ key: PROPERTY_KEYS.turnaround, value: parentData }] },
    });
    created.turnaround = { id: parent.id, key: parent.key };

    // --- 4. All task work items in one bulk call ---------------------------------
    const issueUpdates = template.tasks.map((task) => {
      const fields = {
        project: { id: setup.project.id },
        issuetype: { id: setup.taskType.id },
        summary: taskSummary(task, { ...input, aircraft }),
      };
      if (setup.descriptionOnCreate.task) fields.description = taskDescription({ task, plan, template });
      if (setup.taskLinkMode === 'parent') fields.parent = { key: parent.key };
      return { fields, properties: [{ key: PROPERTY_KEYS.task, value: taskProperty({ task, plan, turnaroundKey: parent.key }) }] };
    });
    const bulk = await jiraRequest({
      label: 'Create the Turnaround Task work items',
      method: 'POST',
      path: route`/rest/api/3/issue/bulk`,
      body: { issueUpdates },
    });
    const createdIssues = bulk?.issues ?? [];
    created.tasks = createdIssues.map((issue) => ({ id: issue.id, key: issue.key }));
    if ((bulk?.errors ?? []).length > 0 || createdIssues.length !== template.tasks.length) {
      const firstError = bulk?.errors?.[0]?.elementErrors;
      const reason = firstError ? [...(firstError.errorMessages ?? []), ...Object.values(firstError.errors ?? {})].join('; ') : 'unknown reason';
      throw new UserFacingError(`Jira created ${createdIssues.length} of ${template.tasks.length} tasks (${reason}).`);
    }

    // --- 5. Match work items to template codes using their saved properties ------
    const readBack = await readTaskIssues(created.tasks, 'Read the new tasks');
    const keyByCode = new Map(readBack.map((issue) => [issue.properties?.[PROPERTY_KEYS.task]?.code, issue.key]));
    created.tasks = template.tasks.map((task) => {
      const key = keyByCode.get(task.code);
      if (!key) throw new UserFacingError(`Task ${task.code} was created but could not be read back from Jira.`);
      return { code: task.code, key, id: created.tasks.find((ref) => ref.key === key).id };
    });

    // --- 6. Dependency (and membership) links ---------------------------------------
    // Jira's create endpoint is easy to get backwards, so the request body comes
    // from `blocksLinkRequest` (unit tested): it records "predecessor blocks task".
    const links = [];
    for (const task of template.tasks) {
      for (const predecessor of task.predecessors) {
        links.push({
          label: `${predecessor} blocks ${task.code}`,
          body: blocksLinkRequest(setup.blocksLinkType.name, keyByCode.get(predecessor), keyByCode.get(task.code)),
        });
      }
    }
    if (setup.taskLinkMode === 'link') {
      // "Relates" is symmetric, so its direction does not matter; the same
      // builder is reused only for a consistent body shape.
      for (const task of created.tasks) {
        links.push({ label: `${parent.key} relates to ${task.key}`, body: blocksLinkRequest(setup.membershipLinkType, parent.key, task.key) });
      }
    }
    const linkResults = await mapWithConcurrency(links, LINK_CONCURRENCY, (link) =>
      jiraRequest({
        label: `Link ${link.label}`,
        method: 'POST',
        path: route`/rest/api/3/issueLink`,
        body: link.body,
      }),
    );
    const failedLinks = linkResults.filter((result) => result.status === 'rejected');
    if (failedLinks.length > 0) {
      throw new UserFacingError(`${failedLinks.length} of ${links.length} links could not be created: ${failedLinks[0].reason.message}`);
    }

    // --- 7. Prove the dependencies point the right way --------------------------------
    const verified = await readTaskIssues(created.tasks, 'Check the dependency links');
    const memberKeys = new Set(created.tasks.map((task) => task.key));
    const predecessorKeysByKey = new Map(verified.map((issue) => [issue.key, blockingKeys(issue, setup.blocksLinkType.name, memberKeys)]));
    const dependencyCheck = compareDependencies(created.tasks, predecessorKeysByKey, template);
    if (!dependencyCheck.ok) {
      throw new UserFacingError(`Jira did not record the dependencies as expected. ${dependencyCheck.mismatches.slice(0, 3).join(' ')}`, { dependencyCheck });
    }

    // --- 8. Save the task list on the turnaround and cache the forecast -----------------
    const completeData = { ...parentData, tasks: created.tasks, setupComplete: true };
    await jiraRequest({
      label: 'Save the task list on the turnaround',
      method: 'PUT',
      path: route`/rest/api/3/issue/${parent.key}/properties/${PROPERTY_KEYS.turnaround}`,
      body: completeData,
    });

    const view = buildTurnaroundView({
      key: parent.key,
      parentIssue: { fields: { summary: parentFields.summary, status: null } },
      data: completeData,
      taskIssues: verified,
      now: Date.now(),
    });
    await cacheForecast(parent.key, view.forecast);

    return {
      key: parent.key,
      templateName: template.name,
      templateMatched: matched,
      taskCount: created.tasks.length,
      linkCount: links.length,
      dependencyCheck,
      taskLinkMode: setup.taskLinkMode,
    };
  } catch (error) {
    const rollback = await rollBack(created);
    if (error.userFacing) {
      throw new UserFacingError(`${error.message} ${rollback.summary}`.trim(), { ...error.details, rollback });
    }
    throw new UserFacingError(`Creating the turnaround failed: ${error.message}. ${rollback.summary}`.trim(), { rollback });
  }
}

/**
 * Lists the most recent turnarounds in TURN with their cached forecasts.
 */
export async function listTurnarounds() {
  const data = await jiraRequest({
    label: 'List turnarounds',
    method: 'POST',
    path: route`/rest/api/3/search/jql`,
    body: {
      jql: `project = "${TURN_PROJECT_KEY}" AND issuetype = "${TURNAROUND_WORK_ITEM_TYPE}" ORDER BY created DESC`,
      fields: ['summary', 'status', 'created'],
      properties: [PROPERTY_KEYS.turnaround],
      maxResults: LIST_LIMIT,
    },
  });

  // Only work items AveoOps created carry the property; others are skipped.
  const items = (data?.issues ?? [])
    .filter((issue) => issue.properties?.[PROPERTY_KEYS.turnaround])
    .map((issue) => {
      const turnaround = issue.properties[PROPERTY_KEYS.turnaround];
      return {
        key: issue.key,
        summary: issue.fields?.summary ?? '',
        jiraStatus: { name: issue.fields?.status?.name ?? 'Unknown', category: issue.fields?.status?.statusCategory?.key ?? 'new' },
        flightNumber: turnaround.flightNumber,
        stand: turnaround.stand,
        registration: turnaround.aircraft?.registration ?? null,
        aircraftType: turnaround.aircraft?.aircraftType ?? null,
        scheduledOnBlock: turnaround.scheduledOnBlock,
        scheduledOffBlock: turnaround.scheduledOffBlock,
        plannedOffBlock: turnaround.plannedOffBlock,
        taskCount: turnaround.tasks?.length ?? 0,
        setupComplete: Boolean(turnaround.setupComplete),
        forecast: null,
      };
    });

  if (items.length > 0) {
    const { successfulKeys } = await kvs.batchGet(items.map((item) => ({ key: `${FORECAST_KEY_PREFIX}${item.key}` })));
    const forecastByKey = new Map(successfulKeys.map((entry) => [entry.key.slice(FORECAST_KEY_PREFIX.length), entry.value]));
    for (const item of items) item.forecast = forecastByKey.get(item.key) ?? null;

    // Phase 3: the escalation state of each turnaround, for the "Escalated" pill.
    const escalations = await readEscalationSummaries(items.map((item) => item.key));
    for (const item of items) item.escalation = escalations.get(item.key) ?? null;
  }

  // Phase 5: the operations overview (src/turnaround/overview.js), computed
  // here once so the page and the Rovo at-risk action use the same rule.
  const now = Date.now();
  for (const item of items) item.overviewGroup = overviewGroup(item, now);
  return { items, limit: LIST_LIMIT, overview: summarizeOverview(items, now) };
}

/**
 * Reads the Phase 3 escalation state of several turnarounds from KVS and
 * reduces each to what the page shows (src/escalation/summary.js).
 *
 * @param {string[]} keys Turnaround keys.
 * @returns {Promise<Map<string, object>>}
 */
export async function readEscalationSummaries(keys) {
  const result = new Map();
  if (keys.length === 0) return result;
  const prefix = ESCALATION_KEY_PREFIXES.state;
  // KVS batch reads take a limited number of keys per call, so read in chunks.
  for (let start = 0; start < keys.length; start += KVS_BATCH_SIZE) {
    const chunk = keys.slice(start, start + KVS_BATCH_SIZE);
    const { successfulKeys } = await kvs.batchGet(chunk.map((key) => ({ key: `${prefix}${key}` })));
    for (const entry of successfulKeys) {
      const key = entry.key.slice(prefix.length);
      const summary = summarizeEscalationState(entry.value, key);
      if (summary) result.set(key, summary);
    }
  }
  return result;
}

/**
 * Marks the tasks AveoOps flagged in Jira (Phase 3) with the row flag
 * `flaggedByAveoOps`, so the table and the map show them like any other flag.
 */
function withAveoOpsFlags(view, escalation) {
  const flagged = new Set((escalation?.flaggedTasks ?? []).map((flag) => flag.key));
  if (flagged.size === 0) return view;
  return {
    ...view,
    tasks: view.tasks.map((task) => (flagged.has(task.key) ? { ...task, flags: [...task.flags, 'flaggedByAveoOps'] } : task)),
  };
}

/**
 * Read-only access to Jira for the forecast functions in turnaroundReader.js.
 * It only exposes two reads: there is deliberately no way to write through it.
 */
export const jiraReader = Object.freeze({
  readTurnaroundIssue: (key) => {
    assertIssueKey(key);
    return jiraRequest({
      label: `Read ${key}`,
      path: route`/rest/api/3/issue/${key}?fields=${'summary,status'}&properties=${PROPERTY_KEYS.turnaround}`,
    });
  },
  readTaskIssues: (refs) => readTaskIssues(refs, 'Read the turnaround tasks'),
});

/** The forecast cache in Forge KVS, used only by the normal refresh. */
const forecastStore = Object.freeze({ save: cacheForecast });

/**
 * Reads one turnaround and its tasks from Jira, computes the live forecast,
 * and caches it. Dependencies come from the Blocks links in Jira, so a link
 * someone adds or removes by hand is respected.
 *
 * @param {string} key Turnaround work item key, e.g. TURN-12.
 */
export async function getTurnaround(key) {
  assertIssueKey(key);
  // Read the change token BEFORE Jira: if something changes while Jira is
  // being read, the page sees a newer token on its next poll and reloads,
  // rather than missing the change.
  const revision = await getTurnaroundRevision(key);
  const view = await refreshTurnaround({ key, reader: jiraReader, forecastStore, clock: Date.now });
  // Phase 3: the escalation banner and flag markers come from the state the
  // background evaluation saved (a KVS read, no extra Jira call).
  const escalation = (await readEscalationSummaries([key])).get(key) ?? null;
  return { ...withAveoOpsFlags(view, escalation), revision, escalation };
}

/**
 * What-if: the forecast at a later time, assuming nothing changes in Jira
 * until then. Reads Jira only; never writes to Jira, KVS or the forecast cache.
 *
 * @param {string} key Turnaround work item key.
 * @param {string} simulateAt ISO 8601 time to simulate (now to 24 hours ahead).
 */
export async function getTurnaroundWhatIf(key, simulateAt) {
  assertIssueKey(key);
  return simulateTurnaround({ key, reader: jiraReader, clock: Date.now, simulateAt });
}
