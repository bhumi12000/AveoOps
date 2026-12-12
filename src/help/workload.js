/**
 * "Who can help?": how much open work a person has, from their Teamwork Graph
 * work items: { key, issueType: { name }, status: { statusCategory: { key } } }.
 *
 * Two numbers are kept apart:
 *   - ground tasks: open "Turnaround Task" items in the TURN project. This is
 *     what decides who is suggested.
 *   - other items: any other open work, in any project. It only breaks ties.
 * Turnaround and Delay Escalation items are in neither number. They are records
 * AveoOps keeps about a flight (an escalation is assigned automatically to
 * whoever reported the turnaround), not work that keeps a person busy.
 *
 * Pure module: no Forge imports.
 */
import { ESCALATION_WORK_ITEM_TYPE, TASK_WORK_ITEM_TYPE, TURNAROUND_WORK_ITEM_TYPE, TURN_PROJECT_KEY } from '../config.js';

/**
 * True when the item's status could be read. Statuses have a Teamwork Graph
 * scope of their own (read:graph:issue-status:jira), which AveoOps does not ask
 * for, so a missing status must never be taken for "open" or "done".
 */
export const hasReadableStatus = (item) => Boolean(item.status?.statusCategory?.key);

/** True for an item that is known not to be in a Done status. */
export const isOpenWork = (item) => hasReadableStatus(item) && item.status.statusCategory.key !== 'done';

const isInTurn = (item) => Boolean(item.key?.startsWith(`${TURN_PROJECT_KEY}-`));
const isFlightRecord = (item) =>
  isInTurn(item) && [TURNAROUND_WORK_ITEM_TYPE, ESCALATION_WORK_ITEM_TYPE].includes(item.issueType?.name);

/** "no open ground tasks, 2 other open items". */
function describe(taskCount, otherCount, atLeast) {
  const tasks = `${taskCount || 'no'} open ground task${taskCount === 1 ? '' : 's'}`;
  const others = `${otherCount || 'no'} other open item${otherCount === 1 ? '' : 's'}`;
  return `${tasks}, ${others}${atLeast ? ' (there may be more)' : ''}`;
}

/**
 * @param {object[]} items The person's assigned work items.
 * @param {boolean} hasMore True when not all of their items were read.
 * @returns {{ taskCount: number, otherCount: number, certainty: 'exact'|'atLeast'|'unknown', load: string }}
 *   With 'unknown' the numbers must not be used. `load` is the text for the page and Rovo.
 */
export function summarizeWork(items, hasMore) {
  const relevant = items.filter((item) => !isFlightRecord(item));
  const open = relevant.filter(isOpenWork);

  // One item that cannot be judged makes the person's numbers unreliable: its
  // status is missing, or it is in TURN and its type (task or record?) is.
  const unreadable = relevant.some((item) => !hasReadableStatus(item)) || open.some((item) => isInTurn(item) && !item.issueType?.name);
  if (unreadable) return { taskCount: 0, otherCount: 0, certainty: 'unknown', load: 'number of open items unknown' };

  const taskCount = open.filter((item) => isInTurn(item) && item.issueType.name === TASK_WORK_ITEM_TYPE).length;
  const otherCount = open.length - taskCount;
  return { taskCount, otherCount, certainty: hasMore ? 'atLeast' : 'exact', load: describe(taskCount, otherCount, hasMore) };
}
