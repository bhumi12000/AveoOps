/**
 * Consumer for the readiness queue (Forge async events).
 *
 * Forge calls this function in the background for every event pushed onto the
 * queue declared in manifest.yml. There is no user here, so only asApp() calls
 * are possible. That makes it the perfect place to answer an important Phase 0
 * question: can background work (triggers, scheduled jobs) read Assets?
 */
import Resolver from '@forge/resolver';
import { runAssetsCheck } from '../checks/assetsCheck';
import { recordMarker } from '../lib/markers';

const resolver = new Resolver();

/**
 * `readiness-event` must match `consumer.resolver.method` in manifest.yml.
 * `payload` is the `body` that was pushed in enqueueReadinessEvent.
 */
resolver.define('readiness-event', async ({ payload, context }) => {
  const assetsAsApp = await runAssetsCheck(['app']);

  await recordMarker('queueConsumer', {
    jobId: context?.jobId ?? null,
    requestedAt: payload?.requestedAt ?? null,
    assetsAsApp,
  });
});

export const handler = resolver.getDefinitions();
