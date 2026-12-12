/**
 * Rovo action: "Who can help" (docs/BONUS_TEAMWORK_GRAPH.md).
 *
 * The same answer as the "Who can help?" card on the flight page, as text.
 * Everything is read as the signed-in user and nothing is written to Jira.
 */
import { resolveTurnaroundOrMessage } from '../rovo/resolveTurnaround';
import { whoCanHelp } from '../help/whoCanHelp';
import { explainNoHelpers } from '../help/helpText.js';
import { formatDelay } from '../escalation/text.js';

export async function handler(payload) {
  const query = typeof payload?.query === 'string' ? payload.query.trim() : '';
  if (query === '') return 'Tell me which turnaround: a Jira key (TURN-28), a flight number, or a registration.';

  const resolved = await resolveTurnaroundOrMessage(query);
  if ('message' in resolved) return resolved.message;

  let answer;
  try {
    answer = await whoCanHelp(resolved.item.key);
  } catch (error) {
    // Expected problems have a plain sentence the agent can repeat; a bug does not.
    if (error.userFacing) return error.message;
    throw error;
  }

  const label = `${answer.flightNumber} (${answer.key})`;
  const reason = explainNoHelpers(answer);
  if (reason) return `${label}: ${reason}`;
  return [
    `${label} is predicted ${formatDelay(answer.delayMin)}. ${answer.task.name} (${answer.task.code}, ${answer.task.key}) needs help.`,
    `People in ${answer.team.name} with the fewest open ground tasks:`,
    // The end of the account id appears only when someone in the team has the same name.
    ...answer.helpers.map(
      (helper, index) => `${index + 1}. ${helper.name}${helper.accountTag ? ` (account ${helper.accountTag})` : ''}: ${helper.load}`,
    ),
    ...(answer.partial ? ['The team is large, so not everyone was checked.'] : []),
    'This counts Jira work you can see. It does not show who is on shift or nearby, so ask before assigning. Nothing was changed in Jira.',
  ].join('\n');
}
