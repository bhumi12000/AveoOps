/**
 * Phase 3, M2: effects exactly once (src/escalation/effects.js, evaluate.js).
 *
 * docs/PHASE3_ARCHITECTURE.md §10.1.1 (X1 to X14, fault injection) and
 * §10.1.3 (X15 to X23, duplicate settling), plus idempotency (I5). Each test
 * runs the real evaluation against the fake Jira and KVS in
 * tests/helpers/escalationHarness.mjs, crashes or fails it at a named point,
 * runs it again, and checks the invariants of §5.2.7.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeWorld, Scheduler, T, at } from './helpers/escalationHarness.mjs';
import { selectForSweep } from '../src/escalation/sweep.js';
import { coalescedPush } from '../src/escalation/trigger.js';
import { SETTLE_AFTER_MS } from '../src/escalation/ledger.js';
import { GROWTH_COMMENT_INTERVAL_MIN } from '../src/escalation/rules.js';

const OPEN = `${T}/e1/open`;
const TC = `${T}/e1/turnaroundComment`;
const fx = (effectId) => `fx:${effectId.replaceAll('/', ':')}`;
const count = (world, name) => world.calls.filter((call) => call === name).length;

/** I1 and I2 at rest: one live escalation per episode, each comment effect exactly once. */
function assertConverged(world, { escalations = 1, comments = {} } = {}) {
  assert.equal(world.liveEscalations().length, escalations, 'live escalations');
  const byEffect = world.commentsByEffect();
  for (const [effectId, n] of Object.entries(byEffect)) assert.equal(n, 1, `${effectId} exists once`);
  for (const [effectId, n] of Object.entries(comments)) assert.equal(byEffect[effectId] ?? 0, n, effectId);
}

/** A world with episode 1 open at +12 and everything settled. */
/**
 * Episode 1 open and settled, and the 15-minute growth-comment interval
 * since its creation over, so the next worse delay is announced at once.
 */
async function escalatedWorld() {
  const world = new FakeWorld();
  world.setDelay(12);
  await world.evaluate();
  await world.settle(1);
  world.advance(GROWTH_COMMENT_INTERVAL_MIN);
  return world;
}

// --- Idempotency (I5) ------------------------------------------------------------------------

test('I5: a second run with nothing changed writes nothing; settled effects need no reads', async () => {
  const world = await escalatedWorld();
  assertConverged(world, { comments: { [TC]: 1 } });
  const from = world.calls.length;
  const result = await world.evaluate();
  assert.equal(result.writes, 0);
  assert.equal(world.jiraWritesSince(from), 0);
  assert.equal(world.calls.slice(from).filter((call) => call === 'listAppComments').length, 0, 'no comment reads once settled');
  // A redelivered queue event and a duplicated sweep are just more runs.
  await world.evaluate('sweep');
  await world.evaluate('sweep');
  assert.equal(world.jiraWritesSince(from), 0);
});

// --- §10.1.1 Fault injection -----------------------------------------------------------------

test('X1: crash after the intent, before creating the escalation: the retry creates exactly one', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  world.inject({ op: 'createEscalation', kind: 'crash' });
  assert.ok((await world.evaluate()).crashed);
  assert.equal(world.ledger(OPEN).status, 'intended');
  assert.equal(world.liveEscalations().length, 0);
  world.advance(3); // the crashed run's lease expires
  await world.evaluate();
  assertConverged(world, { comments: { [TC]: 1 } });
  const escalation = world.liveEscalations()[0];
  assert.deepEqual(escalation.links, [T]);
  assert.equal(escalation.properties['aveoops-escalation'].effectId, OPEN);
  assert.equal(world.ledger(OPEN).status, 'written');
  await world.settle(1);
  assert.equal(world.ledger(OPEN).status, 'settled');
});

test('X2: crash before each comment write: each comment is posted exactly once on the retry', async () => {
  // Turnaround comment.
  const first = new FakeWorld();
  first.setDelay(12);
  first.inject({ op: 'addComment', kind: 'crash' });
  assert.ok((await first.evaluate()).crashed);
  await first.settle(2);
  assertConverged(first, { comments: { [TC]: 1 } });

  // worse/1/10 and within/1.
  const world = new FakeWorld();
  world.setDelay(7);
  await world.evaluate();
  await world.settle(1);
  world.advance(GROWTH_COMMENT_INTERVAL_MIN);
  world.setDelay(11);
  world.inject({ op: 'addComment', kind: 'crash' });
  assert.ok((await world.evaluate()).crashed);
  await world.settle(2);
  assertConverged(world, { comments: { [`${T}/e1/worse/1/10`]: 1 } });
  world.setDelay(1);
  world.inject({ op: 'addComment', kind: 'crash' });
  assert.ok((await world.evaluate()).crashed);
  await world.settle(2);
  assertConverged(world, { comments: { [`${T}/e1/within/1`]: 1 } });
});

test('X3: crash after the Jira write, before `written` is recorded: the retry finds the proof, zero extra writes', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  world.inject({ op: 'kv.set', kind: 'crash', match: (key, value) => key === fx(OPEN) && value?.status === 'written' });
  assert.ok((await world.evaluate()).crashed);
  assert.equal(world.liveEscalations().length, 1);
  assert.equal(world.ledger(OPEN).status, 'intended');
  world.advance(3);
  await world.evaluate();
  assert.equal(count(world, 'createEscalation'), 1);
  assert.equal(world.ledger(OPEN).status, 'settled', 'found proof older than the window');
  assertConverged(world, { comments: { [TC]: 1 } });
});

test('X4: unknown outcome (create timed out but happened): the retry searches first, no second create', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  world.inject({ op: 'createEscalation', when: 'after', kind: 'unknown' });
  const first = await world.evaluate();
  assert.equal(first.retryable, true);
  assert.equal(world.ledger(OPEN).status, 'intended');
  world.advance(1);
  await world.evaluate();
  assert.equal(count(world, 'createEscalation'), 1);
  assertConverged(world, { comments: { [TC]: 1 } });
});

test('X5: 503 then success: exactly one escalation; the failed run asks for a retry', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  world.inject({ op: 'createEscalation', kind: 'fail', status: 503 });
  const first = await world.evaluate();
  assert.equal(first.retryable, true);
  assert.equal(world.liveEscalations().length, 0);
  world.advance(1);
  await world.evaluate();
  assertConverged(world, { comments: { [TC]: 1 } });
});

test('X6: 429 four times, then success at the sweep: created once, the intent survives', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  world.inject({ op: 'createEscalation', kind: 'fail', status: 429, times: 4 });
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    assert.equal((await world.evaluate()).retryable, true);
    assert.equal(world.ledger(OPEN).status, 'intended');
    assert.equal(world.ledger(OPEN).attempts, attempt);
    world.advance(1);
  }
  // Retries exhausted; the state asks the sweep for attention.
  assert.ok(selectForSweep({ states: [{ key: T, value: world.state() }], now: world.now }).keys.includes(T));
  await world.evaluate('sweep');
  assertConverged(world, { comments: { [TC]: 1 } });
  assert.equal(count(world, 'createEscalation'), 5);
});

test('X7: 403 on create: intent kept with lastError, shown as a problem, no blind retry; fixed permission recovers once', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  world.inject({ op: 'createEscalation', kind: 'fail', status: 403, times: 2 });
  const first = await world.evaluate();
  assert.equal(first.retryable, false, 'a refusal is not retried by the queue');
  assert.equal(world.ledger(OPEN).lastError.status, 403);
  const problem = world.state().problems.find((entry) => entry.scope === OPEN);
  assert.equal(problem.transient, false);
  // The turnaround comment waits for the escalation; nothing is posted without it.
  assert.equal(world.commentsByEffect()[TC] ?? 0, 0);
  world.advance(5);
  await world.evaluate('sweep'); // still refused
  world.advance(5);
  await world.evaluate('sweep'); // permission fixed
  assertConverged(world, { comments: { [TC]: 1 } });
  assert.equal(count(world, 'createEscalation'), 3, 'one attempt per evaluation, each behind a proof search');
});

test('X8: latched intent, then recovery before the retry succeeds: still created, then "back within"', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  world.inject({ op: 'createEscalation', kind: 'fail', status: 503 });
  await world.evaluate();
  assert.equal(world.ledger(OPEN).latched, true);
  world.setDelay(2); // recovered before Jira accepted the escalation
  world.advance(1);
  await world.evaluate();
  await world.settle(1);
  assertConverged(world, { comments: { [TC]: 1, [`${T}/e1/within/1`]: 1 } });
  assert.equal(world.state().status, 'within');
  assert.equal(world.flagOf(T).flagged, false, 'not flagged while within the threshold');
});

test('X9: two concurrent runs with the lease: one evaluates, the other leaves `dirty:`; one more round runs', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  world.scheduler = new Scheduler(7);
  const results = [];
  await world.scheduler.run([async () => results.push(await world.evaluate('a')), async () => results.push(await world.evaluate('b'))]);
  world.scheduler = null;
  const busy = results.filter((result) => result.outcome === 'busy');
  const ran = results.filter((result) => result.outcome === 'evaluated');
  assert.equal(busy.length + ran.length, 2);
  assert.ok(ran.length >= 1);
  if (busy.length === 1) assert.ok(ran[0].rounds >= 1);
  await world.settle(1);
  assertConverged(world, { comments: { [TC]: 1 } });
  assert.equal(count(world, 'createEscalation'), 1);
});

test('X9b: a live lease held by another run: this run only marks `dirty:`', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  world.kvStore.set(`lease:${T}`, { owner: 'other', until: world.now + 60_000 });
  const result = await world.evaluate();
  assert.equal(result.outcome, 'busy');
  assert.ok(world.kvStore.get(`dirty:${T}`));
  assert.equal(count(world, 'readTurnaround'), 0);
});

test('X10: two runs with a broken lease, in 150 seeded interleavings: I1 to I4 hold at rest', async () => {
  for (let seed = 1; seed <= 150; seed += 1) {
    const world = new FakeWorld();
    world.setDelay(12);
    world.scheduler = new Scheduler(seed);
    const errors = await world.scheduler.run([() => world.evaluateUnleased('a'), () => world.evaluateUnleased('b')]);
    world.scheduler = null;
    assert.deepEqual(errors, [], `seed ${seed}`);
    await world.settle(2);
    const live = world.liveEscalations();
    assert.equal(live.length, 1, `seed ${seed}: one live escalation`);
    const all = [...world.liveEscalations(), ...world.duplicateEscalations()];
    assert.equal(live[0].id, String(Math.min(...all.map((issue) => Number(issue.id)))), `seed ${seed}: the lowest id survives`);
    for (const duplicate of world.duplicateEscalations()) assert.equal(duplicate.statusCategory, 'done');
    assertConverged(world, { comments: { [TC]: 1 } });
    assert.equal(world.state().escalationKey, live[0].key);
    const flag = world.flagOf(T);
    assert.equal(flag.flagged, true);
    assert.equal(flag.marker.flagged, true, `seed ${seed}: field and marker agree`);
  }
});

test('X10b: a worse comment raced by two runs (broken lease), 100 interleavings: exactly one survives', async () => {
  for (let seed = 1; seed <= 100; seed += 1) {
    const world = await escalatedWorld();
    world.setDelay(16);
    world.scheduler = new Scheduler(seed);
    await world.scheduler.run([() => world.evaluateUnleased('a'), () => world.evaluateUnleased('b')]);
    world.scheduler = null;
    await world.settle(2);
    assertConverged(world, { comments: { [TC]: 1, [`${T}/e1/worse/1/15`]: 1 } });
    assert.equal(world.ledger(`${T}/e1/worse/1/15`).status, 'settled');
  }
});

test('X11: the holder crashes mid-run: the sweep queues it, the next run takes over and completes', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  world.inject({ op: 'addComment', kind: 'crash' });
  assert.ok((await world.evaluate()).crashed);
  assert.equal(world.liveEscalations().length, 1);
  // Before the lease expires another event finds it held.
  world.advance(1);
  assert.equal((await world.evaluate('trigger')).outcome, 'busy');
  world.advance(2);
  const swept = selectForSweep({
    leases: [{ key: T, value: world.kvStore.get(`lease:${T}`) }],
    notes: [{ key: T, value: world.kvStore.get(`dirty:${T}`) }],
    now: world.now,
  });
  assert.ok(swept.keys.includes(T));
  await world.evaluate('sweep');
  assertConverged(world, { comments: { [TC]: 1 } });
});

test('X12: `esc:` deleted or corrupt: rebuilt from Jira, no duplicate escalation or comment', async () => {
  const world = await escalatedWorld();
  world.setDelay(16);
  world.advance(1);
  await world.evaluate();
  await world.settle(1);
  for (const damage of [() => world.kvStore.delete(`esc:${T}`), () => world.kvStore.set(`esc:${T}`, { version: 99, junk: true })]) {
    damage();
    const from = world.calls.length;
    const result = await world.evaluate();
    assert.equal(result.results[0].rebuilt, true);
    assert.equal(world.jiraWritesSince(from), 0);
    assertConverged(world, { comments: { [TC]: 1, [`${T}/e1/worse/1/15`]: 1 } });
    assert.equal(world.state().notifiedLevel, 15, 'the level notified is read back from Jira');
    assert.equal(world.state().escalationKey, world.liveEscalations()[0].key);
  }
});

test('X12b: `esc:` AND the ledger lost: still no duplicates (Jira is the source of truth)', async () => {
  const world = await escalatedWorld();
  for (const key of [...world.kvStore.keys()]) world.kvStore.delete(key);
  const from = world.calls.length;
  await world.evaluate();
  await world.evaluate();
  assert.equal(world.jiraWritesSince(from), 0);
  assertConverged(world, { comments: { [TC]: 1 } });
});

test('X13: stale `pending:` (crash after writing it, before the push): the next event pushes after 30 s; the sweep queues it', async () => {
  const kvStore = new Map();
  const kv = { get: async (key) => kvStore.get(key), set: async (key, value) => kvStore.set(key, value) };
  const now = Date.parse(at(0));
  await assert.rejects(
    coalescedPush({ kv, turnaroundKey: T, source: 'trigger', now, push: async () => { throw new Error('crash before push'); } }),
  );
  let pushes = 0;
  const push = async () => { pushes += 1; };
  assert.equal(await coalescedPush({ kv, turnaroundKey: T, source: 'trigger', now: now + 10_000, push }), false, 'fresh note: assumed queued');
  assert.equal(await coalescedPush({ kv, turnaroundKey: T, source: 'trigger', now: now + 31_000, push }), true, 'stale note: pushed');
  assert.equal(pushes, 1);
  const swept = selectForSweep({ notes: [{ key: T, value: { at: at(0) } }], now: now + 31_000 });
  assert.equal(swept.reasons[T], 'staleNote');
});

test('X14: proof is searched by key only: JQL is never used', async () => {
  const world = await escalatedWorld();
  world.setDelay(16);
  await world.evaluate();
  world.kvStore.delete(`esc:${T}`);
  await world.evaluate();
  assert.equal(world.jqlCalls, 0);
});

// --- §10.1.3 Duplicate settling --------------------------------------------------------------

/** Episode open and settled, then `worse/1/15` written by run A (recorded, not settled yet). */
async function worseWrittenByA() {
  const world = await escalatedWorld();
  world.setDelay(16);
  world.advance(1);
  await world.evaluate();
  const effectId = `${T}/e1/worse/1/15`;
  assert.equal(world.ledger(effectId).status, 'written');
  return { world, effectId, escalationKey: world.liveEscalations()[0].key };
}

/** Run B's comment: B searched before A's comment existed, posted, and crashed before verifying. */
function racerComment(world, escalationKey, effectId, id) {
  const comment = { id: String(id ?? world.nextCommentId++), author: 'app', body: {}, property: { effectId, turnaroundKey: T }, created: new Date(world.now).toISOString() };
  world.issue(escalationKey).comments.push(comment);
  return comment;
}

test('X15: the review case: A wrote and recorded c1; B posted c2 and crashed: c2 is removed, A\'s `written` did not stop it', async () => {
  const { world, effectId, escalationKey } = await worseWrittenByA();
  const c1 = world.ledger(effectId).ref;
  racerComment(world, escalationKey, effectId);
  assert.equal(world.commentsByEffect()[effectId], 2);
  world.advance(3); // after the window
  await world.evaluate('sweep');
  assert.equal(world.commentsByEffect()[effectId], 1);
  assert.equal(world.ledger(effectId).status, 'settled');
  assert.equal(world.ledger(effectId).ref, c1);
});

test('X16: B\'s comment has the LOWER id: it survives, A\'s is deleted, `ref` moves to it', async () => {
  const { world, effectId, escalationKey } = await worseWrittenByA();
  const c1 = world.ledger(effectId).ref;
  const c2 = racerComment(world, escalationKey, effectId, Number(c1) - 50);
  world.advance(3);
  await world.evaluate('sweep');
  assert.equal(world.commentsByEffect()[effectId], 1);
  assert.equal(world.ledger(effectId).ref, c2.id);
  assert.equal(world.findComment(c1).deleted, true);
});

test('X17: the same race for the escalation: the later one is labelled, closed and commented; esc points to the lowest', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  await world.evaluate();
  const first = world.liveEscalations()[0];
  // B's duplicate, created by a run that searched before `first` existed, then crashed.
  const id = String(world.nextIssueId++);
  world.addIssue({ key: `TURN-${id}`, id, type: 'Delay Escalation', links: [T], labels: ['aveoops'], properties: { 'aveoops-escalation': structuredClone(first.properties['aveoops-escalation']) } });
  world.advance(1);
  await world.evaluate();
  const duplicate = world.issue(`TURN-${id}`);
  assert.ok(duplicate.labels.includes('aveoops-duplicate'));
  assert.equal(duplicate.statusCategory, 'done');
  assert.equal(duplicate.duplicateOf, first.key);
  assert.equal(world.state().escalationKey, first.key);
  assertConverged(world, { comments: { [TC]: 1 } });
  // Idempotent: nothing more on the next runs.
  const from = world.calls.length;
  await world.settle(1);
  assert.equal(world.jiraWritesSince(from), 0);
});

test('X18: two reconcilers delete the same duplicate: one gets 404, treated as success', async () => {
  const { world, effectId, escalationKey } = await worseWrittenByA();
  racerComment(world, escalationKey, effectId);
  world.inject({ op: 'deleteComment', kind: 'fail', status: 404 });
  world.advance(3);
  const result = await world.evaluate('sweep');
  assert.deepEqual(result.results[0].problems, []);
  assert.equal(world.ledger(effectId).status, 'settled');
});

test('X19: settling window: reconciled on every run before writtenAt + 150 s; after it, settled and never read again', async () => {
  const { world, effectId } = await worseWrittenByA();
  const writtenAt = Date.parse(world.ledger(effectId).writtenAt);
  world.now = writtenAt + 60_000;
  let from = world.calls.length;
  await world.evaluate();
  assert.ok(world.calls.slice(from).includes('listAppComments'), 'read while unsettled');
  assert.equal(world.ledger(effectId).status, 'written');
  world.now = writtenAt + SETTLE_AFTER_MS + 1;
  await world.evaluate();
  assert.equal(world.ledger(effectId).status, 'settled');
  from = world.calls.length;
  await world.evaluate();
  assert.equal(world.calls.slice(from).filter((call) => call === 'listAppComments').length, 0);
});

test('X20: unsettled effect, no further events: the sweep queues the turnaround after 150 s', async () => {
  const { world, effectId } = await worseWrittenByA();
  const writtenAt = Date.parse(world.ledger(effectId).writtenAt);
  const states = [{ key: T, value: world.state() }];
  assert.equal(selectForSweep({ states, now: writtenAt + 60_000 }).keys.length, 0);
  assert.deepEqual(selectForSweep({ states, now: writtenAt + SETTLE_AFTER_MS }).keys, [T]);
  world.now = writtenAt + SETTLE_AFTER_MS + 1;
  await world.evaluate('sweep');
  assert.equal(world.ledger(effectId).status, 'settled');
  assert.equal(world.state().attentionAt, null);
});

test('X21: a person deletes the AveoOps comment, before or after settling: never posted again', async () => {
  const { world, effectId, escalationKey } = await worseWrittenByA();
  // Before settling.
  world.findComment(world.ledger(effectId).ref).deleted = true;
  world.advance(3);
  await world.evaluate();
  assert.equal(world.ledger(effectId).status, 'settled');
  assert.equal(world.ledger(effectId).removedByPerson, true);
  assert.equal(world.commentsByEffect()[effectId] ?? 0, 0);
  // After settling: the turnaround comment.
  const tc = world.ledger(TC).ref;
  world.findComment(tc).deleted = true;
  await world.settle(2);
  assert.equal(world.commentsByEffect()[TC] ?? 0, 0);
  assert.equal(count(world, 'addComment'), 2, 'only the two original comments were ever posted');
  assert.ok(escalationKey);
});

test('X22: a late racer that writes 119 s after its start is still caught (inside the 150 s window)', async () => {
  const { world, effectId, escalationKey } = await worseWrittenByA();
  const writtenAt = Date.parse(world.ledger(effectId).writtenAt);
  // An evaluation before the racer writes must not settle the effect.
  world.now = writtenAt + 100_000;
  await world.evaluate();
  assert.equal(world.ledger(effectId).status, 'written');
  // The racer started just before writtenAt and writes 119 s into its run.
  world.now = writtenAt + 118_000;
  racerComment(world, escalationKey, effectId);
  world.now = writtenAt + SETTLE_AFTER_MS + 1;
  await world.evaluate('sweep');
  assert.equal(world.commentsByEffect()[effectId], 1);
  assert.equal(world.ledger(effectId).status, 'settled');
});

test('X23: no permission to delete comments (B9): the duplicate is edited and stops counting as proof', async () => {
  const { world, effectId, escalationKey } = await worseWrittenByA();
  world.canDeleteComments = false;
  const c2 = racerComment(world, escalationKey, effectId);
  world.advance(3);
  await world.evaluate('sweep');
  assert.equal(c2.deleted, undefined);
  assert.equal(c2.property.duplicateOf, world.ledger(effectId).ref);
  assert.equal(world.commentsByEffect()[effectId], 1);
  assert.equal(world.ledger(effectId).status, 'settled');
});

// --- Follow-ups the rules no longer ask for (5.2.1 #6) ------------------------------------------

test('a "delay growing" comment that could not be written is completed on the retry, not replaced by a second one', async () => {
  // Option C: one growth comment per interval. The failed one IS that
  // interval's comment; the retry writes it (its text states the delay at
  // the time of writing), and the new level waits for the next interval.
  const world = await escalatedWorld();
  world.setDelay(16);
  world.inject({ op: 'addComment', kind: 'fail', status: 503 });
  await world.evaluate();
  assert.equal(world.ledger(`${T}/e1/worse/1/15`).status, 'intended');
  world.setDelay(22); // worse again before the retry
  world.advance(1);
  await world.evaluate();
  await world.settle(1);
  assert.equal(world.ledger(`${T}/e1/worse/1/15`).status, 'settled');
  assertConverged(world, { comments: { [TC]: 1, [`${T}/e1/worse/1/15`]: 1, [`${T}/e1/worse/1/20`]: 0 } });
  assert.match(JSON.stringify(world.findComment(world.ledger(`${T}/e1/worse/1/15`).ref).body), /22/, 'the text states the current delay');
});

test('a follow-up that could not be written before the delay RECOVERED is superseded, not posted late', async () => {
  const world = await escalatedWorld();
  world.setDelay(16);
  world.inject({ op: 'addComment', kind: 'fail', status: 503 });
  await world.evaluate();
  world.setDelay(2); // recovered before the retry
  world.advance(1);
  await world.evaluate();
  await world.settle(1);
  assert.equal(world.ledger(`${T}/e1/worse/1/15`).status, 'superseded');
  assertConverged(world, { comments: { [TC]: 1, [`${T}/e1/worse/1/15`]: 0, [`${T}/e1/within/1`]: 1 } });
});

test('a dropped follow-up that WAS written (crash after the write) is recorded, not superseded', async () => {
  const world = await escalatedWorld();
  world.setDelay(16);
  const id = `${T}/e1/worse/1/15`;
  world.inject({ op: 'kv.set', kind: 'crash', match: (key, value) => key === fx(id) && value?.status === 'written' });
  assert.ok((await world.evaluate()).crashed);
  world.setDelay(3); // the rules now want "within" instead
  world.advance(3);
  await world.evaluate();
  await world.settle(1);
  assert.equal(world.ledger(id).status, 'settled');
  assertConverged(world, { comments: { [id]: 1, [`${T}/e1/within/1`]: 1 } });
});

// --- Growth-comment interval (option C) ------------------------------------------------------------

test('growth interval survives a lost `esc:` record and ledger: the times are read back from Jira', async () => {
  const world = await escalatedWorld();
  world.setDelay(16);
  await world.evaluate(); // worse/1/15 written now
  await world.settle(1);
  const writtenAt = Date.parse(world.findComment(world.ledger(`${T}/e1/worse/1/15`).ref).created);
  for (const key of [...world.kvStore.keys()]) world.kvStore.delete(key);
  world.now = writtenAt + 10 * 60 * 1000;
  world.setDelay(27);
  const from = world.calls.length;
  const result = await world.evaluate('sweep');
  assert.equal(result.results[0].rebuilt, true);
  assert.equal(world.jiraWritesSince(from), 0, '10 min after the last growth comment: held');
  world.now = writtenAt + GROWTH_COMMENT_INTERVAL_MIN * 60 * 1000;
  await world.evaluate('sweep');
  await world.settle(1);
  assertConverged(world, { comments: { [TC]: 1, [`${T}/e1/worse/1/15`]: 1, [`${T}/e1/worse/1/25`]: 1 } });
});
