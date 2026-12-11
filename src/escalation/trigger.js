/**
 * The product trigger's decisions (design: docs/PHASE3_ARCHITECTURE.md, 5.4
 * and 6.3): which Jira edits should lead to an escalation evaluation.
 *
 * Jira sends `avi:jira:updated:issue` for every edit on the site. AveoOps
 * cares about three kinds of work item in TURN:
 *   - a Turnaround Task (a crew or someone on the board moved it),
 *   - a Turnaround,
 *   - a Delay Escalation (a duty manager closed it, so a new episode may start).
 * Everything else is ignored here, in code, as well as by the manifest's
 * filter expression, so a wrong expression (B2) lets events through rather
 * than silently dropping them.
 *
 * Loop guard (6.3): an edit that changed only the Flagged field is AveoOps's
 * own flag (or a person's flag); it never changes the forecast, so it is
 * ignored. Together with coalescing and idempotent evaluations, this means
 * AveoOps's own writes cannot start an endless chain.
 *
 * Pure module: no Forge imports.
 */
import {
  ESCALATION_PROPERTY_KEYS,
  ESCALATION_WORK_ITEM_TYPE,
  FLAGGED_FIELD_NAME,
  PROPERTY_KEYS,
  TASK_WORK_ITEM_TYPE,
  TURN_PROJECT_KEY,
  TURNAROUND_WORK_ITEM_TYPE,
} from '../config.js';
import { NOTE_TTL_SECONDS, pendingKey } from './evaluate.js';

const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;

/** Changelog fields that never affect the forecast or the escalation. */
const IGNORED_FIELDS = new Set([FLAGGED_FIELD_NAME.toLowerCase(), 'rank', 'labels', 'comment']);

/**
 * Decides what to do with one `avi:jira:updated:issue` event.
 *
 * @param {object} event The Forge event payload.
 * @returns {{ action: 'ignore', reason: string } |
 *   { action: 'lookup', issueKey: string, propertyKey: string, kind: 'task'|'turnaround'|'escalation' }}
 *   'lookup': read this property of the work item to find its turnaround.
 */
export function classifyUpdate(event) {
  const issue = event?.issue;
  const key = issue?.key;
  if (typeof key !== 'string' || !ISSUE_KEY_PATTERN.test(key)) return { action: 'ignore', reason: 'no work item key' };
  const projectKey = issue.fields?.project?.key ?? key.split('-')[0];
  if (projectKey !== TURN_PROJECT_KEY) return { action: 'ignore', reason: `project ${projectKey}` };

  const items = event?.changelog?.items;
  if (Array.isArray(items) && items.length > 0) {
    const relevant = items.filter((item) => !IGNORED_FIELDS.has(String(item?.field ?? '').toLowerCase()));
    if (relevant.length === 0) return { action: 'ignore', reason: 'only flag, rank, label or comment changes' };
  }

  const typeName = issue.fields?.issuetype?.name;
  if (typeName === TASK_WORK_ITEM_TYPE) return { action: 'lookup', issueKey: key, propertyKey: PROPERTY_KEYS.task, kind: 'task' };
  if (typeName === TURNAROUND_WORK_ITEM_TYPE) return { action: 'lookup', issueKey: key, propertyKey: PROPERTY_KEYS.turnaround, kind: 'turnaround' };
  if (typeName === ESCALATION_WORK_ITEM_TYPE) {
    return { action: 'lookup', issueKey: key, propertyKey: ESCALATION_PROPERTY_KEYS.escalation, kind: 'escalation' };
  }
  return { action: 'ignore', reason: `type ${typeName ?? 'unknown'}` };
}

/**
 * The turnaround an edited work item belongs to, from its AveoOps property.
 * A turnaround still being created (`setupComplete` false) is ignored: its
 * creation makes about 40 edits, and it is evaluated once it is complete.
 *
 * @param {'task'|'turnaround'|'escalation'} kind
 * @param {string} issueKey
 * @param {object|null} property The property value read from Jira.
 * @returns {string|null}
 */
export function turnaroundKeyFrom(kind, issueKey, property) {
  if (!property || typeof property !== 'object') return null;
  let key = null;
  if (kind === 'turnaround') key = property.setupComplete ? issueKey : null;
  else key = property.turnaroundKey ?? null;
  return typeof key === 'string' && ISSUE_KEY_PATTERN.test(key) ? key : null;
}

/**
 * Queues an evaluation unless one is already queued and not yet started
 * (design 5.4, coalescing). The consumer deletes `pending:` when it starts,
 * before it reads Jira, so a change made after that always queues another.
 *
 * A `pending:` note is never proof that work is queued: if the push fails
 * after the note is written, the note goes stale after 30 s and the next
 * event pushes anyway (the sweep also queues every turnaround with a stale note).
 *
 * @param {object} params
 * @param {{ get: Function, set: Function }} params.kv
 * @param {string} params.turnaroundKey
 * @param {string} params.source
 * @param {number} params.now
 * @param {() => Promise<void>} params.push Pushes the queue event.
 * @param {boolean} [params.force] Push even if one is queued (the consumer's own follow-up).
 * @returns {Promise<boolean>} True when an event was pushed.
 */
export async function coalescedPush({ kv, turnaroundKey, source, now, push, force = false }) {
  const key = pendingKey(turnaroundKey);
  if (!force) {
    const pending = await kv.get(key);
    // TTL removes old notes, but expiry is not instant: check the age too.
    const atMs = Date.parse(pending?.at ?? '');
    if (Number.isFinite(atMs) && now - atMs < NOTE_TTL_SECONDS * 1000) return false;
  }
  await kv.set(key, { at: new Date(now).toISOString(), source }, { ttlSeconds: NOTE_TTL_SECONDS });
  await push();
  return true;
}
