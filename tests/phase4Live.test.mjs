/**
 * Phase 4: the Rovo Ramp Controller actions (docs/PHASE4_ARCHITECTURE.md),
 * end to end against the same in-memory Jira site as tests/phase3Live.test.mjs
 * (seeded the same way: TURN-28, AI505, VT-ABC, Catering = TURN-35, so the
 * first escalation is TURN-41). Every handler runs for real; only Jira,
 * storage and the queue are the in-memory fakes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forge } from './helpers/forge/state.mjs';
import { app } from './helpers/forgeRuntime.mjs';
import { FakeSite, APP, CREW, MINUTE, TURNAROUND } from './helpers/fakeJiraSite.mjs';
import { leaseKey } from '../src/escalation/lease.js';

const ON_BLOCK = Date.parse('2026-12-11T10:00:00Z');

function newSite(t) {
  t.mock.timers.enable({ apis: ['Date'], now: ON_BLOCK - 5 * MINUTE });
  const site = new FakeSite({ timers: t.mock.timers, now: ON_BLOCK - 5 * MINUTE });
  t.after(() => site.dispose());
  site.seedTurnaround({ onBlockMs: ON_BLOCK });
  return site;
}

const at = (site, minutes) => site.setTime(ON_BLOCK + minutes * MINUTE);

/** The crew works to plan until +10: CHK, BRG, DEB done; UNL, WAT, FUE, CLN running; CAT waiting. */
async function onTimeToTen(site, turnaround) {
  at(site, 0);
  await site.start('CHK', undefined, turnaround);
  at(site, 2);
  await site.complete('CHK', turnaround);
  for (const code of ['BRG', 'UNL', 'WAT']) await site.start(code, undefined, turnaround);
  at(site, 4);
  await site.complete('BRG', turnaround);
  await site.start('DEB', undefined, turnaround);
  at(site, 10);
  await site.complete('DEB', turnaround);
  await site.start('FUE', undefined, turnaround);
  await site.start('CLN', undefined, turnaround);
  await site.runQueue();
}

/** L1's exact first escalation on the primary turnaround: TURN-41. */
async function firstEscalation(site) {
  await onTimeToTen(site);
  await site.reportDelay('CAT', 12, 'EQUIPMENT', 'Truck at stand 9');
  await site.runQueue();
  return site.jira.issue('TURN-41');
}

// --- Turnaround status (§2.2) ----------------------------------------------------------------------------

test('status: an on-time turnaround reports its schedule, delay and task counts, with no escalation mentioned', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const answer = await app.rovoStatus.handler({ query: 'TURN-28' });
  assert.match(answer, /AI505/);
  assert.match(answer, /TURN-28/);
  assert.match(answer, /on time|early/i);
  assert.doesNotMatch(answer, /escalat/i);
});

test('status: an escalated turnaround also reports the open escalation', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  const answer = await app.rovoStatus.handler({ query: 'turn28' }); // lower case, no dash
  assert.match(answer, /\+9 min|\+9/);
  assert.match(answer, /TURN-41/);
  assert.match(answer, /over/i);
});

test('status: looking up by flight number or by registration finds the same turnaround', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const byFlight = await app.rovoStatus.handler({ query: 'AI505' });
  const byReg = await app.rovoStatus.handler({ query: 'vt-abc' });
  assert.match(byFlight, /TURN-28/);
  assert.match(byReg, /TURN-28/);
});

test('status: no match, and an empty query, each explain in plain language rather than guessing', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const notFound = await app.rovoStatus.handler({ query: 'BA999' });
  assert.match(notFound, /could not find/i);
  const empty = await app.rovoStatus.handler({ query: '' });
  assert.match(empty, /tell me/i);
});

// --- Explain delay (§2.3) --------------------------------------------------------------------------------

test('explain delay: on time says so, and invents no cause', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const answer = await app.rovoExplainDelay.handler({ query: 'TURN-28' });
  assert.match(answer, /on time/i);
  assert.doesNotMatch(answer, /equipment|staff|catering/i);
});

test('explain delay: names the task, the reason and the reporter, using the SAME escalationCause the engine uses', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  const answer = await app.rovoExplainDelay.handler({ query: 'AI505' });
  assert.match(answer, /Catering/i);
  assert.match(answer, /Equipment not available/i);
  assert.match(answer, /TURN-41/);
});

test('explain delay: under the threshold but not zero still names the cause, and says it has not escalated', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  await site.reportDelay('CAT', 7); // +4, from the L1 threshold-edge case
  await site.runQueue();
  const answer = await app.rovoExplainDelay.handler({ query: 'TURN-28' });
  assert.match(answer, /Catering/i);
  assert.match(answer, /not reached the 5-minute/i);
  assert.equal(site.jira.escalations().length, 0);
});

// --- What-if a task slips further (§2.4) -----------------------------------------------------------------

test('what-if: reports the change and writes nothing to Jira, storage or the queue', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const before = { requests: forge.requests.length, kvWrites: forge.kvWrites.length, pushed: forge.pushed.length };
  const jiraBefore = JSON.stringify([...site.jira.issues.values()]);

  const answer = await app.rovoWhatIf.handler({ query: 'TURN-28', taskCode: 'cat', extraMinutes: 10 });
  assert.match(answer, /Catering/i);
  assert.match(answer, /10 min/);
  assert.match(answer, /nothing was written/i);

  const requests = forge.requests.slice(before.requests);
  assert.ok(requests.every((request) => request.identity === 'user' && (request.method === 'GET' || request.path.endsWith('/search/jql'))), 'reads only, as the user');
  assert.equal(forge.kvWrites.length, before.kvWrites, 'no KVS write at all, not even the forecast cache');
  assert.equal(forge.pushed.length, before.pushed, 'no evaluation queued');
  assert.equal(JSON.stringify([...site.jira.issues.values()]), jiraBefore, 'Jira is byte-for-byte unchanged');
});

test('what-if: a Done task is refused, in plain language, not a crash', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site); // CHK, BRG, DEB are Done by +10
  const answer = await app.rovoWhatIf.handler({ query: 'TURN-28', taskCode: 'CHK', extraMinutes: 10 });
  assert.match(answer, /already done/i);
});

test('what-if: an unknown task code lists the turnaround\'s real ones instead of failing silently', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const answer = await app.rovoWhatIf.handler({ query: 'TURN-28', taskCode: 'ZZZ', extraMinutes: 10 });
  assert.match(answer, /not one of/i);
  assert.match(answer, /CAT/);
});

test('what-if: a non-positive or missing number of minutes is refused before anything is read', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const before = forge.requests.length;
  const zero = await app.rovoWhatIf.handler({ query: 'TURN-28', taskCode: 'CAT', extraMinutes: 0 });
  const missing = await app.rovoWhatIf.handler({ query: 'TURN-28', taskCode: 'CAT' });
  assert.match(zero, /whole number greater than 0/i);
  assert.match(missing, /whole number greater than 0/i);
  assert.equal(forge.requests.length, before, 'refused before any read');
});

// --- At-risk departures (§2.5) ----------------------------------------------------------------------------

test('at-risk: nothing at risk reports the active count, not an empty answer', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const answer = await app.rovoAtRisk.handler();
  assert.match(answer, /nothing at risk/i);
  assert.match(answer, /1 active turnaround/);
});

test('at-risk: lists an escalated and a trending-late turnaround, and skips a stale one even if its cached forecast looks bad', async (t) => {
  const site = newSite(t);
  await firstEscalation(site); // TURN-28, escalated, +9

  const second = site.seedAdditionalTurnaround({ onBlockMs: ON_BLOCK, flightNumber: 'AI602', registration: 'VT-DEF', stand: '9' });
  await onTimeToTen(site, second);
  await site.reportDelay('CAT', 7, 'EQUIPMENT', null, second); // +4: trending late, not escalated
  await site.runQueue();
  assert.notEqual(second.key, TURNAROUND, 'a genuinely different turnaround');

  // A long-finished turnaround, well outside the active window, with a
  // deliberately alarming cached forecast: it must still be excluded.
  const stale = site.jira.addIssue({ type: 'Turnaround', summary: 'AI999 VT-OLD stand 3' });
  forge.kv.set(`forecast:${stale.key}`, { value: { predictedOffBlock: new Date(ON_BLOCK).toISOString(), delayMin: 90, criticalPath: [], state: 'inProgress' }, expiresAt: null });
  stale.properties['aveoops-turnaround'] = {
    schemaVersion: 1, flightNumber: 'AI999', stand: '3', scheduledOnBlock: new Date(ON_BLOCK - 20 * 24 * 60 * MINUTE).toISOString(),
    scheduledOffBlock: new Date(ON_BLOCK - 20 * 24 * 60 * MINUTE + 40 * MINUTE).toISOString(), aircraft: { registration: 'VT-OLD' },
    templateId: 'narrowbody', taskLinkMode: 'link', createdBy: CREW, createdAt: new Date(ON_BLOCK).toISOString(), setupComplete: true, tasks: [],
  };

  const answer = await app.rovoAtRisk.handler();
  assert.match(answer, /Escalated:/);
  assert.match(answer, /AI505.*TURN-28/);
  assert.match(answer, /TURN-41/);
  assert.match(answer, /Trending late/);
  assert.match(answer, new RegExp(`AI602.*${second.key}|${second.key}.*AI602`));
  assert.doesNotMatch(answer, /AI999|VT-OLD/);
});

// --- Create escalation (§2.6, R1 and R3) -----------------------------------------------------------------

test('create-escalation: refuses under the 5-minute threshold and explains the cause, writing nothing', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  await site.reportDelay('CAT', 7); // +4: from the L1 threshold-edge case
  await site.runQueue();
  const before = site.mark();

  const answer = await app.rovoCreateEscalation.handler({ query: 'TURN-28' });
  assert.match(answer, /under the 5-minute/i);
  assert.match(answer, /No escalation was created/i);
  assert.match(answer, /Catering/i);
  assert.equal(site.jira.escalations().length, 0);
  assert.deepEqual(site.appWrites(before.requests), []);
});

test('create-escalation: at or over the threshold, creates exactly like the automatic engine would, AS THE APP', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  await site.reportDelay('CAT', 12); // +9

  const answer = await app.rovoCreateEscalation.handler({ query: 'AI505' });
  assert.match(answer, /created and linked/i);
  assert.match(answer, /TURN-41/);
  const escalation = site.jira.issue('TURN-41');
  assert.ok(escalation, 'the deterministic effect id TURN-41 exists, exactly as the automatic engine would create it');
  assert.equal(escalation.reporter, APP, 'written as the app (R3), not the signed-in user');
  assert.equal(escalation.assignee, CREW, 'assigned to the turnaround reporter, as the automatic engine does');
  assert.ok(escalation.links.some((link) => link.key === TURNAROUND));
  assert.deepEqual(site.jira.effectComments(TURNAROUND).map((comment) => comment.effect.effectId), [`${TURNAROUND}/e1/turnaroundComment`]);
  assert.equal(site.jira.issue(TURNAROUND).flagged, true);
});

test('create-escalation: refuses a person without the Jira permissions, though the app could write, and writes nothing', async (t) => {
  for (const denied of ['CREATE_ISSUES', 'LINK_ISSUES', 'ADD_COMMENTS', 'EDIT_ISSUES']) {
    await t.test(denied, async (t) => {
      const site = newSite(t);
      await onTimeToTen(site);
      await site.reportDelay('CAT', 12); // +9: late enough, so only the permission can stop it
      site.jira.options.deniedPermissions.add(denied);
      const before = site.mark();

      const answer = await app.rovoCreateEscalation.handler({ query: 'TURN-28' });
      assert.match(answer, /do not have permission/i);
      assert.match(answer, /Nothing was created/i);
      assert.equal(site.jira.escalations().length, 0);
      assert.deepEqual(site.appWrites(before.requests), []);
      const checks = forge.requests.filter((request) => request.path.includes('mypermissions'));
      assert.equal(checks.at(-1).identity, 'user', "the person's permissions, not the app's");
    });
  }
});

test('create-escalation: if the permission check itself fails, nothing is written', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  await site.reportDelay('CAT', 12); // +9
  site.jira.faults.push({ match: ({ path }) => path.endsWith('/mypermissions'), status: 500, times: 1 });
  const before = site.mark();
  await assert.rejects(app.rovoCreateEscalation.handler({ query: 'TURN-28' }), /Check your Jira permissions failed/);
  assert.equal(site.jira.escalations().length, 0);
  assert.deepEqual(site.appWrites(before.requests), []);
});

test('create-escalation: called again on an already-open escalation reports it and creates nothing new', async (t) => {
  const site = newSite(t);
  await firstEscalation(site); // TURN-41 already open
  const before = site.mark();

  const answer = await app.rovoCreateEscalation.handler({ query: 'TURN-28' });
  assert.match(answer, /already has an open escalation/i);
  assert.match(answer, /TURN-41/);
  assert.equal(site.jira.escalations().length, 1);
  assert.deepEqual(site.appWrites(before.requests), []);
});

test('create-escalation: a busy evaluation (lease held) is reported plainly, not as a crash', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  await site.reportDelay('CAT', 12); // +9, evaluation queued but not yet run
  // Hold the lease ourselves, as if another run is already evaluating.
  await app.ports.kvPort.create(leaseKey(TURNAROUND), { owner: 'someone-else', until: Date.now() + 150000 });
  const answer = await app.rovoCreateEscalation.handler({ query: 'TURN-28' });
  assert.match(answer, /already checking/i);
});

// --- Shared lookup across every action (§2.1) ------------------------------------------------------------

test('an ambiguous query is refused the same way by every action that takes one, naming both candidates', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const second = site.seedAdditionalTurnaround({ onBlockMs: ON_BLOCK, flightNumber: 'AI510', registration: 'VT-XYZ', stand: '9' });
  assert.notEqual(second.key, TURNAROUND);

  for (const handler of [app.rovoStatus.handler, app.rovoExplainDelay.handler, app.rovoCreateEscalation.handler]) {
    const answer = await handler({ query: 'AI5' });
    assert.match(answer, /more than one/i);
    assert.match(answer, new RegExp(TURNAROUND));
    assert.match(answer, new RegExp(second.key));
  }
  const whatIf = await app.rovoWhatIf.handler({ query: 'AI5', taskCode: 'CAT', extraMinutes: 5 });
  assert.match(whatIf, /more than one/i);
});
