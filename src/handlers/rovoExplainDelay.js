/**
 * Rovo action: "Explain delay" (design: docs/PHASE4_ARCHITECTURE.md §2.3).
 *
 * Reuses `escalationCause` from src/escalation/rules.js directly: the exact
 * function the automatic engine uses to name the cause in an escalation.
 * No new heuristic is invented here.
 */
import { resolveTurnaroundOrMessage } from '../rovo/resolveTurnaround';
import { getTurnaround } from '../turnaround/service';
import { escalationCause } from '../escalation/rules.js';
import { flightLabel, formatDelay, describeCause } from '../escalation/text.js';

export async function handler(payload) {
  const query = typeof payload?.query === 'string' ? payload.query.trim() : '';
  if (query === '') return 'Tell me which turnaround: a Jira key (TURN-28), a flight number, or a registration.';

  const resolved = await resolveTurnaroundOrMessage(query);
  if ('message' in resolved) return resolved.message;

  const view = await getTurnaround(resolved.item.key);
  const delayMin = view.forecast?.delayMin;
  const label = `${flightLabel(view)} (${view.key})`;

  if (!Number.isFinite(delayMin) || delayMin < 1) {
    return `${label} is running on time (${formatDelay(delayMin)}). There is no delay to explain.`;
  }

  const cause = escalationCause(view);
  const lines = [`${label} is predicted ${formatDelay(delayMin)}.`, describeCause(cause)];
  if (view.escalation?.escalated) {
    lines.push(`It has an open escalation, ${view.escalation.escalationKey ?? 'key unknown'} (${view.escalation.status}).`);
  } else if (delayMin >= 3) {
    lines.push("It has not reached the 5-minute escalation threshold yet.");
  }
  return lines.join('\n');
}
