/**
 * Rovo action: "Create escalation" (design: docs/PHASE4_ARCHITECTURE.md §2.6,
 * decisions R1 and R3).
 *
 * Resolves the turnaround as the user (R2, like every other action), then
 * runs the UNCHANGED Phase 3 engine (`evaluateTurnaround`) with the app
 * identity it always uses (R3) — the same function the automatic trigger and
 * sweep call, just invoked on demand instead of from the queue, with its own
 * `source` tag so it is distinguishable in the logs. This is deliberate:
 * Phase 3's proof system only recognises "AveoOps's own" comments by the
 * app's account id, so a second writer identity would risk a duplicate on
 * the next automatic run.
 *
 * R1: if the turnaround is not actually over the 5-minute threshold, the
 * engine opens nothing (the same rules the automatic sweep and trigger use),
 * and this action explains why instead.
 *
 * Because the engine writes as the app, Jira would not check the person who
 * asked. So this handler does, before anything is written: they need the same
 * Jira permissions the escalation uses (src/rovo/escalationPermissions.js).
 */
import { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { resolveTurnaroundOrMessage } from '../rovo/resolveTurnaround';
import { escalationCause } from '../escalation/rules.js';
import { evaluateTurnaround, stateKey } from '../escalation/evaluate.js';
import { createEvaluatePorts } from '../lib/escalationPorts';
import { getTurnaround } from '../turnaround/service';
import { jiraRequest } from '../turnaround/jiraClient';
import { ESCALATION_PERMISSION_KEYS, missingEscalationPermissions } from '../rovo/escalationPermissions.js';
import { flightLabel, formatDelay, describeCause } from '../escalation/text.js';

export async function handler(payload) {
  const query = typeof payload?.query === 'string' ? payload.query.trim() : '';
  if (query === '') return 'Tell me which turnaround: a Jira key (TURN-28), a flight number, or a registration.';

  const resolved = await resolveTurnaroundOrMessage(query);
  if ('message' in resolved) return resolved.message;
  const turnaroundKey = resolved.item.key;

  // Runs as the signed-in user. If this request fails it throws, so the action
  // stops here: no answer about permissions means no write.
  const myPermissions = await jiraRequest({
    label: 'Check your Jira permissions',
    path: route`/rest/api/3/mypermissions?issueKey=${turnaroundKey}&permissions=${ESCALATION_PERMISSION_KEYS}`,
  });
  const missing = missingEscalationPermissions(myPermissions);
  if (missing.length > 0) {
    return `You do not have permission to create an escalation on ${turnaroundKey}. Missing in Jira: ${missing.join(', ')}. Nothing was created.`;
  }

  const before = await kvs.get(stateKey(turnaroundKey));
  const result = await evaluateTurnaround({ turnaroundKey, source: 'rovo', ports: await createEvaluatePorts() });
  console.log(`Rovo create-escalation on ${turnaroundKey}: ${result.outcome}, rounds ${result.rounds}, writes ${result.writes}.`);

  if (result.outcome === 'busy') {
    return 'AveoOps is already checking this turnaround right now; ask again in a few seconds.';
  }

  const label = `${flightLabel(resolved.item)} (${turnaroundKey})`;
  const state = result.results[result.results.length - 1]?.state;

  if (state?.status !== 'over' && state?.status !== 'within') {
    // Not over the threshold: explain why, using the same engine inputs
    // (reading the live view again is cheap and gives a real cause to name).
    const view = await getTurnaround(turnaroundKey);
    const delayMin = view.forecast?.delayMin;
    const cause = escalationCause(view);
    return [
      `${label} is predicted ${formatDelay(delayMin)}, under the 5-minute escalation threshold.`,
      'No escalation was created.',
      Number.isFinite(delayMin) && delayMin > 0 ? describeCause(cause) : '',
    ].filter(Boolean).join('\n');
  }

  const wasAlreadyOpen = before?.escalationKey && before.escalationKey === state.escalationKey;
  if (wasAlreadyOpen) {
    return `${label} already has an open escalation, ${state.escalationKey} (${formatDelay(state.delayMin)}). No new one was created.`;
  }
  return `${label} is predicted ${formatDelay(state.delayMin)}. Escalation ${state.escalationKey ?? '(being written)'} created and linked, and a comment was posted on the turnaround.`;
}
