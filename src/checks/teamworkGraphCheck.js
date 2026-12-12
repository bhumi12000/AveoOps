/**
 * Bonus feature check: does the Teamwork Graph answer the questions that
 * "Who can help?" needs on this site?
 *   1. Which teams is the current user in?
 *   2. Who else is in the first of those teams?
 *   3. How many open Jira work items do those teammates, and the user, have?
 *
 * A missing admin approval gives an empty answer, not an error (see
 * src/lib/teamworkGraph.js). An empty answer is therefore reported as a failed
 * check that names both possible reasons. One page per question is enough here,
 * so a count shows "25+" when there is more.
 */
import { hasReadableStatus, isOpenWork } from '../help/workload.js';
import { GRAPH_QUERIES, queryTeamworkGraph, userAri } from '../lib/teamworkGraph';

/** The most teammates whose work is looked up: one query each, so keep it small. */
const MAX_TEAMMATES = 10;

const QUERY_FAILED = 'The Teamwork Graph did not answer this query; open Response for the reason';

/** "3", or "3+" when there are more pages than the one we read. */
const countOf = (rows, hasMore) => `${rows.length}${hasMore ? '+' : ''}`;

/** The row shown on the page for one answer. */
const toResult = (label, { status, durationMs, excerpt }, ok, finding) => ({ label, identity: 'user', ok, status, durationMs, excerpt, finding });

/**
 * Runs the three questions and returns a list of results for the page. It stops
 * at the first one without a usable answer, because each question needs the
 * answer to the one before it.
 *
 * @param {string} accountId The current user's Jira account id (from the resolver context).
 */
export async function runTeamworkGraphCheck(accountId) {
  const results = [];
  const myAri = userAri(accountId);

  // 1. The current user's teams.
  const teamsAnswer = await queryTeamworkGraph(GRAPH_QUERIES.userTeams, { userId: myAri });
  const teams = teamsAnswer.nodes.filter((node) => node.id);
  let finding = QUERY_FAILED;
  if (teamsAnswer.ok) {
    finding =
      teams.length > 0
        ? `Found ${countOf(teams, teamsAnswer.hasMore)}: ${teams.map((team) => team.displayName ?? 'unnamed team').join(', ')}`
        : 'No teams returned. Either you are not in an Atlassian team, or an organization admin has not approved the Teamwork Graph permissions';
  }
  results.push(toResult('Your teams', teamsAnswer, teamsAnswer.ok && teams.length > 0, finding));
  if (teams.length === 0) return results;

  // 2. The other people in the first team.
  const [team] = teams;
  const membersAnswer = await queryTeamworkGraph(GRAPH_QUERIES.teamMembers, { teamAri: team.id });
  const teammates = membersAnswer.nodes.filter((node) => node.accountId && node.accountId !== accountId);
  finding = QUERY_FAILED;
  if (membersAnswer.ok) {
    finding =
      teammates.length > 0
        ? `Found ${countOf(teammates, membersAnswer.hasMore)} in ${team.displayName ?? 'your first team'} besides you`
        : `Nobody besides you was returned for ${team.displayName ?? 'your first team'}. Add a second person to the team to test this`;
  }
  results.push(toResult('Teammates', membersAnswer, membersAnswer.ok && teammates.length > 0, finding));
  if (teammates.length === 0) return results;

  // 3. Open work of several people at once. One person is not enough: the first
  // teammate may be a bot or simply have no work, and an empty answer looks the
  // same as a missing read:graph:issue:jira approval. The current user is added
  // because it is easy to assign yourself a work item to test with.
  const people = [...teammates.slice(0, MAX_TEAMMATES), { id: myAri, name: 'You' }];
  const answers = await Promise.all(people.map((person) => queryTeamworkGraph(GRAPH_QUERIES.assignedWork, { userId: person.id })));

  // One failed query is enough to fail the row, and its reason is the one shown.
  const failed = answers.find((answer) => !answer.ok);
  if (failed) {
    results.push(toResult('Open work', failed, false, QUERY_FAILED));
    return results;
  }

  // Without the status, finished work cannot be told from open work.
  const unreadable = answers.flatMap((answer) => answer.nodes).filter((node) => !hasReadableStatus(node));
  if (unreadable.length > 0) {
    finding = `${unreadable.length} work items came back without a status, so open and finished work cannot be told apart. The permission read:graph:issue-status:jira is probably needed`;
    results.push(toResult('Open work', answers[0], false, finding));
    return results;
  }

  const counts = people
    .map((person, index) => ({ person, ...answers[index] }))
    .filter((answer) => answer.nodes.length > 0)
    .map(({ person, nodes, hasMore }) => `${person.name ?? 'unnamed person'} ${countOf(nodes.filter(isOpenWork), hasMore)}`);
  // The queries ran side by side, so the slowest one is how long it took.
  const slowest = { ...answers[0], durationMs: Math.max(...answers.map((answer) => answer.durationMs)) };
  finding =
    counts.length > 0
      ? `Open work items you can see (compare with Jira): ${counts.join(', ')}`
      : `No work items returned for any of ${people.length} people, including you. Assign yourself one and try again; if it stays empty, the Jira work item permission is not approved`;
  results.push(toResult('Open work', slowest, counts.length > 0, finding));
  return results;
}
