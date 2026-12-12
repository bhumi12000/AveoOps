/**
 * "Who can help?": when a turnaround is late, suggest people from the site's
 * ramp team who have the fewest open ground tasks.
 *
 * Read-only: it changes nothing in Jira. Teams, members and work come from the
 * Teamwork Graph, as the signed-in user, so two people can see different
 * numbers. The only thing stored is which team to look in (Forge storage),
 * which a TURN project admin chooses. The team is chosen, not guessed, because
 * a person can be in many teams (Legal, Sales, ...) that cannot help on the ramp.
 */
import { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { GRAPH_QUERIES, queryAllPages, userAri } from '../lib/teamworkGraph';
import { jiraRequest, mapWithConcurrency } from '../turnaround/jiraClient';
import { getTurnaround } from '../turnaround/service';
import { UserFacingError } from '../turnaround/errors.js';
import { escalationCause } from '../escalation/rules.js';
import { UNNAMED, accountTags, eligibleMembers, rankHelpers } from './rankHelpers.js';
import { HELP_TEAM_KEY, TURN_PROJECT_KEY } from '../config';

/** Pages of 25 rows read per question: 100 teams, 50 members, 100 work items per person. */
const MAX_PAGES = { teams: 4, members: 2, work: 4 };

/** Work lookups in flight at once (one person each). */
const WORK_CONCURRENCY = 8;

/** The most users Jira returns from one "assignable" search. */
const MAX_ASSIGNABLE = 1000;

/** Reads from the Teamwork Graph, or stops with a message the person can act on. */
async function readGraph(graphQuery, variables, maxPages) {
  const answer = await queryAllPages(graphQuery, variables, maxPages);
  if (!answer.ok) {
    console.error(`Teamwork Graph query ${graphQuery.field} failed: ${answer.excerpt}`);
    throw new UserFacingError('The Teamwork Graph did not answer, so AveoOps cannot suggest anyone right now. Try again in a minute.');
  }
  return answer;
}

/**
 * Stops unless the person administers the TURN project. Forge storage has no
 * permissions of its own, so AveoOps has to check who may change the setting.
 */
async function assertProjectAdmin() {
  const answer = await jiraRequest({
    label: 'Check your permissions',
    path: route`/rest/api/3/mypermissions?projectKey=${TURN_PROJECT_KEY}&permissions=ADMINISTER_PROJECTS`,
  });
  if (answer?.permissions?.ADMINISTER_PROJECTS?.havePermission !== true) {
    throw new UserFacingError(`Only an administrator of the ${TURN_PROJECT_KEY} project can choose the team.`);
  }
}

/** The person's own teams, as { id, name }, in alphabetical order. */
async function readMyTeams(accountId) {
  const { nodes } = await readGraph(GRAPH_QUERIES.userTeams, { userId: userAri(accountId) }, MAX_PAGES.teams);
  return nodes
    .filter((node) => node.id)
    .map((node) => ({ id: node.id, name: node.displayName ?? 'Unnamed team' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The teams an admin can choose from, and the current choice.
 * @param {string} accountId From the Forge context, never from the browser.
 */
export async function getHelpTeamOptions(accountId) {
  await assertProjectAdmin();
  const [teams, current] = await Promise.all([readMyTeams(accountId), kvs.get(HELP_TEAM_KEY)]);
  return { teams, currentTeamId: current?.id ?? null };
}

/**
 * Saves the team to look in. The id from the browser is only used to pick one
 * of the person's own teams; the saved id and name come from the Teamwork Graph.
 *
 * @param {unknown} teamId
 * @param {string} accountId From the Forge context, never from the browser.
 */
export async function setHelpTeam(teamId, accountId) {
  await assertProjectAdmin();
  const team = (await readMyTeams(accountId)).find((candidate) => candidate.id === teamId);
  if (!team) throw new UserFacingError('Choose one of your own teams.');
  await kvs.set(HELP_TEAM_KEY, team);
  return { team };
}

/**
 * Who could help with the task that makes this turnaround late?
 *
 * @param {string} turnaroundKey Turnaround work item key.
 * @returns {Promise<{
 *   outcome: 'notLate' | 'noTask' | 'noTeam' | 'noMembers' | 'noCandidates' | 'workUnknown' | 'suggested',
 *   key: string, flightNumber: string, delayMin: number|null,
 *   task?: { key: string, code: string, name: string, team: string },
 *   team?: { id: string, name: string }, helpers?: object[], partial?: boolean }>}
 *   `partial` is true when the team is larger than what was read.
 */
export async function whoCanHelp(turnaroundKey) {
  const view = await getTurnaround(turnaroundKey);
  const delayMin = view.forecast?.delayMin ?? null;
  const answer = { key: view.key, flightNumber: view.flightNumber, delayMin };
  if (view.state === 'completed' || !Number.isFinite(delayMin) || delayMin < 1) return { ...answer, outcome: 'notLate' };

  // The same cause that the escalation and "Explain delay" name.
  const cause = escalationCause(view);
  if (!cause) return { ...answer, outcome: 'noTask' };
  const row = view.tasks.find((task) => task.key === cause.taskKey);
  answer.task = { key: row.key, code: row.code, name: row.name, team: row.team };

  const team = await kvs.get(HELP_TEAM_KEY);
  if (!team) return { ...answer, outcome: 'noTeam' };
  answer.team = team;

  const members = await readGraph(GRAPH_QUERIES.teamMembers, { teamAri: team.id }, MAX_PAGES.members);
  if (members.nodes.length === 0) return { ...answer, outcome: 'noMembers' };
  answer.partial = members.hasMore;

  const assignable = await jiraRequest({
    label: 'Find who can be assigned',
    path: route`/rest/api/3/user/assignable/search?issueKey=${row.key}&maxResults=${MAX_ASSIGNABLE}`,
  });
  const eligible = eligibleMembers(members.nodes, assignable ?? [], row.activeDelay?.reportedBy ?? null);
  if (eligible.length === 0) return { ...answer, outcome: 'noCandidates' };

  const settled = await mapWithConcurrency(eligible, WORK_CONCURRENCY, (member) =>
    readGraph(GRAPH_QUERIES.assignedWork, { userId: member.id }, MAX_PAGES.work),
  );
  // One unreadable person would make the order wrong, so any failure stops here.
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  const work = settled.map((result) => result.value);

  // Nobody has any work, not even finished work: that is also what a missing
  // permission looks like, so do not claim that everyone has no open work.
  if (work.every((result) => result.nodes.length === 0)) return { ...answer, outcome: 'workUnknown' };

  // Compared with the whole team, not only the people suggested, so a name that
  // someone else in the team also has is always marked.
  const tags = accountTags(members.nodes);
  const helpers = rankHelpers(
    eligible.map((member, index) => ({
      accountId: member.accountId,
      name: member.name ?? UNNAMED,
      accountTag: tags.get(member.accountId) ?? null,
      items: work[index].nodes,
      hasMore: work[index].hasMore,
    })),
    row.key,
  );
  if (helpers.length === 0) return { ...answer, outcome: 'noCandidates' };
  // Names without a single usable number would look like a recommendation.
  if (helpers.every((helper) => helper.certainty === 'unknown')) return { ...answer, outcome: 'workUnknown' };
  return { ...answer, outcome: 'suggested', helpers };
}
