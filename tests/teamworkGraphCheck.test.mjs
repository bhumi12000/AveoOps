/**
 * The Teamwork Graph readiness check (src/checks/teamworkGraphCheck.js) against
 * a fake graph. These tests prove how AveoOps reads an answer; only the live
 * check proves that Atlassian accepts the queries.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { forge, resetForge } from './helpers/forge/state.mjs';

register('./helpers/forge/loader.mjs', import.meta.url);
const { runTeamworkGraphCheck } = await import('../src/checks/teamworkGraphCheck.js');

const ME = 'acc-me';
const ari = (id) => `ari:cloud:identity::user/${id}`;
const TEAM = { __typename: 'AtlassianTeam', id: 'team-ari-1', displayName: 'Ramp Team' };
const person = (id, name) => ({ __typename: 'AtlassianUser', id: ari(id), accountId: id, name });
const work = (key, category) => ({ __typename: 'JiraWorkItem', id: key, key, status: { name: category, statusCategory: { key: category } } });

/** Installs a fake graph; `answers` maps a top-level field to its rows. Returns the calls made. */
function fakeGraph(answers, { hasNextPage = false } = {}) {
  const calls = [];
  forge.teamworkGraph = ({ query, variables }) => {
    const field = Object.keys(answers).find((name) => query.includes(`${name}(`));
    assert.ok(field, `unexpected query: ${query}`);
    calls.push({ field, variables });
    // A function answers differently per person or team.
    const rows = typeof answers[field] === 'function' ? answers[field](variables) : answers[field];
    return { status: 200, body: { data: { [field]: { edges: rows.map((node) => ({ node })), pageInfo: { hasNextPage } } } } };
  };
  return calls;
}

beforeEach(() => resetForge());

test('all three answers: a bot without work is passed over, and done work is not counted', async () => {
  const calls = fakeGraph({
    atlassianUserInTeams: [TEAM],
    atlassianTeamMembers: [person(ME, 'Me'), person('acc-bot', 'Bot'), person('acc-sam', 'Sam')],
    atlassianUserAssignedJiraWorkItems: ({ userId }) =>
      userId === ari('acc-sam') ? [work('TURN-1', 'new'), work('TURN-2', 'indeterminate'), work('TURN-3', 'done')] : [],
  });
  const results = await runTeamworkGraphCheck(ME);
  assert.deepEqual(results.map((result) => result.ok), [true, true, true]);
  assert.deepEqual(calls.map((call) => call.variables), [
    { userId: ari(ME) },
    { teamAri: 'team-ari-1' },
    { userId: ari('acc-bot') },
    { userId: ari('acc-sam') },
    { userId: ari(ME) },
  ]);
  assert.match(results[0].finding, /Ramp Team/);
  assert.match(results[1].finding, /Found 2 in Ramp Team besides you/);
  assert.match(results[2].finding, /: Sam 2$/);
});

test('no teams: fails, names both possible reasons, and asks nothing more', async () => {
  const calls = fakeGraph({ atlassianUserInTeams: [] });
  const results = await runTeamworkGraphCheck(ME);
  assert.equal(calls.length, 1);
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.match(results[0].finding, /not in an Atlassian team.*admin has not approved/);
});

test('a team of one: fails on teammates and looks up nobody\'s work', async () => {
  const calls = fakeGraph({ atlassianUserInTeams: [TEAM], atlassianTeamMembers: [person(ME, 'Me')] });
  const results = await runTeamworkGraphCheck(ME);
  assert.equal(calls.length, 2);
  assert.deepEqual(results.map((result) => result.ok), [true, false]);
});

test('nobody has any work: fails, because a missing permission looks the same', async () => {
  fakeGraph({
    atlassianUserInTeams: [TEAM],
    atlassianTeamMembers: [person('acc-sam', 'Sam')],
    atlassianUserAssignedJiraWorkItems: [],
  });
  const result = (await runTeamworkGraphCheck(ME)).at(-1);
  assert.equal(result.ok, false);
  assert.match(result.finding, /any of 2 people, including you\. Assign yourself one/);
});

test('work without a status fails, and names the permission that is probably missing', async () => {
  fakeGraph({
    atlassianUserInTeams: [TEAM],
    atlassianTeamMembers: [person('acc-sam', 'Sam')],
    atlassianUserAssignedJiraWorkItems: [{ ...work('TURN-1', 'new'), status: null }],
  });
  const result = (await runTeamworkGraphCheck(ME)).at(-1);
  assert.equal(result.ok, false);
  assert.match(result.finding, /read:graph:issue-status:jira/);
});

test('a big team: work is looked up for 10 teammates and the user, no more', async () => {
  const calls = fakeGraph({
    atlassianUserInTeams: [TEAM],
    atlassianTeamMembers: Array.from({ length: 25 }, (_, index) => person(`acc-${index}`, `P${index}`)),
    atlassianUserAssignedJiraWorkItems: [work('TURN-1', 'new')],
  });
  await runTeamworkGraphCheck(ME);
  assert.equal(calls.filter((call) => call.field === 'atlassianUserAssignedJiraWorkItems').length, 11);
});

test('more pages are shown as "+", not as an exact count', async () => {
  fakeGraph({ atlassianUserInTeams: [TEAM], atlassianTeamMembers: [person(ME, 'Me')] }, { hasNextPage: true });
  assert.match((await runTeamworkGraphCheck(ME))[0].finding, /Found 1\+/);
});

test('a GraphQL error (HTTP 200), an HTTP error page and a thrown error all fail with the reason', async () => {
  const cases = [
    [() => ({ status: 200, body: { errors: [{ message: 'Unknown field' }], data: null } }), /Unknown field/, 200],
    [() => ({ status: 502, body: '<html>Bad gateway</html>' }), /Bad gateway/, 502],
    [() => { throw new Error('NEEDS_AUTHENTICATION'); }, /NEEDS_AUTHENTICATION/, null],
  ];
  for (const [answer, reason, status] of cases) {
    forge.teamworkGraph = answer;
    const results = await runTeamworkGraphCheck(ME);
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, false);
    assert.equal(results[0].status, status);
    assert.match(results[0].excerpt, reason);
    assert.match(results[0].finding, /did not answer/);
  }
});
