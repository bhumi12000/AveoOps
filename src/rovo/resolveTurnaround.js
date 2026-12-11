/**
 * Shared first step of every Phase 4 Rovo action (design: docs/PHASE4_ARCHITECTURE.md
 * §2.1): turn a user's free-text query into one turnaround, or a plain-language
 * explanation of why none could be picked.
 *
 * `listTurnarounds()` runs as the signed-in user (R2): a person only ever sees,
 * through the agent, what they could see on the AveoOps page themselves.
 *
 * Not pure (imports `../turnaround/service`, which makes Jira and KVS calls),
 * so it is not under the `src/escalation`-style purity rule; the matching
 * logic itself lives in `./lookup.js`, which is pure and has its own tests.
 */
import { listTurnarounds } from '../turnaround/service';
import { matchTurnaround, describeTurnaround } from './lookup.js';

/**
 * @param {string} query What the user typed: a Jira key, a flight number, a
 *   registration, or a fragment of either.
 * @returns {Promise<{ item: object } | { message: string }>} Exactly one of
 *   the two: a found turnaround (as `listTurnarounds()` returns it), or a
 *   message ready to hand straight back to the agent.
 */
export async function resolveTurnaroundOrMessage(query) {
  const { items } = await listTurnarounds();
  const match = matchTurnaround(items, query);
  switch (match.outcome) {
    case 'found':
      return { item: match.item };
    case 'empty':
      return { message: 'There are no AveoOps turnarounds on this site yet.' };
    case 'ambiguous':
      return {
        message: `"${query}" matches more than one turnaround: ${match.candidates.map(describeTurnaround).join('; ')}. Ask again with the Jira key, the full flight number, or the registration.`,
      };
    default:
      return {
        message: `I could not find a turnaround matching "${query}". Try the Jira work item key (for example TURN-28), the flight number, or the aircraft registration.`,
      };
  }
}
