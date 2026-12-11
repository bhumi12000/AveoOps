/**
 * The real Forge implementations of the ports that src/escalation/evaluate.js
 * and effects.js call (design: docs/PHASE3_ARCHITECTURE.md, sections 5.2 to 5.5).
 *
 * Everything here runs in the background with no user, so every Jira call is
 * made as the app (`asApp`, decision D5). The app user is in the TURN
 * project's `atlassian-addons-project-access` role (checked in M0), which
 * gives it Browse, Create, Edit, Link, Assign, Comment and Transition.
 *
 * This file only translates: one port = one or two REST calls. Every
 * decision (what to write, when, how to recover) lives in the pure modules,
 * which the tests run against a fake Jira.
 */
import { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { Queue } from '@forge/events';
import { checkedRequest } from './productRequest';
import { mapWithConcurrency } from '../turnaround/jiraClient';
import { buildTurnaroundView } from '../turnaround/model';
import { bumpTurnaroundRevision, cacheForecast, readTaskIssues } from '../turnaround/service';
import {
  DUPLICATE_LABEL,
  ESCALATION_KEY_PREFIXES,
  ESCALATION_LABEL,
  ESCALATION_LINK_TYPE,
  ESCALATION_PROPERTY_KEYS,
  ESCALATION_WORK_ITEM_TYPE,
  EVALUATE_QUEUE_KEY,
  FLAGGED_FIELD_NAME,
  FLAGGED_OPTION,
  PROPERTY_KEYS,
  TURN_PROJECT_KEY,
} from '../config';
import { coalescedPush } from '../escalation/trigger';

/** Parallel Jira reads (escalations of one turnaround). */
const READ_CONCURRENCY = 4;

/** Comments read per issue when looking for AveoOps's proof (newest first). */
const COMMENT_PAGE = 100;

/** The site config (field ids, type id, app account) is looked up again after this long. */
const CONFIG_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Queue events are pushed with this delay, so a burst of Jira events becomes one evaluation (5.4). */
export const COALESCE_DELAY_SECONDS = 3;

// --- Requests ---------------------------------------------------------------------------

/** An error carrying the HTTP status and Jira's field errors, as the pure modules expect. */
class JiraCallError extends Error {
  constructor(label, result) {
    const fieldErrors = result.data?.errors && typeof result.data.errors === 'object' ? result.data.errors : {};
    const messages = [...(result.data?.errorMessages ?? []), ...Object.entries(fieldErrors).map(([field, message]) => `${field}: ${message}`)];
    super(`${label} failed: ${messages.join('; ') || (result.status ? `HTTP ${result.status}` : result.excerpt)}`);
    this.name = 'JiraCallError';
    this.status = result.status;
    this.details = { status: result.status, fieldErrors };
  }
}

/**
 * One Jira REST call as the app. Returns the JSON body; throws JiraCallError
 * with `status` (null for network errors and timeouts: outcome unknown).
 */
async function appRequest(label, path, { method = 'GET', body } = {}) {
  const result = await checkedRequest({
    label,
    identity: 'app',
    path,
    options: { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
  });
  if (!result.ok) throw new JiraCallError(label, result);
  return result.data;
}

// --- Site configuration (cached in KVS) ------------------------------------------------------

/**
 * Finds what differs per site, once a day: the Flagged field's id (B3), the
 * Delay Escalation type's id, and the app user's account id (to recognise
 * AveoOps's own comments). `flagWriteMode` records the B8 finding.
 */
async function loadSiteConfig({ refresh = false } = {}) {
  const cached = await kvs.get(ESCALATION_KEY_PREFIXES.config);
  if (!refresh && cached && Date.now() - Date.parse(cached.checkedAt) < CONFIG_MAX_AGE_MS && cached.escalationTypeId && cached.appAccountId) {
    return cached;
  }
  const [fields, project, myself] = await Promise.all([
    appRequest('Read the Jira fields', route`/rest/api/3/field`),
    appRequest(`Read project ${TURN_PROJECT_KEY}`, route`/rest/api/3/project/${TURN_PROJECT_KEY}`),
    appRequest('Read the AveoOps app user', route`/rest/api/3/myself`),
  ]);
  const flagged = (fields ?? []).find((field) => field.name === FLAGGED_FIELD_NAME && field.custom);
  const escalationType = (project?.issueTypes ?? []).find((type) => type.name === ESCALATION_WORK_ITEM_TYPE);
  const config = {
    checkedAt: new Date().toISOString(),
    flaggedFieldId: flagged?.id ?? null,
    escalationTypeId: escalationType?.id ?? null,
    projectId: project?.id ?? null,
    appAccountId: myself?.accountId ?? null,
    // Keep what was learned about edits (B8) across refreshes.
    flagWriteMode: cached?.flagWriteMode ?? 'atomic',
    flagWriteVerified: cached?.flagWriteVerified ?? false,
  };
  await kvs.set(ESCALATION_KEY_PREFIXES.config, config);
  return config;
}

async function saveConfigPatch(patch) {
  const current = (await kvs.get(ESCALATION_KEY_PREFIXES.config)) ?? {};
  await kvs.set(ESCALATION_KEY_PREFIXES.config, { ...current, ...patch });
}

// --- KVS ------------------------------------------------------------------------------------

/** KVS with the small interface the pure modules use. */
export const kvPort = Object.freeze({
  get: (key) => kvs.get(key),
  set: (key, value, options = {}) =>
    kvs.set(key, value, options.ttlSeconds ? { ttl: { value: options.ttlSeconds, unit: 'SECONDS' } } : undefined),
  delete: (key) => kvs.delete(key),
  /**
   * Writes only if the key does not exist (FAIL_IF_EXISTS). The error KVS
   * throws on a conflict is not documented (B4), so any failure is reported
   * as "not created" only after reading the key back.
   */
  create: async (key, value, options = {}) => {
    try {
      await kvs.set(key, value, {
        keyPolicy: 'FAIL_IF_EXISTS',
        ...(options.ttlSeconds ? { ttl: { value: options.ttlSeconds, unit: 'SECONDS' } } : {}),
      });
      return true;
    } catch (error) {
      const existing = await kvs.get(key);
      if (existing !== undefined) return false;
      throw error;
    }
  },
});

// --- Queue ------------------------------------------------------------------------------------

const evaluateQueue = new Queue({ key: EVALUATE_QUEUE_KEY });

/**
 * Asks for an evaluation, coalescing bursts (design 5.4): when one is already
 * queued and has not started (`pending:` younger than 30 s), it will see this
 * change too, so nothing more is pushed.
 *
 * @param {string} turnaroundKey
 * @param {string} source
 * @param {{ delaySeconds?: number, force?: boolean }} [options]
 * @returns {Promise<boolean>} True when an event was pushed.
 */
export function requestEvaluation(turnaroundKey, source, { delaySeconds = COALESCE_DELAY_SECONDS, force = false } = {}) {
  return coalescedPush({
    kv: kvPort,
    turnaroundKey,
    source,
    now: Date.now(),
    force,
    push: () => evaluateQueue.push({ body: { turnaroundKey, source }, ...(delaySeconds > 0 ? { delayInSeconds: delaySeconds } : {}) }),
  });
}

/** Pushes evaluations for many turnarounds (the sweep), at most 50 per push. */
export async function pushEvaluations(keys, source) {
  for (let start = 0; start < keys.length; start += 50) {
    const events = keys.slice(start, start + 50).map((turnaroundKey) => ({ body: { turnaroundKey, source } }));
    if (events.length > 0) await evaluateQueue.push(events);
  }
}

// --- Jira ports ------------------------------------------------------------------------------

/** Flagged field value → set or not. Jira returns a list of options, or null. */
const isFlagged = (fields, flaggedFieldId) => Boolean(flaggedFieldId && Array.isArray(fields?.[flaggedFieldId]) && fields[flaggedFieldId].length > 0);

const flagFieldValue = (flagged) => (flagged ? [{ value: FLAGGED_OPTION }] : null);

/**
 * @param {Awaited<ReturnType<typeof loadSiteConfig>>} config
 */
function createJiraPorts(config) {
  const flagFields = config.flaggedFieldId ? [config.flaggedFieldId] : [];
  const flagProperty = ESCALATION_PROPERTY_KEYS.flag;

  // Named, so methods can call each other without relying on `this`.
  const ports = {
    /** The turnaround view (as the page builds it) plus what the flags need. */
    async readTurnaround(key) {
      const fields = ['summary', 'status', 'reporter', ...flagFields].join(',');
      const properties = [PROPERTY_KEYS.turnaround, flagProperty].join(',');
      const parentIssue = await appRequest(`Read ${key}`, route`/rest/api/3/issue/${key}?fields=${fields}&properties=${properties}`);
      const data = parentIssue?.properties?.[PROPERTY_KEYS.turnaround];
      if (!data) return null;
      const taskIssues = await readTaskIssues(data.tasks ?? [], 'Read the turnaround tasks', {
        identity: 'app',
        extraFields: flagFields,
        extraProperties: [flagProperty],
      });
      const now = Date.now();
      const view = buildTurnaroundView({ key: parentIssue.key, parentIssue, data, taskIssues, now });
      const flags = new Map();
      for (const issue of [parentIssue, ...taskIssues]) {
        flags.set(issue.key, { flagged: isFlagged(issue.fields, config.flaggedFieldId), marker: issue.properties?.[flagProperty] ?? null });
      }
      return { view: { ...view, simulation: null }, flags, reporterAccountId: parentIssue.fields?.reporter?.accountId ?? null };
    },

    /** Delay Escalations linked to the turnaround, each read by key with its proof property. */
    async listEscalations(turnaroundKey) {
      const parent = await appRequest(`Read the links of ${turnaroundKey}`, route`/rest/api/3/issue/${turnaroundKey}?fields=${'issuelinks'}`);
      const keys = new Set();
      for (const link of parent?.fields?.issuelinks ?? []) {
        const other = link.outwardIssue ?? link.inwardIssue;
        if (other?.fields?.issuetype?.name === ESCALATION_WORK_ITEM_TYPE) keys.add(other.key);
      }
      const results = await mapWithConcurrency([...keys], READ_CONCURRENCY, (escalationKey) =>
        appRequest(
          `Read ${escalationKey}`,
          route`/rest/api/3/issue/${escalationKey}?fields=${'status,labels,created'}&properties=${ESCALATION_PROPERTY_KEYS.escalation}`,
        ),
      );
      const escalations = [];
      for (const result of results) {
        if (result.status === 'rejected') {
          // Deleted or hidden since the link was read: it simply is not there.
          if (result.reason?.status === 404) continue;
          throw result.reason;
        }
        const issue = result.value;
        escalations.push({
          id: String(issue.id),
          key: issue.key,
          created: issue.fields?.created ?? null,
          statusCategory: issue.fields?.status?.statusCategory?.key ?? 'new',
          labels: issue.fields?.labels ?? [],
          property: issue.properties?.[ESCALATION_PROPERTY_KEYS.escalation] ?? null,
        });
      }
      return escalations;
    },

    /** Comments written by the AveoOps app user on one issue (newest first). */
    async listAppComments(issueKey) {
      const data = await appRequest(
        `Read the comments on ${issueKey}`,
        route`/rest/api/3/issue/${issueKey}/comment?orderBy=${'-created'}&maxResults=${String(COMMENT_PAGE)}`,
      );
      return (data?.comments ?? [])
        .filter((comment) => comment.author?.accountId === config.appAccountId)
        .map((comment) => ({ id: String(comment.id), created: comment.created }));
    },

    async getEffectProperty(commentId) {
      try {
        const data = await appRequest(
          `Read comment ${commentId}`,
          route`/rest/api/3/comment/${commentId}/properties/${ESCALATION_PROPERTY_KEYS.effect}`,
        );
        return data?.value ?? null;
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },

    /**
     * Creates the Delay Escalation in ONE request (design 5.3): the link to the
     * turnaround and the proof property travel with it.
     *
     * Optional parts Jira refuses (400: the field is not on the create screen,
     * or the reporter cannot be assigned) are dropped and the create is tried
     * again. A 400 means nothing was created, so this cannot duplicate.
     */
    async createEscalation({ turnaroundKey, summary, description, descriptionWithoutAssignee, assigneeAccountId, property }) {
      if (!config.escalationTypeId) {
        throw Object.assign(new Error(`The ${TURN_PROJECT_KEY} project has no "${ESCALATION_WORK_ITEM_TYPE}" work item type.`), { status: 400 });
      }
      const optional = { assignee: Boolean(assigneeAccountId), description: true, labels: true, issuelinks: true };
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const fields = {
          project: { key: TURN_PROJECT_KEY },
          issuetype: { id: config.escalationTypeId },
          summary,
          ...(optional.description ? { description: optional.assignee ? description : descriptionWithoutAssignee } : {}),
          ...(optional.assignee ? { assignee: { accountId: assigneeAccountId } } : {}),
          ...(optional.labels ? { labels: [ESCALATION_LABEL] } : {}),
        };
        const body = {
          fields,
          ...(optional.issuelinks
            ? { update: { issuelinks: [{ add: { type: { name: ESCALATION_LINK_TYPE }, outwardIssue: { key: turnaroundKey } } }] } }
            : {}),
          properties: [{ key: ESCALATION_PROPERTY_KEYS.escalation, value: property }],
        };
        try {
          const created = await appRequest('Create the Delay Escalation', route`/rest/api/3/issue`, { method: 'POST', body });
          if (!optional.issuelinks) {
            // Fallback only: the link could not travel with the create. Link it now.
            await appRequest('Link the Delay Escalation to its turnaround', route`/rest/api/3/issueLink`, {
              method: 'POST',
              body: { type: { name: ESCALATION_LINK_TYPE }, inwardIssue: { key: created.key }, outwardIssue: { key: turnaroundKey } },
            });
          }
          return { id: String(created.id), key: created.key };
        } catch (error) {
          const refused = Object.keys(error.details?.fieldErrors ?? {}).filter((field) => optional[field]);
          if (error.status !== 400 || refused.length === 0) throw error;
          for (const field of refused) optional[field] = false;
          console.warn(`Delay Escalation create: Jira refused ${refused.join(', ')}; retrying without.`);
        }
      }
      throw new Error('Creating the Delay Escalation failed after dropping every optional field.');
    },

    async addComment(issueKey, body, property) {
      const created = await appRequest(`Add a comment to ${issueKey}`, route`/rest/api/3/issue/${issueKey}/comment`, {
        method: 'POST',
        body: { body, properties: [{ key: ESCALATION_PROPERTY_KEYS.effect, value: property }] },
      });
      return { id: String(created.id) };
    },

    async deleteComment(issueKey, commentId) {
      await appRequest(`Delete duplicate comment ${commentId}`, route`/rest/api/3/issue/${issueKey}/comment/${commentId}`, { method: 'DELETE' });
    },

    /** B9 fallback: the property first (so it stops counting as proof), then the text. */
    async markCommentDuplicate(issueKey, commentId, body, property) {
      await appRequest(`Mark comment ${commentId} as a duplicate`, route`/rest/api/3/comment/${commentId}/properties/${ESCALATION_PROPERTY_KEYS.effect}`, {
        method: 'PUT',
        body: property,
      });
      await appRequest(`Edit duplicate comment ${commentId}`, route`/rest/api/3/issue/${issueKey}/comment/${commentId}`, {
        method: 'PUT',
        body: { body },
      });
    },

    /**
     * Closes a duplicate escalation (design 5.2.4): label and comment in one
     * edit (skipped once the label is there), then a transition to Done if it
     * is not done yet. Every step is safe to repeat.
     */
    async markEscalationDuplicate(escalation, survivorKey, commentBody) {
      if (!(escalation.labels ?? []).includes(DUPLICATE_LABEL)) {
        await appRequest(`Label ${escalation.key} as a duplicate`, route`/rest/api/3/issue/${escalation.key}`, {
          method: 'PUT',
          body: { update: { labels: [{ add: DUPLICATE_LABEL }], comment: [{ add: { body: commentBody } }] } },
        });
      }
      if (escalation.statusCategory !== 'done') {
        const data = await appRequest(`Read the transitions of ${escalation.key}`, route`/rest/api/3/issue/${escalation.key}/transitions`);
        const toDone = (data?.transitions ?? []).find((transition) => transition.to?.statusCategory?.key === 'done');
        if (toDone) {
          await appRequest(`Close duplicate ${escalation.key}`, route`/rest/api/3/issue/${escalation.key}/transitions`, {
            method: 'POST',
            body: { transition: { id: toDone.id } },
          });
        } else {
          console.warn(`No transition to Done for duplicate ${escalation.key}; it stays open, labelled ${DUPLICATE_LABEL}.`);
        }
      }
    },

    async readFlag(issueKey) {
      const issue = await appRequest(
        `Read the flag of ${issueKey}`,
        route`/rest/api/3/issue/${issueKey}?fields=${flagFields.join(',') || 'summary'}&properties=${flagProperty}`,
      );
      return { flagged: isFlagged(issue?.fields, config.flaggedFieldId), marker: issue?.properties?.[flagProperty] ?? null };
    },

    /**
     * Field and marker in ONE edit (design 5.2.5). The first time, the result
     * is read back to check Jira applied the property with the field (B8); if
     * not, the marker is written on its own and later runs use the stepwise mode.
     */
    async writeFlag(issueKey, { flagged, marker }) {
      await appRequest(`${flagged ? 'Flag' : 'Unflag'} ${issueKey}`, route`/rest/api/3/issue/${issueKey}`, {
        method: 'PUT',
        body: { fields: { [config.flaggedFieldId]: flagFieldValue(flagged) }, properties: [{ key: flagProperty, value: marker }] },
      });
      if (!config.flagWriteVerified) {
        const after = await ports.readFlag(issueKey);
        const applied = after.marker?.at === marker.at && after.marker?.flagged === marker.flagged;
        if (!applied) {
          console.warn('Jira did not apply the flag marker with the field edit (B8); switching to the stepwise mode.');
          await ports.writeFlagMarker(issueKey, marker);
          config.flagWriteMode = 'stepwise';
        }
        config.flagWriteVerified = true;
        await saveConfigPatch({ flagWriteMode: config.flagWriteMode, flagWriteVerified: true });
      }
    },

    async writeFlagMarker(issueKey, marker) {
      await appRequest(`Save the AveoOps flag marker on ${issueKey}`, route`/rest/api/3/issue/${issueKey}/properties/${flagProperty}`, {
        method: 'PUT',
        body: marker,
      });
    },

    async writeFlagField(issueKey, flagged) {
      await appRequest(`${flagged ? 'Flag' : 'Unflag'} ${issueKey}`, route`/rest/api/3/issue/${issueKey}`, {
        method: 'PUT',
        body: { fields: { [config.flaggedFieldId]: flagFieldValue(flagged) } },
      });
    },
  };
  return ports;
}

/**
 * Every port evaluate.js needs, for one invocation.
 */
export async function createEvaluatePorts() {
  const config = await loadSiteConfig();
  const jira = createJiraPorts(config);
  return {
    kv: kvPort,
    jira,
    flagSupport: async () =>
      config.flaggedFieldId
        ? { flagsEnabled: true, flagWriteMode: config.flagWriteMode ?? 'atomic' }
        : { flagsEnabled: false, flagWriteMode: 'atomic', problem: `Jira has no "${FLAGGED_FIELD_NAME}" field, so AveoOps cannot flag work items. Escalations still work.` },
    cacheForecast: (key, forecast) => cacheForecast(key, forecast),
    bumpRevision: (key) => bumpTurnaroundRevision(key),
    requestEvaluation: (key, reason) => requestEvaluation(key, reason, { force: true }),
    clock: Date.now,
    newId: () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    log: { info: console.log, warn: (message, error) => console.warn(message, error?.message ?? error) },
  };
}

export { loadSiteConfig };
