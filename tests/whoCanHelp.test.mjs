/**
 * "Who can help?" end to end: the real service, engine and Rovo action against
 * the in-memory Jira site (as in phase4Live.test.mjs) and a fake Teamwork Graph.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forge } from './helpers/forge/state.mjs';
import { app } from './helpers/forgeRuntime.mjs';
import { FakeSite, CREW, MINUTE, TURNAROUND } from './helpers/fakeJiraSite.mjs';
import { accountTags, eligibleMembers, rankHelpers } from '../src/help/rankHelpers.js';
import { summarizeWork } from '../src/help/workload.js';

const ON_BLOCK = Date.parse('2026-12-11T10:00:00Z');
const RAMP = { id: 'team-ramp', displayName: 'Ramp Team' };
const LEGAL = { id: 'team-legal', displayName: 'Legal' };
const ari = (id) => `ari:cloud:identity::user/${id}`;
const member = (id, name) => ({ id: ari(id), accountId: id, name });
const person = (id, extra = {}) => ({ accountId: id, accountType: 'atlassian', active: true, ...extra });
/** One Teamwork Graph work item. */
const item = (key, type, category = 'new') => ({ key, issueType: { name: type }, status: { statusCategory: { key: category } } });
/** `count` ground tasks in TURN (numbers far from the seeded ones), or items of another project. */
const tasks = (count, category, from = 900) => Array.from({ length: count }, (_, index) => item(`TURN-${from + index}`, 'Turnaround Task', category));
const bugs = (count, category) => Array.from({ length: count }, (_, index) => item(`WORK-${index + 1}`, 'Bug', category));

/** The team used by most tests: the reporter, two people with different loads, and a bot. */
const MEMBERS = [member(CREW, 'Crew Lead'), member('acc-asha', 'Asha'), member('acc-ben', 'Ben'), member('acc-bot', 'Deploy Bot')];

/**
 * A site where Catering was reported 12 minutes late, plus a fake graph that
 * really pages (25 rows at a time, like the real one).
 */
async function lateSite(t, { members = MEMBERS, work = {}, teams = [RAMP, LEGAL], chosen = true, late = true } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: ON_BLOCK - 5 * MINUTE });
  const site = new FakeSite({ timers: t.mock.timers, now: ON_BLOCK - 5 * MINUTE });
  t.after(() => site.dispose());
  site.seedTurnaround({ onBlockMs: ON_BLOCK });
  site.jira.options.assignableUsers = [person(CREW), person('acc-asha'), person('acc-ben'), person('acc-bot', { accountType: 'app' })];
  if (late) await site.reportDelay('CAT', 30, 'EQUIPMENT', 'Truck at stand 9');
  site.graph = { members, work, teams, calls: [] };
  forge.teamworkGraph = ({ query, variables }) => {
    const [field, rows] = query.includes('atlassianUserInTeams(')
      ? ['atlassianUserInTeams', site.graph.teams]
      : query.includes('atlassianTeamMembers(')
        ? ['atlassianTeamMembers', variables.teamAri === RAMP.id ? site.graph.members : []]
        : ['atlassianUserAssignedJiraWorkItems', site.graph.work[variables.userId.split('/')[1]] ?? []];
    site.graph.calls.push({ field, variables });
    const from = Number(variables.after ?? 0);
    const hasNextPage = rows.length > from + 25;
    const connection = {
      edges: rows.slice(from, from + 25).map((node) => ({ node })),
      pageInfo: { hasNextPage, endCursor: hasNextPage ? String(from + 25) : null },
    };
    return { status: 200, body: { data: { [field]: connection } } };
  };
  if (chosen) await app.help.setHelpTeam(RAMP.id, CREW);
  return site;
}

const names = (answer) => answer.helpers.map((helper) => helper.name);

test('suggests the people with the fewest open ground tasks, without the reporter or app accounts', async (t) => {
  const site = await lateSite(t, { work: { 'acc-asha': tasks(4), 'acc-ben': [...tasks(1), ...tasks(9, 'done', 800)] } });
  const before = site.mark();
  const answer = await app.help.whoCanHelp(TURNAROUND);
  assert.equal(answer.outcome, 'suggested');
  assert.equal(answer.task.code, 'CAT');
  assert.deepEqual(names(answer), ['Ben', 'Asha']);
  assert.deepEqual(answer.helpers.map((helper) => helper.load), ['1 open ground task, no other open items', '4 open ground tasks, no other open items']);
  const writes = forge.requests.slice(before.requests).filter((request) => request.method !== 'GET' && !request.path.endsWith('/search/jql'));
  assert.deepEqual(writes.filter((request) => !request.path.includes('bulkfetch')), []);
  assert.ok(forge.requests.slice(before.requests).every((request) => request.identity === 'user'));
});

test('open work behind a page of finished work is still counted', async (t) => {
  await lateSite(t, { work: { 'acc-asha': [...tasks(30, 'done', 800), ...tasks(5)], 'acc-ben': tasks(2) } });
  const answer = await app.help.whoCanHelp(TURNAROUND);
  assert.deepEqual(answer.helpers.map((helper) => [helper.name, helper.taskCount]), [['Ben', 2], ['Asha', 5]]);
});

test('someone already assigned to the delayed task is left out', async (t) => {
  const site = await lateSite(t);
  site.graph.work = { 'acc-ben': [item(site.keyOf.CAT, 'Turnaround Task')], 'acc-asha': tasks(3) };
  assert.deepEqual(names(await app.help.whoCanHelp(TURNAROUND)), ['Asha']);
});

test('nobody has any work at all: says it cannot tell, instead of suggesting everyone', async (t) => {
  await lateSite(t);
  assert.equal((await app.help.whoCanHelp(TURNAROUND)).outcome, 'workUnknown');
});

test('no helper lookup when the turnaround is on time, or no team is chosen', async (t) => {
  const site = await lateSite(t, { late: false });
  site.graph.calls.length = 0;
  assert.equal((await app.help.whoCanHelp(TURNAROUND)).outcome, 'notLate');
  forge.kv.clear();
  await site.reportDelay('CAT', 30, 'EQUIPMENT', '');
  assert.equal((await app.help.whoCanHelp(TURNAROUND)).outcome, 'noTeam');
  assert.equal(site.graph.calls.length, 0);
});

test('an empty team, and a team where nobody else can be assigned, each say so', async (t) => {
  const site = await lateSite(t, { members: [] });
  assert.equal((await app.help.whoCanHelp(TURNAROUND)).outcome, 'noMembers');
  site.graph.members = [MEMBERS[0], MEMBERS[3]];
  assert.equal((await app.help.whoCanHelp(TURNAROUND)).outcome, 'noCandidates');
});

test('one failed work lookup stops the answer, with a plain message', async (t) => {
  await lateSite(t, { work: { 'acc-asha': tasks(1) } });
  const working = forge.teamworkGraph;
  forge.teamworkGraph = (request) =>
    request.variables.userId === ari('acc-ben') ? { status: 200, body: { errors: [{ message: 'secret internals' }] } } : working(request);
  await assert.rejects(app.help.whoCanHelp(TURNAROUND), (error) => error.userFacing && !/secret/.test(error.message));
});

test('choosing the team: only a project admin, and only one of their own teams', async (t) => {
  const site = await lateSite(t, { chosen: false });
  assert.deepEqual((await app.help.getHelpTeamOptions(CREW)).teams.map((team) => team.name), ['Legal', 'Ramp Team']);
  await assert.rejects(app.help.setHelpTeam('team-someone-else', CREW), /one of your own teams/);
  site.jira.options.deniedPermissions.add('ADMINISTER_PROJECTS');
  await assert.rejects(app.help.setHelpTeam(RAMP.id, CREW), /Only an administrator/);
  await assert.rejects(app.help.getHelpTeamOptions(CREW), /Only an administrator/);
  assert.equal(forge.kv.has('cfg:help-team'), false);
});

test('Rovo: names people with their load, and never calls them free', async (t) => {
  await lateSite(t, { work: { 'acc-asha': tasks(4), 'acc-ben': tasks(1) } });
  const answer = await app.rovoWhoCanHelp.handler({ query: TURNAROUND });
  assert.match(answer, /Catering \(CAT, TURN-\d+\) needs help/);
  assert.match(answer, /1\. Ben: 1 open ground task, no other open items\n2\. Asha: 4 open ground tasks, no other open items/);
  assert.match(answer, /does not show who is on shift/);
  assert.doesNotMatch(answer, /\bfree\b|available/i);
});

test('Rovo: without a chosen team it says who can choose one', async (t) => {
  await lateSite(t, { chosen: false });
  assert.match(await app.rovoWhoCanHelp.handler({ query: TURNAROUND }), /No ramp team has been chosen yet/);
});

test('rules: deactivated people and duplicates are dropped', () => {
  const members = [member('a', 'A'), member('a', 'A'), member('b', 'B'), member('c', 'C')];
  const assignable = [person('a'), person('b', { active: false })];
  assert.deepEqual(eligibleMembers(members, assignable, null).map((row) => row.accountId), ['a']);
});

test('three accounts with the same name stay separate, and the page and Rovo can tell them apart', async (t) => {
  const ids = ['712020:aaaa-111111', '712020:bbbb-222222', '712020:cccc-333333'];
  const site = await lateSite(t, {
    members: ids.map((id) => member(id, 'Sam Lee')),
    work: {
      // The live case: a person holding only flight records has no ground task.
      [ids[0]]: [item('TURN-42', 'Turnaround'), item('TURN-41', 'Delay Escalation'), item('TURN-1', 'Turnaround')],
      [ids[1]]: tasks(2),
      [ids[2]]: tasks(1),
    },
  });
  site.jira.options.assignableUsers = ids.map((id) => person(id, { emailAddress: 'sam@example.com' }));
  const answer = await app.help.whoCanHelp(TURNAROUND);
  assert.deepEqual(
    answer.helpers.map((helper) => [helper.accountId, helper.accountTag, helper.taskCount]),
    [[ids[0], '…111111', 0], [ids[2], '…333333', 1], [ids[1], '…222222', 2]],
  );
  const text = await app.rovoWhoCanHelp.handler({ query: TURNAROUND });
  assert.match(text, /1\. Sam Lee \(account …111111\): no open ground tasks, no other open items/);
  // Neither the full account id nor the email address is in the Rovo chat or the page's data.
  for (const id of ids) assert.ok(!text.includes(id));
  assert.ok(!`${text}${JSON.stringify(answer)}`.includes('sam@example.com'));
});

test('a status that cannot be read is never counted as open or done', async (t) => {
  const noStatus = (list) => list.map(({ status, ...rest }) => ({ ...rest, status: null }));
  const site = await lateSite(t, { work: { 'acc-asha': noStatus(tasks(3)), 'acc-ben': tasks(5) } });
  let answer = await app.help.whoCanHelp(TURNAROUND);
  assert.deepEqual(names(answer), ['Ben', 'Asha']);
  assert.equal(answer.helpers[1].load, 'number of open items unknown');
  // Nobody's status can be read: no names at all.
  site.graph.work = { 'acc-asha': noStatus(tasks(3)), 'acc-ben': noStatus(tasks(1)) };
  answer = await app.help.whoCanHelp(TURNAROUND);
  assert.equal(answer.outcome, 'workUnknown');
});

test('rules: which items count as ground tasks, as other work, and as neither', () => {
  const summary = summarizeWork(
    [
      ...tasks(2),
      ...tasks(1, 'done', 800),
      ...bugs(3),
      item('TURN-1', 'Turnaround'),
      item('TURN-41', 'Delay Escalation'),
      item('OPS-5', 'Turnaround Task'), // the same type name in another project is ordinary work
    ],
    false,
  );
  assert.deepEqual(summary, { taskCount: 2, otherCount: 4, certainty: 'exact', load: '2 open ground tasks, 4 other open items' });
  // A flight record does not matter, so its missing status does not either.
  assert.equal(summarizeWork([{ key: 'TURN-1', issueType: { name: 'Turnaround' }, status: null }], false).certainty, 'exact');
  // An open TURN item without a type could be a task or a record.
  assert.equal(summarizeWork([{ ...item('TURN-7', ''), issueType: null }], false).certainty, 'unknown');
});

test('rules: ground tasks decide, other work breaks ties, and the order is always the same', () => {
  const candidate = (id, items, extra = {}) => ({ accountId: id, name: id, accountTag: null, items, hasMore: false, ...extra });
  const order = (...candidates) => rankHelpers(candidates, 'TURN-1').map((helper) => helper.accountId);
  assert.deepEqual(order(candidate('a', tasks(1)), candidate('b', bugs(9)), candidate('c', bugs(2))), ['c', 'b', 'a']);
  const twins = ['y', 'x'].map((id) => candidate(id, [], { name: 'Same' }));
  assert.deepEqual(order(...twins), ['x', 'y']);
  assert.deepEqual(order(...twins.reverse()), ['x', 'y']);
  // At most three people, and an incomplete count comes after the exact ones.
  assert.deepEqual(order(candidate('m', [], { hasMore: true }), candidate('a', tasks(3)), candidate('b', tasks(2)), candidate('c', tasks(1))), ['c', 'b', 'a']);
});

test('rules: only shared names get a label, long enough to be different', () => {
  const tags = accountTags([member('id-1-abcdef', 'Sam'), member('id-2-abcdef', 'sam '), member('id-3', 'Asha'), member('id-3', 'Asha')]);
  assert.deepEqual([...tags], [['id-1-abcdef', '…1-abcdef'], ['id-2-abcdef', '…2-abcdef']]);
});
