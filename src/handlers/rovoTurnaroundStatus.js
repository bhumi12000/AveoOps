/**
 * Rovo action: "Check turnaround status" (design: docs/PHASE4_ARCHITECTURE.md §2.2).
 *
 * Resolves the user's query to one turnaround (as them, R2), then reads its
 * LIVE view (not the cached list forecast, which can be a few minutes old)
 * for an accurate answer.
 */
import { resolveTurnaroundOrMessage } from '../rovo/resolveTurnaround';
import { getTurnaround } from '../turnaround/service';
import { flightLabel, formatUtc, formatDelay, criticalPathText } from '../escalation/text.js';

/** How many tasks are in each state, and which ones need attention. */
function taskSummary(tasks) {
  const counts = { done: 0, inProgress: 0, notStarted: 0 };
  const flagged = [];
  for (const task of tasks) {
    counts[task.state] = (counts[task.state] ?? 0) + 1;
    if (task.flags?.includes('lateStart') || task.flags?.includes('overrunning') || task.flags?.includes('outOfSequence')) {
      flagged.push(`${task.code} (${task.flags.join(', ')})`);
    }
  }
  const lines = [`${counts.done ?? 0} done, ${counts.inProgress ?? 0} in progress, ${counts.notStarted ?? 0} not started`];
  if (flagged.length > 0) lines.push(`Needs attention: ${flagged.join('; ')}.`);
  return lines.join(' ');
}

export async function handler(payload) {
  const query = typeof payload?.query === 'string' ? payload.query.trim() : '';
  if (query === '') return 'Tell me the turnaround to check: a Jira key (TURN-28), a flight number, or a registration.';

  const resolved = await resolveTurnaroundOrMessage(query);
  if ('message' in resolved) return resolved.message;

  const view = await getTurnaround(resolved.item.key);
  const lines = [
    `${flightLabel(view)} (${view.key}), stand ${view.stand ?? 'unknown'}:`,
    `Scheduled off-block ${formatUtc(view.scheduledOffBlock)}; predicted ${formatUtc(view.forecast?.predictedOffBlock)} (${formatDelay(view.forecast?.delayMin)}).`,
    `Critical path: ${criticalPathText(view)}.`,
    taskSummary(view.tasks),
  ];
  if (view.escalation?.escalated) {
    const since = view.escalation.openedAt ? formatUtc(view.escalation.openedAt) : 'earlier';
    lines.push(`Escalated since ${since}, ${view.escalation.escalationKey ?? 'escalation key unknown'} (${view.escalation.status}).`);
  }
  if (view.warnings?.length > 0) lines.push(...view.warnings);
  return lines.join('\n');
}
