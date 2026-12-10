/**
 * Consumer for the readiness queue (Forge async events).
 *
 * Forge calls this function in the background for every event pushed onto the
 * queue declared in manifest.yml. There is no user here, so only asApp() calls
 * are possible. That makes it the perfect place to answer an important Phase 0
 * question: can background work (triggers, scheduled jobs) read Assets?
 *
 * With @forge/events v2 and later, a consumer is a plain async function wired up
 * with `consumer.function` in manifest.yml. (The older `consumer.resolver` form
 * with @forge/resolver belongs to @forge/events v1; mixing the two makes the
 * queue reject pushes with "400 Bad Request".)
 *
 * @param {object} event - the pushed event: `event.body` is the object passed to
 *   `queue.push({ body })`, and `event.jobId` identifies the push.
 */
import { runAssetsCheck } from '../checks/assetsCheck';
import { recordMarker } from '../lib/markers';

export async function handler(event) {
  const assetsAsApp = await runAssetsCheck(['app']);

  await recordMarker('queueConsumer', {
    jobId: event?.jobId ?? null,
    requestedAt: event?.body?.requestedAt ?? null,
    assetsAsApp,
  });
}
