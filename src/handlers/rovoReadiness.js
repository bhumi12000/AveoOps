/**
 * Rovo action: "Check AveoOps readiness".
 *
 * The Ramp Controller agent (manifest.yml, rovo:agent) can call this action when
 * a user asks it to. Phase 0 uses it to prove three things:
 *   1. Rovo is enabled on the site and can invoke a Forge action.
 *   2. The action receives its input and the user context.
 *   3. The action can read Forge storage and return text the agent can use.
 *
 * Forge passes the action inputs (declared under `inputs` in the manifest) plus a
 * `context` object as the first argument. Whatever we return is handed back to
 * the agent, which turns it into a chat answer.
 */
import { readAllMarkers, recordMarker } from '../lib/markers';

export async function handler(payload) {
  const question = payload?.question ?? '(no question given)';

  // Leave a marker so the readiness page can show that Rovo really called us.
  await recordMarker('rovoAction', {
    question,
    accountId: payload?.context?.accountId ?? null,
  });

  const markers = await readAllMarkers();
  const lines = Object.entries(markers).map(([name, marker]) =>
    marker ? `- ${name}: last ran at ${marker.at}` : `- ${name}: has not run yet`,
  );

  return [
    'AveoOps readiness action reached successfully.',
    `Question received: ${question}`,
    'Background function status:',
    ...lines,
  ].join('\n');
}
