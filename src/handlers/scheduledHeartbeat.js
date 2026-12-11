/**
 * Scheduled trigger: Forge runs this every five minutes (the shortest interval
 * the manifest allows: fiveMinute, hour, day or week).
 *
 * Phase 0 recorded a heartbeat here (the readiness page still shows it).
 * Phase 3 adds the sweep (design: docs/PHASE3_ARCHITECTURE.md, 5.4): time
 * alone changes things (a task not started on time, a task overrunning), so
 * every active turnaround is queued for an evaluation, together with any
 * turnaround a crashed run or an unsettled effect left behind. The choice is
 * made by src/escalation/sweep.js (pure, unit tested).
 *
 * Forge may run a scheduled trigger twice; that is harmless, because an
 * evaluation that finds nothing new writes nothing.
 */
import { route } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { ESCALATION_KEY_PREFIXES, MARKER_KEYS, PROPERTY_KEYS, TURN_PROJECT_KEY, TURNAROUND_WORK_ITEM_TYPE, FORECAST_KEY_PREFIX } from '../config';
import { recordMarker } from '../lib/markers';
import { jiraRequest } from '../turnaround/jiraClient';
import { selectForSweep } from '../escalation/sweep';
import { pushEvaluations } from '../lib/escalationPorts';

/** Turnarounds created this many days back are considered. */
const LOOKBACK_DAYS = 2;

/** Most turnarounds read per sweep. */
const MAX_TURNAROUNDS = 100;

/** Reads every KVS entry whose key starts with `prefix` (key returned without the prefix). */
async function readPrefix(prefix, limit = 200) {
  const entries = [];
  let cursor;
  do {
    let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(50);
    if (cursor) query = query.cursor(cursor);
    const page = await query.getMany();
    for (const item of page.results ?? []) entries.push({ key: item.key.slice(prefix.length), value: item.value });
    cursor = page.nextCursor;
  } while (cursor && entries.length < limit);
  return entries;
}

/** Recent turnarounds with their schedule and cached forecast. */
async function readRecentTurnarounds() {
  const data = await jiraRequest({
    label: 'Sweep: list recent turnarounds',
    identity: 'app',
    method: 'POST',
    path: route`/rest/api/3/search/jql`,
    body: {
      jql: `project = "${TURN_PROJECT_KEY}" AND issuetype = "${TURNAROUND_WORK_ITEM_TYPE}" AND created >= -${LOOKBACK_DAYS}d ORDER BY created DESC`,
      fields: ['summary'],
      properties: [PROPERTY_KEYS.turnaround],
      maxResults: MAX_TURNAROUNDS,
    },
  });
  const turnarounds = (data?.issues ?? [])
    .map((issue) => ({ key: issue.key, data: issue.properties?.[PROPERTY_KEYS.turnaround] }))
    .filter((item) => item.data)
    .map(({ key, data }) => ({
      key,
      scheduledOnBlock: data.scheduledOnBlock,
      scheduledOffBlock: data.scheduledOffBlock,
      setupComplete: Boolean(data.setupComplete),
      forecast: null,
    }));
  for (let start = 0; start < turnarounds.length; start += 20) {
    const chunk = turnarounds.slice(start, start + 20);
    const { successfulKeys } = await kvs.batchGet(chunk.map((item) => ({ key: `${FORECAST_KEY_PREFIX}${item.key}` })));
    const byKey = new Map(successfulKeys.map((entry) => [entry.key.slice(FORECAST_KEY_PREFIX.length), entry.value]));
    for (const item of chunk) item.forecast = byKey.get(item.key) ?? null;
  }
  return turnarounds;
}

export async function handler() {
  // Phase 0: read the previous heartbeat first so we can report the actual interval.
  const previous = await kvs.get(MARKER_KEYS.scheduledTrigger);
  const previousAt = previous?.at ? Date.parse(previous.at) : null;

  let sweep = { queued: 0, error: null };
  try {
    const [turnarounds, states, leases, dirty, pending] = await Promise.all([
      readRecentTurnarounds(),
      readPrefix(ESCALATION_KEY_PREFIXES.state),
      readPrefix(ESCALATION_KEY_PREFIXES.lease),
      readPrefix(ESCALATION_KEY_PREFIXES.dirty),
      readPrefix(ESCALATION_KEY_PREFIXES.pending),
    ]);
    const { keys, reasons } = selectForSweep({ turnarounds, states, leases, notes: [...dirty, ...pending], now: Date.now() });
    await pushEvaluations(keys, 'sweep');
    sweep = { queued: keys.length, error: null };
    if (keys.length > 0) console.log(`Sweep queued ${keys.length}: ${keys.map((key) => `${key} (${reasons[key]})`).join(', ')}`);
  } catch (error) {
    console.error('Sweep failed', error);
    sweep = { queued: 0, error: String(error?.message ?? error).slice(0, 200) };
  }

  await recordMarker('scheduledTrigger', {
    runCount: (previous?.runCount ?? 0) + 1,
    secondsSincePreviousRun: previousAt ? Math.round((Date.now() - previousAt) / 1000) : null,
    sweep,
  });
}
