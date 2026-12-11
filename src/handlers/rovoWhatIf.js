/**
 * Rovo action: "What if a task slips further?" (design: docs/PHASE4_ARCHITECTURE.md §2.4).
 *
 * Reads the live turnaround once (as the user, R2), then hands it to
 * `simulateTaskDelay` (src/turnaround/turnaroundReader.js), a pure function
 * with no Jira, KVS or queue parameter at all: there is nothing this action
 * could write with, by construction. Matches the existing what-if's
 * invariant that a simulation never writes (Phase 2/3), one step further.
 */
import { resolveTurnaroundOrMessage } from '../rovo/resolveTurnaround';
import { getTurnaround } from '../turnaround/service';
import { simulateTaskDelay } from '../turnaround/turnaroundReader.js';
import { UserFacingError } from '../turnaround/errors.js';
import { flightLabel, formatDelay, formatUtc, criticalPathText } from '../escalation/text.js';

export async function handler(payload) {
  const query = typeof payload?.query === 'string' ? payload.query.trim() : '';
  const taskCode = typeof payload?.taskCode === 'string' ? payload.taskCode.trim().toUpperCase() : '';
  const extraMinutes = Number(payload?.extraMinutes);
  if (query === '') return 'Tell me which turnaround: a Jira key (TURN-28), a flight number, or a registration.';
  if (taskCode === '') return 'Tell me which task, by its short code (for example CAT for Catering).';
  if (!Number.isInteger(extraMinutes) || extraMinutes <= 0) return 'Tell me how many extra minutes, as a whole number greater than 0.';

  const resolved = await resolveTurnaroundOrMessage(query);
  if ('message' in resolved) return resolved.message;

  const view = await getTurnaround(resolved.item.key);
  const task = view.tasks.find((candidate) => candidate.code === taskCode);
  if (!task) {
    const codes = view.tasks.map((candidate) => candidate.code).join(', ');
    return `${taskCode} is not one of ${view.key}'s tasks. Its tasks are: ${codes}.`;
  }

  let result;
  try {
    result = simulateTaskDelay({ view, taskKey: task.key, extraMinutes });
  } catch (error) {
    if (error instanceof UserFacingError) return error.message;
    throw error;
  }

  const { before, after } = result;
  const label = `${flightLabel(view)} (${view.key})`;
  const lines = [
    `If ${task.name} (${task.code}) runs ${extraMinutes} min later than currently expected:`,
    `Predicted off-block: ${formatUtc(before.predictedOffBlock)} (${formatDelay(before.delayMin)}) → ${formatUtc(after.predictedOffBlock)} (${formatDelay(after.delayMin)}).`,
  ];
  if (JSON.stringify(before.criticalPath) !== JSON.stringify(after.criticalPath)) {
    lines.push(`Critical path moves from ${criticalPathText({ forecast: before })} to ${criticalPathText({ forecast: after })}.`);
  }
  lines.push(`This is a what-if on ${label}: nothing was written to Jira.`);
  return lines.join('\n');
}
