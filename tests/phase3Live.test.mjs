/**
 * Phase 3 live tests L1 to L12 (docs/PHASE3_LIVE_TESTS.md), automated.
 *
 * Each test runs the REAL AveoOps code end to end: the crew's Start /
 * Complete / Report delay resolver functions, the Jira trigger handler, the
 * queue consumer, the escalation engine, the Forge adapter that makes the
 * REST calls, the 5-minute sweep and the page's service. Only Jira, KVS and
 * the queue are replaced, by an in-memory site (tests/helpers/fakeJiraSite.mjs)
 * seeded like the live test data: TURN-28, AI505, VT-ABC, Catering = TURN-35,
 * so the first escalation is TURN-41.
 *
 * Test names start with the live-test id (L1:, L2: …); scripts/phase3-report.mjs
 * uses that to build the PASS/FAIL report. Nothing here touches a real site.
 *
 * Narrowbody plan (minutes after on-block 10:00Z; scheduled off-block +40):
 *   CHK 0-2, BRG 2-4, DEB 4-10, UNL 2-11, WAT 2-10, FUE/CAT/CLN 10-19/20,
 *   LOD 11-22, BOA 20-32, DOC 32-35, PSH 35-38 (2 min of slack).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forge } from './helpers/forge/state.mjs';
import { app } from './helpers/forgeRuntime.mjs';
import { FakeSite, APP, CREW, FLAGGED_FIELD, MINUTE, TURNAROUND } from './helpers/fakeJiraSite.mjs';

const ON_BLOCK = Date.parse('2026-12-11T10:00:00Z');

// --- Helpers ------------------------------------------------------------------------------------------

/** A fresh site per test, with Date mocked (time only moves when the test moves it). */
function newSite(t) {
  t.mock.timers.enable({ apis: ['Date'], now: ON_BLOCK - 5 * MINUTE });
  const site = new FakeSite({ timers: t.mock.timers, now: ON_BLOCK - 5 * MINUTE });
  t.after(() => site.dispose());
  site.seedTurnaround({ onBlockMs: ON_BLOCK });
  return site;
}

/** Moves the clock to `minutes` after on-block. */
const at = (site, minutes) => site.setTime(ON_BLOCK + minutes * MINUTE);

/** The crew works to plan until +10: CHK, BRG, DEB done; UNL, WAT, FUE, CLN running; CAT waiting. */
async function onTimeToTen(site) {
  at(site, 0);
  await site.start('CHK');
  at(site, 2);
  await site.complete('CHK');
  for (const code of ['BRG', 'UNL', 'WAT']) await site.start(code);
  at(site, 4);
  await site.complete('BRG');
  await site.start('DEB');
  at(site, 10);
  await site.complete('DEB');
  await site.start('FUE');
  await site.start('CLN');
  await site.runQueue();
}

/** The kinds of AveoOps effect comments on an issue: ['open', 'worse/1/15', …]. */
const effectKinds = (site, key) =>
  site.jira.effectComments(key).map((comment) => comment.effect.effectId.split('/').slice(1).join('/'));

/** L1 as on the site: Catering reports a 12-minute equipment delay at +10 (predicted +9). */
async function firstEscalation(site) {
  await onTimeToTen(site);
  assert.equal(site.jira.escalations().length, 0, 'no escalation while on time');
  await site.reportDelay('CAT', 12, 'EQUIPMENT', 'Truck at stand 9');
  await site.runQueue();
  return site.jira.issue('TURN-41');
}

/** L2 as on the site: a second, 20-minute "Staff not available" report on Catering at +12. */
async function worsen(site) {
  at(site, 12);
  await site.reportDelay('CAT', 20, 'STAFF');
  await site.runQueue();
}

/** L3: Catering starts at +13, its start delay stops applying; the forecast is back on time. */
async function recover(site) {
  at(site, 13);
  await site.start('CAT');
  await site.runQueue();
}

// --- L1 -------------------------------------------------------------------------------------------------

test('L1: the first escalation opens when the predicted delay reaches 5 min, with link, assignee, comment and flag', async (t) => {
  const site = newSite(t);
  const escalation = await firstEscalation(site);

  const page = await site.page();
  assert.equal(page.forecast.delayMin, 9, 'the real forecast engine predicts +9');
  assert.deepEqual(site.jira.escalationKeys(), ['TURN-41'], 'exactly one Delay Escalation, TURN-41 as on the site');
  assert.equal(escalation.assignee, CREW, 'assigned to the turnaround reporter');
  assert.ok(escalation.links.some((link) => link.type === 'Relates' && link.key === TURNAROUND), 'linked to TURN-28');
  assert.deepEqual(effectKinds(site, TURNAROUND), ['e1/turnaroundComment'], 'one "Delay Escalation opened" comment on TURN-28');
  assert.equal(site.jira.issue(TURNAROUND).flagged, true, 'TURN-28 flagged');
  assert.equal(page.escalation.status, 'over');
  assert.equal(page.escalation.escalationKey, 'TURN-41');
  assert.equal(page.escalation.turnaroundFlagged, true);
  assert.deepEqual(site.jira.unhandled, [], 'every REST call was one Jira has');
});

test('L1: exactly at the threshold: +5 opens an escalation, +4 does not', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  // CAT planned 10-19; a start at +18 makes BOA 27-39, PSH 42-45: +5. Reported at +10 for 8 min.
  await site.reportDelay('CAT', 7);
  await site.runQueue();
  assert.equal((await site.page()).forecast.delayMin, 4);
  assert.equal(site.jira.escalations().length, 0, '+4: nothing');
  at(site, 11);
  await site.reportDelay('CAT', 7, 'STAFF');
  await site.runQueue();
  assert.equal((await site.page()).forecast.delayMin, 5);
  assert.equal(site.jira.escalations().length, 1, '+5: escalated');
});

test('L1 (resilience): Jira answers 503 on the create: the queue retries and exactly one escalation exists', async (t) => {
  const site = newSite(t);
  site.jira.faults.push({ match: (request) => request.method === 'POST' && request.path === '/rest/api/3/issue', status: 503, times: 1 });
  await onTimeToTen(site);
  await site.reportDelay('CAT', 12);
  await site.runQueue({ until: Date.now() + 2 * MINUTE });
  assert.ok(site.evaluations.some((evaluation) => evaluation.retried), 'the consumer asked Forge to retry');
  assert.deepEqual(site.jira.escalationKeys(), ['TURN-41']);
  assert.deepEqual(effectKinds(site, TURNAROUND), ['e1/turnaroundComment']);
});

// --- L2 -------------------------------------------------------------------------------------------------

// The 15-minute growth-comment interval (option C, approved 2026-12-11): the
// escalation opened at +10, so the first "delay growing" comment may follow
// at +25 at the earliest; after a growth comment at +25, the next at +40.

/** The first moment a growth comment may follow the +10 escalation. */
const FIRST_GROWTH_AT = 25;
/** A sweep at `minutes` after on-block. */
async function sweepAt(site, minutes) {
  at(site, minutes);
  await site.sweep();
}

test('L2: a worse delay 2 min after the escalation opened is held; ONE comment exactly 15 min after the opening', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  await worsen(site);

  assert.equal((await site.page()).forecast.delayMin, 19, 'the 20-min report replaces the 12-min one: +19');
  assert.deepEqual(site.jira.escalationKeys(), ['TURN-41'], 'still one escalation');
  assert.deepEqual(effectKinds(site, 'TURN-41'), [], 'held: no comment 2 min after the opening');
  assert.equal(site.state().growthCommentHeldUntil, new Date(ON_BLOCK + FIRST_GROWTH_AT * MINUTE).toISOString());
  assert.equal(site.state().notifiedLevel, 5, 'nothing announced yet beyond the opening');

  await sweepAt(site, FIRST_GROWTH_AT - 1 / 60); // 14 min 59 s after the opening
  assert.deepEqual(effectKinds(site, 'TURN-41'), [], 'still held at 14:59');
  await sweepAt(site, FIRST_GROWTH_AT); // exactly 15 min
  assert.deepEqual(effectKinds(site, 'TURN-41'), ['e1/worse/1/15'], 'one comment at 15:00, at level 15 (10 is not back-filled)');
  assert.deepEqual(effectKinds(site, TURNAROUND), ['e1/turnaroundComment'], 'nothing more on TURN-28');
  assert.equal(site.state().notifiedLevel, 15);
  assert.equal(site.state().growthCommentHeldUntil, null);
});

test('L2: repeated sweeps never move the interval; the next comment comes 15 min after the previous one', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  await worsen(site);
  const heldUntil = site.state().growthCommentHeldUntil;
  for (let minute = 13; minute < FIRST_GROWTH_AT; minute += 1) {
    await sweepAt(site, minute); // evaluations that write nothing (or only flags)
    assert.equal(site.state().growthCommentHeldUntil, heldUntil, `+${minute}: the interval did not move`);
  }
  assert.deepEqual(effectKinds(site, 'TURN-41'), []);
  await sweepAt(site, FIRST_GROWTH_AT);
  assert.deepEqual(effectKinds(site, 'TURN-41'), ['e1/worse/1/15']);

  // Catering was expected at +32 and still has not started: from then on the
  // forecast slides with the clock and reaches level 20 by +35, inside the
  // interval that the +25 comment started.
  for (let minute = 26; minute < 40; minute += 1) await sweepAt(site, minute);
  assert.ok((await site.page()).forecast.delayMin >= 20);
  assert.deepEqual(effectKinds(site, 'TURN-41'), ['e1/worse/1/15'], 'one comment per 15 min, whatever the number of sweeps');
  await sweepAt(site, 40);
  assert.equal(effectKinds(site, 'TURN-41').length, 2, 'the next one at +40');
  assert.match(effectKinds(site, 'TURN-41')[1], /^e1\/worse\/1\/(20|25)$/);
});

test('L2: a large jump inside the interval is still held, then announced once at the level reached', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  at(site, 13);
  await site.reportDelay('CAT', 60, 'STAFF', 'No catering crew until the next shift');
  await site.runQueue();
  assert.ok((await site.page()).forecast.delayMin >= 55, 'a big jump');
  await sweepAt(site, 20);
  assert.deepEqual(effectKinds(site, 'TURN-41'), [], 'still held, even for a big jump');
  await sweepAt(site, FIRST_GROWTH_AT);
  const kinds = effectKinds(site, 'TURN-41');
  assert.equal(kinds.length, 1, 'one comment, no back-filled levels');
  assert.match(kinds[0], /^e1\/worse\/1\/(55|60)$/);
});

test('L2: the interval survives a retry: a 503 on the comment is retried and completes the SAME comment', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  await worsen(site);
  at(site, FIRST_GROWTH_AT);
  site.jira.faults.push({ match: (request) => request.method === 'POST' && request.path === '/rest/api/3/issue/TURN-41/comment', status: 503, times: 1 });
  await app.heartbeat.handler();
  await site.runQueue({ until: Date.now() + 2 * MINUTE });
  assert.ok(site.evaluations.some((evaluation) => evaluation.retried), 'the consumer asked Forge to retry');
  assert.deepEqual(effectKinds(site, 'TURN-41'), ['e1/worse/1/15'], 'written once, by the retry');
  assert.equal(site.state().pending.length, 0);
});

test('L2: duplicate queue deliveries of the same evaluation post the comment once', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  await worsen(site);
  at(site, FIRST_GROWTH_AT);
  const event = { body: { turnaroundKey: TURNAROUND, source: 'sweep' } };
  await Promise.all([app.evaluateConsumer.handler(event), app.evaluateConsumer.handler(event)]); // delivered twice at once
  await app.evaluateConsumer.handler(event); // and once more afterwards
  await site.runQueue();
  assert.deepEqual(effectKinds(site, 'TURN-41'), ['e1/worse/1/15']);
});

test('L2: the same report submitted again adds no delay, no comment and no escalation', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  const before = site.mark();
  at(site, 11);
  await site.reportDelay('CAT', 12, 'EQUIPMENT', 'Truck at stand 9'); // duplicate content (Phase 2 test 6)
  await site.runQueue();
  assert.equal(site.jira.issue(site.keyOf.CAT).properties['aveoops-task-ops'].delays.length, 1);
  assert.deepEqual(effectKinds(site, 'TURN-41'), []);
  assert.equal(site.jira.escalations().length, 1);
  assert.deepEqual(site.appWrites(before.requests), []);
});

// --- L3 -------------------------------------------------------------------------------------------------

test('L3: back under 5 min: one "within" comment, AveoOps removes only its own flag, the escalation stays open', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  at(site, 11);
  await site.personEdit(site.keyOf.CLN, { flagged: true }); // a person's flag on Cabin cleaning
  await worsen(site);
  await recover(site);

  const page = await site.page();
  assert.ok(page.forecast.delayMin < 5, `recovered: ${page.forecast.delayMin}`);
  assert.deepEqual(effectKinds(site, 'TURN-41'), ['e1/within/1'], 'recovery is said at once; the held growth comment is never posted');
  assert.equal(site.jira.issue(TURNAROUND).flagged, false, "AveoOps's turnaround flag removed");
  assert.equal(site.jira.issue(site.keyOf.CLN).flagged, true, "the person's flag stays");
  assert.equal(site.jira.issue('TURN-41').statusCategory, 'new', 'the escalation stays open');
  assert.equal(page.escalation.status, 'within');
  assert.equal(page.escalation.escalated, true);
});

test('L3: over the threshold again 1 min after recovering: "over again" and the flag are immediate; growth waits 15 min from it', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  await recover(site); // +13: "within", unflagged
  at(site, 14);
  await site.crew('delay', 'CAT', { minutes: 20, reasonCode: 'EQUIPMENT' }); // Catering running: finish delayed to +34
  await site.runQueue();
  assert.deepEqual(effectKinds(site, 'TURN-41'), ['e1/within/1', 'e1/crossedAgain/2'], '"over again" is not rate-limited');
  assert.equal(site.jira.issue(TURNAROUND).flagged, true, 'flagged again at once (new cycle)');
  at(site, 16);
  await site.crew('delay', 'CAT', { minutes: 40, reasonCode: 'EQUIPMENT' }); // much worse
  await site.runQueue();
  assert.equal(effectKinds(site, 'TURN-41').length, 2, 'growth held: "over again" at +14 started a new interval');
  await sweepAt(site, 29);
  assert.equal(effectKinds(site, 'TURN-41').length, 3, 'announced 15 min after "over again"');
  assert.match(effectKinds(site, 'TURN-41')[2], /^e1\/worse\/2\//);
});

// --- L4 -------------------------------------------------------------------------------------------------

test('L4: a person closes the escalation; crossing 5 min again opens a NEW escalation (episode 2)', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  await recover(site);
  at(site, 14);
  await site.personEdit('TURN-41', { statusCategory: 'done' });
  await site.runQueue();
  assert.equal(site.jira.escalations().length, 1, 'closing alone opens nothing');
  assert.equal(site.state().status, 'closed');

  at(site, 15);
  await site.crew('delay', 'FUE', { minutes: 15, reasonCode: 'EQUIPMENT' }); // FUE running: finish delayed to +30
  await site.runQueue();

  assert.ok((await site.page()).forecast.delayMin >= 5);
  assert.deepEqual(site.jira.escalationKeys(), ['TURN-41', 'TURN-42']);
  const second = site.jira.issue('TURN-42');
  assert.equal(second.properties['aveoops-escalation'].episode, 2);
  assert.equal(site.jira.issue('TURN-41').statusCategory, 'done', 'the closed one is left alone');
  assert.deepEqual(effectKinds(site, TURNAROUND), ['e1/turnaroundComment', 'e2/turnaroundComment'], 'its own TURN-28 comment');
  assert.equal(site.jira.issue(TURNAROUND).flagged, true, 'flagged again in the new episode');
});

test('L4: closed while still over 5 min: the next evaluation opens episode 2 straight away (D2)', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  at(site, 11);
  await site.personEdit('TURN-41', { statusCategory: 'done' });
  await site.runQueue();
  assert.deepEqual(site.jira.escalationKeys(), ['TURN-41', 'TURN-42']);
});

test('L4: a new episode opens at once, even inside the previous interval, and starts its own interval', async (t) => {
  const site = newSite(t);
  await firstEscalation(site); // episode 1 at +10
  at(site, 11);
  await site.personEdit('TURN-41', { statusCategory: 'done' }); // closed while still over: D2
  await site.runQueue();
  assert.deepEqual(site.jira.escalationKeys(), ['TURN-41', 'TURN-42'], 'not delayed by the interval');
  await worsen(site); // +12
  // The close reached AveoOps through the trigger (3 s coalescing delay), so
  // TURN-42 was created at +11:03 and its interval ends at +26:03.
  const createdAt = site.jira.issue('TURN-42').created;
  assert.equal(createdAt, ON_BLOCK + 11 * MINUTE + 3000);
  assert.deepEqual(effectKinds(site, 'TURN-42'), [], "held: 15 min from episode 2's creation");
  assert.equal(site.state().growthCommentHeldUntil, new Date(createdAt + 15 * MINUTE).toISOString());
  await sweepAt(site, 26); // 14 min 57 s after the creation
  assert.deepEqual(effectKinds(site, 'TURN-42'), []);
  await sweepAt(site, 26 + 3 / 60);
  assert.deepEqual(effectKinds(site, 'TURN-42'), ['e2/worse/1/15'], 'exactly 15 min after its creation');
  assert.deepEqual(effectKinds(site, 'TURN-41'), [], 'the closed episode gets nothing');
});

// --- L5 -------------------------------------------------------------------------------------------------

/** WAT (planned +2) is never started; everything else follows the plan to +4. */
async function lateWater(site) {
  at(site, 0);
  await site.start('CHK');
  at(site, 2);
  await site.complete('CHK');
  await site.start('BRG');
  await site.start('UNL');
  at(site, 4);
  await site.complete('BRG');
  await site.start('DEB');
  await site.runQueue();
}

test('L5: a task not started 5 min after its planned start is flagged by the sweep, shown, and unflagged once started', async (t) => {
  const site = newSite(t);
  await lateWater(site);
  const water = site.keyOf.WAT;

  await site.advance(1); // sweep at +5: WAT is 3 min late, not yet
  assert.equal(site.jira.issue(water).flagged, false);
  await site.advance(5); // sweep at +10: 8 min late
  assert.deepEqual(site.jira.flaggedKeys(), [water], 'only Water is flagged');
  assert.equal(site.jira.issue(water).properties['aveoops-flag'].owner, 'aveoops', 'with the AveoOps marker');

  const page = await site.page();
  assert.ok(page.tasks.find((task) => task.key === water).flags.includes('flaggedByAveoOps'), 'the page shows it');
  const panel = await app.taskActions.getTaskContext(water);
  assert.ok(panel.aveoOpsFlag, 'the ramp panel shows "Flagged by AveoOps"');

  at(site, 11);
  await site.start('WAT');
  await site.runQueue();
  assert.equal(site.jira.issue(water).flagged, false, 'unflagged on the next evaluation');
});

// --- L6 -------------------------------------------------------------------------------------------------

test('L6: a flag set by a person is never removed or rewritten by AveoOps (late start, start, completion)', async (t) => {
  const site = newSite(t);
  const water = site.keyOf.WAT;
  at(site, 1);
  await site.personEdit(water, { flagged: true });
  await lateWater(site);
  await site.advance(6); // WAT late at the +10 sweep, but already flagged by a person
  at(site, 11);
  await site.start('WAT');
  at(site, 19);
  await site.complete('WAT');
  await site.runQueue();
  assert.equal(site.jira.issue(water).flagged, true);
  const touched = site.appWrites().filter((request) => request.path.includes(`/issue/${water}`));
  assert.deepEqual(touched, [], 'AveoOps never wrote to the hand-flagged work item');
});

test("L6: a person removes AveoOps's turnaround flag: not flagged again in that episode", async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  at(site, 11);
  await site.personEdit(TURNAROUND, { flagged: false });
  await site.runQueue();
  await worsen(site);
  await sweepAt(site, FIRST_GROWTH_AT);
  assert.equal(site.jira.issue(TURNAROUND).flagged, false);
  assert.deepEqual(effectKinds(site, 'TURN-41'), ['e1/worse/1/15'], 'escalation comments carry on');
});

// --- L7 -------------------------------------------------------------------------------------------------

test('L7: a task moved on the Jira board reaches the forecast, and open pages are told to reload', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const before = await site.revision();
  const catering = site.keyOf.CAT;

  at(site, 11);
  await site.personEdit(catering, { statusCategory: 'indeterminate' }); // dragged to In Progress
  await site.runQueue({ until: Date.now() + 5000 });

  assert.ok(site.evaluations.some((evaluation) => evaluation.source === 'trigger'), 'the trigger queued an evaluation');
  assert.notEqual(await site.revision(), before, 'the change token moved, so open pages reload (within one poll)');
  const row = (await site.page()).tasks.find((task) => task.key === catering);
  assert.equal(row.state, 'inProgress');
});

test('L7: a delay caused only by board moves (no AveoOps action) still escalates', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  at(site, 22);
  // Catering never started; the board shows Boarding still waiting at +22: the forecast slips by itself.
  await site.personEdit(site.keyOf.FUE, { statusCategory: 'done' });
  await site.runQueue({ until: Date.now() + 5000 });
  assert.ok((await site.page()).forecast.delayMin >= 5);
  assert.deepEqual(site.jira.escalationKeys(), ['TURN-41']);
});

// --- L8 -------------------------------------------------------------------------------------------------

test('L8: the ~40 events of creating a turnaround become ONE queued evaluation', async (t) => {
  const site = newSite(t);
  site.creationBurst();
  const events = site.jira.events.length;
  await site.deliverEvents();
  assert.ok(events >= 38, `burst of ${events} events`);
  assert.equal(site.triggerRuns, events, 'every event reached the trigger');
  assert.equal(forge.pushed.length, 1, 'one queue push');
  await site.runQueue({ until: Date.now() + 5000 });
  assert.equal(site.evaluations.length, 1, 'one evaluation');
  assert.match(site.logText(), /already queued/);
});

test('L8: four crew actions within 30 s queue one evaluation', async (t) => {
  const site = newSite(t);
  at(site, 2);
  await site.start('CHK');
  for (const code of ['BRG', 'UNL', 'WAT']) await site.start(code);
  assert.equal(forge.pushed.length, 1);
});

// --- L9 -------------------------------------------------------------------------------------------------

test("L9: even if Jira sent AveoOps's own edits back (ignoreSelf off), L1 to L4 settle without a loop", async (t) => {
  const site = newSite(t);
  site.ignoreSelf = false; // worst case for B1
  await firstEscalation(site);
  await worsen(site);
  await recover(site);
  at(site, 14);
  await site.personEdit('TURN-41', { statusCategory: 'done' });
  at(site, 15);
  await site.crew('delay', 'FUE', { minutes: 15, reasonCode: 'EQUIPMENT' });
  await site.runQueue();

  assert.ok(site.evaluations.length <= 15, `${site.evaluations.length} evaluations in total`);
  assert.match(site.evaluations.at(-1).line, /writes 0/, 'the last evaluation wrote nothing');
  assert.equal(forge.queue.length, 0, 'nothing left queued');
  assert.deepEqual(site.jira.escalationKeys(), ['TURN-41', 'TURN-42']);
  assert.deepEqual(effectKinds(site, 'TURN-41'), ['e1/within/1'], 'the growth comment was held, then recovery made it unnecessary');
});

test('L9: repeated sweeps of an unchanged turnaround evaluate but write nothing', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  const before = site.mark();
  for (let i = 0; i < 4; i += 1) {
    site.setTime(Date.now() + MINUTE);
    await site.sweep();
  }
  const evaluations = site.evaluations.slice(before.evaluations);
  assert.equal(evaluations.length, 4, 'one evaluation per sweep while active');
  assert.ok(evaluations.every((evaluation) => /writes 0/.test(evaluation.line)), evaluations.map((e) => e.line).join('\n'));
  assert.deepEqual(site.appWrites(before.requests), []);
});

test('L9: once a turnaround is past its active window, the sweep stops queueing it', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  at(site, 40 + 3 * 60 + 1); // 3 h after scheduled off-block
  // At most one last run, to settle what L1 wrote (reason "attention", not "active")…
  await site.sweep();
  const queuedLines = site.logs.filter((entry) => entry.text.startsWith('Sweep queued'));
  assert.ok(queuedLines.every((entry) => /\(attention\)/.test(entry.text)), queuedLines.map((entry) => entry.text).join('\n'));
  // …then nothing more, ever.
  const before = site.mark();
  await site.advance(30);
  assert.equal(site.evaluations.length, before.evaluations);
  assert.deepEqual(site.appWrites(before.requests), []);
});

test('L9: an abandoned escalated turnaround: no comments after the active window, then the sweep stops for good', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  await worsen(site);
  at(site, 40 + 3 * 60); // the end of the active window (3 h after scheduled off-block)
  await site.runQueue();
  const atWindowEnd = site.jira.appComments('TURN-41').length;

  await site.advance(60);
  assert.equal(site.jira.appComments('TURN-41').length, atWindowEnd, 'no "delay growing" comments on a stale turnaround');
  const before = site.mark();
  await site.advance(120);
  assert.equal(site.evaluations.length, before.evaluations, 'no evaluations at all once settled');
  assert.deepEqual(site.appWrites(before.requests), []);
  assert.equal(site.jira.issue('TURN-41').statusCategory, 'new', 'the escalation itself is left for a person to close');
});

// --- L10 ------------------------------------------------------------------------------------------------

test('L10: what-if on the escalated turnaround writes nothing to Jira, KVS or the queue', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  const before = site.mark();
  const jiraBefore = JSON.stringify([...site.jira.issues.values()]);

  const simulated = await app.service.getTurnaroundWhatIf(TURNAROUND, new Date(Date.now() + 25 * MINUTE).toISOString());

  assert.equal(simulated.simulation.saved, false);
  assert.ok(simulated.forecast.delayMin > 9, 'the simulation sees the delay grow');
  const requests = forge.requests.slice(before.requests);
  assert.ok(requests.every((request) => request.identity === 'user' && (request.method === 'GET' || request.path.endsWith('/search/jql'))), 'reads only, as the user');
  assert.equal(forge.kvWrites.length, before.kvWrites, 'no KVS write (not even the forecast cache)');
  assert.equal(forge.pushed.length, before.pushed, 'no evaluation queued');
  assert.equal(JSON.stringify([...site.jira.issues.values()]), jiraBefore, 'Jira unchanged');
});

// --- L11 ------------------------------------------------------------------------------------------------

test('L11: what Jira shows: the escalation\'s type, summary, description, label, link both ways, comments and JQL', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  await worsen(site);
  const escalation = site.jira.issue('TURN-41');

  assert.equal(escalation.type, 'Delay Escalation');
  assert.match(escalation.summary, /AI505/);
  assert.match(escalation.summary, /VT-ABC/);
  assert.match(escalation.summary, /TURN-28/);
  assert.ok(escalation.summary.length <= 255);
  assert.ok(escalation.labels.includes('aveoops'));
  assert.equal(escalation.description?.type, 'doc', 'an ADF description');
  assert.match(JSON.stringify(escalation.description), /Catering/, 'the cause is named');
  assert.equal(escalation.properties['aveoops-escalation'].turnaroundKey, TURNAROUND);

  // TURN-28 as Jira serves it: the link is visible from the turnaround too.
  const parent = site.jira.serialize(site.jira.issue(TURNAROUND));
  assert.ok(parent.fields.issuelinks.some((link) => link.inwardIssue?.key === 'TURN-41' && link.type.name === 'Relates'));
  assert.ok(parent.fields[FLAGGED_FIELD]?.length > 0, 'Flagged = Impediment');
  assert.match(JSON.stringify(site.jira.appComments(TURNAROUND)[0].body), /TURN-41/, 'the TURN-28 comment names TURN-41');
  assert.ok(site.jira.appComments('TURN-41').every((comment) => comment.body?.type === 'doc'));

  // JQL: issuetype = "Delay Escalation" / Flagged is not EMPTY.
  assert.deepEqual(site.jira.escalationKeys(), ['TURN-41']);
  assert.deepEqual(site.jira.flaggedKeys(), [TURNAROUND]);
});

test('L11 (request contract): the escalation is created in ONE request with link, assignee and proof; the flag in ONE edit', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  const creates = forge.requests.filter((request) => request.method === 'POST' && request.path === '/rest/api/3/issue');
  assert.equal(creates.length, 1);
  const body = creates[0].body;
  assert.equal(creates[0].identity, 'app');
  assert.equal(body.fields.assignee.accountId, CREW);
  assert.deepEqual(body.update.issuelinks[0].add.type, { name: 'Relates' });
  assert.equal(body.properties[0].key, 'aveoops-escalation');
  assert.equal(forge.requests.filter((request) => request.path === '/rest/api/3/issueLink').length, 0, 'no separate link call');

  const flagEdit = forge.requests.find((request) => request.method === 'PUT' && request.path === `/rest/api/3/issue/${TURNAROUND}`);
  assert.deepEqual(flagEdit.body.fields[FLAGGED_FIELD], [{ value: 'Impediment' }]);
  assert.equal(flagEdit.body.properties[0].key, 'aveoops-flag');
  assert.doesNotMatch(site.logText(), /stepwise|retrying without/);
});

test('L11 (fallback): reporter cannot be assigned: created unassigned (the description says so), still linked', async (t) => {
  const site = newSite(t);
  site.jira.options.unassignable.add(CREW);
  const escalation = await firstEscalation(site);
  assert.equal(escalation.assignee, null);
  assert.match(JSON.stringify(escalation.description), /unassigned|not be assigned|could not/i);
  assert.ok(escalation.links.some((link) => link.key === TURNAROUND));
  assert.match(site.logText(), /refused assignee; retrying without/);
  assert.equal(site.jira.escalations().length, 1);
});

test('L11 (fallback): links not allowed on the create screen: created, then linked by a second call', async (t) => {
  const site = newSite(t);
  site.jira.options.notOnCreateScreen.add('issuelinks');
  const escalation = await firstEscalation(site);
  assert.ok(escalation.links.some((link) => link.key === TURNAROUND));
  assert.equal(forge.requests.filter((request) => request.path === '/rest/api/3/issueLink').length, 1);
  assert.equal(site.jira.escalations().length, 1);
});

test('L11 (fallback B8): Jira ignores properties on an edit: AveoOps switches to the stepwise mode once and stays correct', async (t) => {
  const site = newSite(t);
  site.jira.options.editAppliesProperties = false;
  await firstEscalation(site);
  assert.equal(site.jira.issue(TURNAROUND).flagged, true);
  assert.equal(site.jira.issue(TURNAROUND).properties['aveoops-flag']?.flagged, true, 'the marker was written on its own');
  assert.equal((await app.ports.loadSiteConfig()).flagWriteMode, 'stepwise');
  assert.equal((site.logText().match(/switching to the stepwise mode/g) ?? []).length, 1);
  await worsen(site);
  await recover(site);
  assert.equal(site.jira.issue(TURNAROUND).flagged, false, 'unflag works in stepwise mode');
});

test('L11 (fallback): no Flagged field on the site: escalations still work, no flag writes', async (t) => {
  const site = newSite(t);
  site.jira.options.hasFlaggedField = false;
  await firstEscalation(site);
  assert.deepEqual(site.jira.escalationKeys(), ['TURN-41']);
  assert.equal(forge.requests.filter((request) => request.method === 'PUT' && request.path === `/rest/api/3/issue/${TURNAROUND}`).length, 0);
  const problems = (await site.page()).escalation.problems;
  assert.ok(problems.some((problem) => /no "Flagged" field/.test(problem.message)), 'the page banner explains why nothing is flagged');
});

test('L11 (fallback B9): comments cannot be deleted: nothing breaks on a normal run', async (t) => {
  const site = newSite(t);
  site.jira.options.canDeleteComments = false;
  await firstEscalation(site);
  await worsen(site);
  await sweepAt(site, FIRST_GROWTH_AT);
  assert.deepEqual(effectKinds(site, 'TURN-41'), ['e1/worse/1/15']);
});

// --- L12 ------------------------------------------------------------------------------------------------

test('L12: readiness markers: the trigger records selfGenerated, the sweep records { queued, error: null }', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  await site.sweep();
  const trigger = forge.kv.get('readiness:marker:work-item-trigger')?.value;
  const heartbeat = forge.kv.get('readiness:marker:scheduled-trigger')?.value;
  assert.equal(trigger.eventType, 'avi:jira:updated:issue');
  assert.equal(trigger.selfGenerated, false);
  assert.deepEqual(heartbeat.sweep, { queued: 1, error: null });
  assert.equal(heartbeat.runCount, 1);
});

test('L12: Phase 2 crew actions through the real resolvers: Start, Complete, Report delay and duplicate protection', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  const catering = site.keyOf.CAT;
  await site.reportDelay('CAT', 12, 'EQUIPMENT', 'Truck at stand 9');
  await site.reportDelay('CAT', 12, 'EQUIPMENT', '  truck AT stand 9 ');
  const crewComments = site.jira.issue(catering).comments.filter((comment) => comment.author === CREW && comment.properties['aveoops-delay']);
  assert.equal(crewComments.length, 1, 'the duplicate report adds no second comment');
  const ops = site.jira.issue(catering).properties['aveoops-task-ops'];
  assert.equal(ops.delays.length, 1);
  assert.equal(site.jira.issue(site.keyOf.DEB).statusCategory, 'done');
  assert.ok(site.jira.issue(site.keyOf.CHK).properties['aveoops-task-ops'].actualStart);
});

test('L12: the turnaround list shows the Escalated state and the cached forecast', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  const list = await app.service.listTurnarounds();
  const item = list.items.find((entry) => entry.key === TURNAROUND);
  assert.ok(item, 'TURN-28 is listed');
  assert.equal(item.escalation?.escalated, true);
});

test('L12: a stale turnaround (like TURN-15: 3 h past off-block) is never escalated or flagged', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  at(site, 40 + 3 * 60 + 5);
  await app.evaluateConsumer.handler({ body: { turnaroundKey: TURNAROUND, source: 'test' } });
  assert.ok((await site.page()).forecast.delayMin >= 5, 'hugely late by now');
  assert.equal(site.jira.escalations().length, 0);
  assert.deepEqual(site.jira.flaggedKeys(), []);
});

test('L12: the app never calls an endpoint the fake Jira does not know, and never writes as the user in the background', async (t) => {
  const site = newSite(t);
  await firstEscalation(site);
  await worsen(site);
  await recover(site);
  await site.advance(10);
  assert.deepEqual(site.jira.unhandled, []);
  const backgroundAsUser = forge.requests.filter((request) => request.identity === 'user' && request.method !== 'GET' && /comment|flag|issueLink/.test(request.path) && request.body?.properties?.[0]?.key === 'aveoops-effect');
  assert.deepEqual(backgroundAsUser, []);
  assert.ok(!JSON.stringify(forge.requests).includes(APP + ':'), 'no credentials in requests');
});
