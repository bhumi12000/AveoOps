/**
 * The 5-minute sweep's choices (design: docs/PHASE3_ARCHITECTURE.md, 5.4).
 *
 * Time alone changes things: a task becomes "not started on time", a running
 * task overruns, a delay grows with no Jira edit. No event announces that, so
 * every five minutes the sweep queues an evaluation for:
 *   - every active turnaround: from 30 min before its scheduled on-block to
 *     3 h after its scheduled off-block, unless it is completed;
 *   - every turnaround whose saved state asks for attention: an intent not
 *     yet written in Jira, or a written effect whose settling window passed
 *     (5.2.4 part 3: settling never depends on another event arriving);
 *   - every turnaround left behind by a crashed run: an expired lease, or a
 *     `dirty:` or `pending:` note older than 30 s.
 *
 * Pure module: no Forge imports.
 */
import { ACTIVE_AFTER_SCHEDULED_OFF_MS, NOTE_TTL_SECONDS } from './evaluate.js';

/** An evaluation is queued this long before the scheduled on-block. */
export const ACTIVE_BEFORE_ON_BLOCK_MS = 30 * 60 * 1000;

/** Events per queue push (Forge's limit). */
export const PUSH_BATCH = 50;

const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;

/** True while a turnaround is worth watching. */
export function isActive({ scheduledOnBlock, scheduledOffBlock, forecast }, now) {
  const onMs = Date.parse(scheduledOnBlock ?? '');
  const offMs = Date.parse(scheduledOffBlock ?? '');
  if (!Number.isFinite(onMs) || !Number.isFinite(offMs)) return false;
  if (forecast?.state === 'completed') return false;
  return now >= onMs - ACTIVE_BEFORE_ON_BLOCK_MS && now <= offMs + ACTIVE_AFTER_SCHEDULED_OFF_MS;
}

/**
 * Picks the turnarounds to evaluate.
 *
 * @param {object} params
 * @param {Array<{ key: string, scheduledOnBlock: string, scheduledOffBlock: string, setupComplete?: boolean, forecast?: object|null }>} params.turnarounds Recent turnarounds.
 * @param {Array<{ key: string, value: object }>} params.states `esc:` records (key without prefix).
 * @param {Array<{ key: string, value: object }>} params.leases `lease:` entries.
 * @param {Array<{ key: string, value: object }>} params.notes `dirty:` and `pending:` entries.
 * @param {number} params.now
 * @returns {{ keys: string[], reasons: Record<string, string> }}
 */
export function selectForSweep({ turnarounds = [], states = [], leases = [], notes = [], now }) {
  const reasons = {};
  const add = (key, reason) => {
    if (typeof key === 'string' && ISSUE_KEY_PATTERN.test(key) && !reasons[key]) reasons[key] = reason;
  };

  for (const turnaround of turnarounds) {
    if (turnaround.setupComplete !== false && isActive(turnaround, now)) add(turnaround.key, 'active');
  }
  for (const { key, value } of states) {
    const attentionMs = Date.parse(value?.attentionAt ?? '');
    if (Number.isFinite(attentionMs) && attentionMs <= now) add(key, 'attention');
  }
  for (const { key, value } of leases) {
    if (Number(value?.until) < now) add(key, 'expiredLease');
  }
  for (const { key, value } of notes) {
    const atMs = Date.parse(value?.at ?? '');
    if (Number.isFinite(atMs) && now - atMs > NOTE_TTL_SECONDS * 1000) add(key, 'staleNote');
  }
  return { keys: Object.keys(reasons), reasons };
}
