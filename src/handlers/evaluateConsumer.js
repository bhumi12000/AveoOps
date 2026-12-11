/**
 * Consumer of the `aveoops-evaluate` queue: one escalation evaluation per
 * event (design: docs/PHASE3_ARCHITECTURE.md, section 5.5).
 *
 * Events come from three places, all with `{ turnaroundKey, source }`:
 *   - a crew action that changed a task (source 'action'),
 *   - the product trigger, when someone edits a task on the board ('trigger'),
 *   - the 5-minute sweep ('sweep').
 *
 * All the work is in src/escalation/evaluate.js (pure, unit tested). This
 * handler adds Forge's retry contract: returning an InvocationError asks
 * Forge to deliver the event again after `retryAfter` seconds. Forge allows
 * a few retries; after that, the sweep picks the turnaround up again within
 * five minutes, because its saved state still asks for attention.
 */
import { InvocationError, InvocationErrorCode } from '@forge/events';
import { createEvaluatePorts } from '../lib/escalationPorts';
import { evaluateTurnaround } from '../escalation/evaluate';

/** Seconds before each retry: Jira was busy, rate limited, or a request timed out. */
const RETRY_AFTER_SECONDS = [30, 60, 120, 300];

/** Retries asked for before leaving the rest to the sweep. */
const MAX_RETRIES = 3;

/** An InvocationError for the next retry, or undefined when retries are used up. */
function retryLater(event, reason) {
  const retryCount = event?.retryContext?.retryCount ?? 0;
  if (retryCount >= MAX_RETRIES) {
    console.warn(`Evaluation of ${event?.body?.turnaroundKey}: giving up after ${retryCount} retries (${reason}); the sweep will try again.`);
    return undefined;
  }
  return new InvocationError({
    retryAfter: RETRY_AFTER_SECONDS[Math.min(retryCount, RETRY_AFTER_SECONDS.length - 1)],
    retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
    retryData: { reason },
  });
}

export async function handler(event) {
  const turnaroundKey = event?.body?.turnaroundKey;
  const source = typeof event?.body?.source === 'string' ? event.body.source : 'unknown';
  try {
    const ports = await createEvaluatePorts();
    const result = await evaluateTurnaround({ turnaroundKey, source, ports });
    const last = result.results[result.results.length - 1] ?? {};
    console.log(
      `Evaluated ${turnaroundKey} (${source}): ${result.outcome}, rounds ${result.rounds}, writes ${result.writes}` +
        `${last.stale ? ', stale' : ''}${last.rebuilt ? ', state rebuilt' : ''}` +
        `${last.state ? `, escalation ${last.state.status}${last.state.escalationKey ? ` ${last.state.escalationKey}` : ''}` : ''}`,
    );
    for (const problem of last.problems ?? []) {
      console.warn(`Evaluation of ${turnaroundKey}: ${problem.scope}: ${problem.message}`);
    }
    if (result.retryable) return retryLater(event, 'transient Jira failure');
    return undefined;
  } catch (error) {
    // Unexpected (a bug, or Jira failing before anything could be decided).
    // Nothing is half-done in a way that matters: every effect re-checks Jira first.
    console.error(`Evaluation of ${turnaroundKey} failed`, error);
    return retryLater(event, error?.message ?? 'error');
  }
}
