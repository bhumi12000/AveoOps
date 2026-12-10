/**
 * Scheduled trigger: Forge runs this every five minutes (the shortest interval
 * the manifest allows: fiveMinute, hour, day or week).
 *
 * In Phase 3 it will flag tasks that have not started on time. In Phase 0 it
 * only records a heartbeat, so we can confirm scheduled triggers fire on the
 * site and see the real gap between runs.
 */
import { kvs } from '@forge/kvs';
import { MARKER_KEYS } from '../config';
import { recordMarker } from '../lib/markers';

export async function handler() {
  // Read the previous heartbeat first so we can report the actual interval.
  const previous = await kvs.get(MARKER_KEYS.scheduledTrigger);
  const previousAt = previous?.at ? Date.parse(previous.at) : null;

  await recordMarker('scheduledTrigger', {
    runCount: (previous?.runCount ?? 0) + 1,
    secondsSincePreviousRun: previousAt ? Math.round((Date.now() - previousAt) / 1000) : null,
  });
}
