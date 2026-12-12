/**
 * "Who can help?": the rules for suggesting people. Pure (no Forge imports), so
 * the rules are unit tested (tests/whoCanHelp.test.mjs).
 *
 * AveoOps knows how much Jira work a person has, not whether they are on shift
 * or nearby. The result is therefore always worded as "fewest open ground
 * tasks", never as "free".
 */
import { summarizeWork } from './workload.js';

/** How many people are suggested. */
export const MAX_SUGGESTIONS = 3;

/** Shown for a person whose name the Teamwork Graph does not give. */
export const UNNAMED = 'Unnamed person';

/** Shortest account id ending shown next to a name that is not unique. */
const MIN_TAG_LENGTH = 6;

/**
 * The team members who could be asked: active people whom Jira allows to be
 * assigned the delayed task. This drops app accounts, deactivated people and
 * anyone without access to the project. (A bot that signs in with an ordinary
 * Atlassian account looks like a person to Jira, so it cannot be dropped here.)
 *
 * @param {Array<{ id: string, accountId: string, name?: string }>} members From the Teamwork Graph.
 * @param {Array<{ accountId: string, accountType?: string, active?: boolean }>} assignable
 *   From Jira: who may be assigned the delayed task.
 * @param {string|null} reportedBy Account id of who reported the delay; already busy with it.
 */
export function eligibleMembers(members, assignable, reportedBy) {
  const allowed = new Set(
    assignable.filter((user) => user.active !== false && user.accountType === 'atlassian').map((user) => user.accountId),
  );
  return members.filter((member) => {
    if (member.accountId === reportedBy) return false;
    // delete() is true only the first time, so a person listed twice is kept once.
    return allowed.delete(member.accountId);
  });
}

/**
 * A short label for people who share a display name, such as "…a1c699": the end
 * of their account id, long enough to differ from their namesakes. An email
 * address would be clearer, but it is personal data and would end up in chats.
 *
 * @param {Array<{ accountId: string, name?: string }>} members The whole team.
 * @returns {Map<string, string>} Account id → label, only for names that are not unique.
 */
export function accountTags(members) {
  const idsByName = new Map();
  for (const { accountId, name } of members) {
    const key = (name ?? UNNAMED).trim().toLowerCase();
    if (!idsByName.has(key)) idsByName.set(key, new Set());
    idsByName.get(key).add(accountId);
  }
  const tags = new Map();
  for (const ids of idsByName.values()) {
    if (ids.size < 2) continue;
    const longest = Math.max(...[...ids].map((id) => id.length));
    let length = MIN_TAG_LENGTH;
    while (length < longest && new Set([...ids].map((id) => id.slice(-length))).size < ids.size) length += 1;
    for (const id of ids) tags.set(id, `…${id.slice(-length)}`);
  }
  return tags;
}

/** People with exact numbers first, then "at least", then unknown. */
const CERTAINTY_ORDER = { exact: 0, atLeast: 1, unknown: 2 };

/**
 * Orders people: fewest open ground tasks, then fewest other open items. Equal
 * people are ordered by name and then account id, so the order never changes by itself.
 *
 * @param {Array<{ accountId: string, name: string, accountTag: string|null, items: object[], hasMore: boolean }>} candidates
 *   `items` are the person's assigned work items; `hasMore` means not all were read.
 * @param {string} delayedTaskKey People already assigned to the delayed task are left out.
 * @returns {Array<{ accountId: string, name: string, accountTag: string|null, taskCount: number,
 *   otherCount: number, certainty: string, load: string }>} See summarizeWork for the last four.
 */
export function rankHelpers(candidates, delayedTaskKey) {
  return candidates
    .filter(({ items }) => !items.some((item) => item.key === delayedTaskKey))
    .map(({ accountId, name, accountTag, items, hasMore }) => ({ accountId, name, accountTag, ...summarizeWork(items, hasMore) }))
    .sort(
      (a, b) =>
        CERTAINTY_ORDER[a.certainty] - CERTAINTY_ORDER[b.certainty] ||
        a.taskCount - b.taskCount ||
        a.otherCount - b.otherCount ||
        a.name.localeCompare(b.name) ||
        a.accountId.localeCompare(b.accountId),
    )
    .slice(0, MAX_SUGGESTIONS);
}
