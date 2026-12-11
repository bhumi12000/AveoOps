/**
 * Phase 3, M3 to M5: how evaluations start and are coordinated.
 *
 *   - the product trigger's filtering and loop guard (src/escalation/trigger.js);
 *   - coalescing a burst of events into one evaluation;
 *   - the 5-minute sweep's choice of turnarounds (src/escalation/sweep.js);
 *   - the lease (src/escalation/lease.js) and the `dirty:` rounds;
 *   - what a stale or simulated turnaround may and may not do;
 *   - the summary the page shows (src/escalation/summary.js).
 * docs/PHASE3_ARCHITECTURE.md §5.4, §5.5, §6.3 and §10.1.4.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeWorld, T, T0, at, makeView, row } from './helpers/escalationHarness.mjs';
import { classifyUpdate, coalescedPush, turnaroundKeyFrom } from '../src/escalation/trigger.js';
import { isActive, selectForSweep } from '../src/escalation/sweep.js';
import { LEASE_MS, acquireLease, releaseLease } from '../src/escalation/lease.js';
import { evaluateTurnaround, isStale } from '../src/escalation/evaluate.js';
import { summarizeEscalationState } from '../src/escalation/summary.js';
import { ledgerKey } from '../src/escalation/ledger.js';

const MIN = 60 * 1000;

function memoryKv() {
  const store = new Map();
  return {
    store,
    get: async (key) => store.get(key),
    set: async (key, value) => {
      store.set(key, value);
    },
    delete: async (key) => {
      store.delete(key);
    },
    create: async (key, value) => {
      if (store.has(key)) return false;
      store.set(key, value);
      return true;
    },
  };
}

const updateEvent = (key, typeName, items = [{ field: 'status' }], projectKey = 'TURN') => ({
  issue: { key, fields: { project: { key: projectKey }, issuetype: { name: typeName } } },
  changelog: { items },
});

// --- Trigger ---------------------------------------------------------------------------------

test('trigger: TURN tasks, turnarounds and escalations are looked up; everything else is ignored', () => {
  assert.deepEqual(classifyUpdate(updateEvent('TURN-22', 'Turnaround Task')), {
    action: 'lookup', issueKey: 'TURN-22', propertyKey: 'aveoops-task', kind: 'task',
  });
  assert.equal(classifyUpdate(updateEvent('TURN-15', 'Turnaround')).kind, 'turnaround');
  assert.equal(classifyUpdate(updateEvent('TURN-40', 'Delay Escalation')).propertyKey, 'aveoops-escalation');
  assert.equal(classifyUpdate(updateEvent('OPS-1', 'Turnaround Task', undefined, 'OPS')).action, 'ignore');
  assert.equal(classifyUpdate(updateEvent('TURN-3', 'Story')).action, 'ignore');
  assert.equal(classifyUpdate({}).action, 'ignore');
  assert.equal(classifyUpdate({ issue: { key: 'bad key' } }).action, 'ignore');
});

test('trigger loop guard: an edit that only changed Flagged (or rank, labels) is ignored', () => {
  assert.equal(classifyUpdate(updateEvent('TURN-22', 'Turnaround Task', [{ field: 'Flagged' }])).action, 'ignore');
  assert.equal(classifyUpdate(updateEvent('TURN-22', 'Turnaround Task', [{ field: 'Flagged' }, { field: 'Rank' }])).action, 'ignore');
  assert.equal(classifyUpdate(updateEvent('TURN-22', 'Turnaround Task', [{ field: 'Flagged' }, { field: 'status' }])).action, 'lookup');
  // No changelog at all: let it through (the evaluation is idempotent).
  assert.equal(classifyUpdate(updateEvent('TURN-22', 'Turnaround Task', [])).action, 'lookup');
});

test('trigger: the turnaround key from the work item\'s property; a turnaround mid-creation is ignored', () => {
  assert.equal(turnaroundKeyFrom('task', 'TURN-22', { turnaroundKey: 'TURN-15' }), 'TURN-15');
  assert.equal(turnaroundKeyFrom('escalation', 'TURN-40', { turnaroundKey: 'TURN-15' }), 'TURN-15');
  assert.equal(turnaroundKeyFrom('turnaround', 'TURN-15', { setupComplete: true }), 'TURN-15');
  assert.equal(turnaroundKeyFrom('turnaround', 'TURN-15', { setupComplete: false }), null);
  assert.equal(turnaroundKeyFrom('task', 'TURN-22', { turnaroundKey: 'x" OR 1=1' }), null);
  assert.equal(turnaroundKeyFrom('task', 'TURN-22', null), null);
});

test('coalescing: a burst of 40 events within 30 s becomes ONE queued evaluation', async () => {
  const kv = memoryKv();
  let pushes = 0;
  for (let i = 0; i < 40; i += 1) {
    await coalescedPush({ kv, turnaroundKey: T, source: 'trigger', now: T0 + i * 500, push: async () => { pushes += 1; } });
  }
  assert.equal(pushes, 1);
  // The consumer deletes `pending:` when it starts; the next change queues again.
  kv.store.delete(`pending:${T}`);
  await coalescedPush({ kv, turnaroundKey: T, source: 'trigger', now: T0 + 21_000, push: async () => { pushes += 1; } });
  assert.equal(pushes, 2);
  // `force` (the consumer's own follow-up) always pushes.
  await coalescedPush({ kv, turnaroundKey: T, source: 'dirty', now: T0 + 22_000, force: true, push: async () => { pushes += 1; } });
  assert.equal(pushes, 3);
});

// --- Sweep -----------------------------------------------------------------------------------

test('sweep: the active window runs from 30 min before on-block to 3 h after scheduled off-block; completed is skipped', () => {
  const turnaround = { key: T, scheduledOnBlock: at(0), scheduledOffBlock: at(45), forecast: { state: 'inProgress' } };
  assert.equal(isActive(turnaround, T0 - 31 * MIN), false);
  assert.equal(isActive(turnaround, T0 - 30 * MIN), true);
  assert.equal(isActive(turnaround, T0 + (45 + 180) * MIN), true);
  assert.equal(isActive(turnaround, T0 + (45 + 181) * MIN), false);
  assert.equal(isActive({ ...turnaround, forecast: { state: 'completed' } }, T0), false);
  assert.equal(isActive({ key: T }, T0), false);
});

test('sweep: active turnarounds, attention, expired leases and stale notes are queued once each', () => {
  const now = T0;
  const { keys, reasons } = selectForSweep({
    turnarounds: [
      { key: 'TURN-1', scheduledOnBlock: at(-600), scheduledOffBlock: at(-550) }, // long past
      { key: 'TURN-15', scheduledOnBlock: at(-10), scheduledOffBlock: at(35) }, // active
      { key: 'TURN-50', scheduledOnBlock: at(-10), scheduledOffBlock: at(35), setupComplete: false }, // being created
    ],
    states: [
      { key: 'TURN-15', value: { attentionAt: at(-1) } },
      { key: 'TURN-60', value: { attentionAt: at(-1) } },
      { key: 'TURN-61', value: { attentionAt: at(5) } },
    ],
    leases: [{ key: 'TURN-70', value: { until: now - 1 } }, { key: 'TURN-71', value: { until: now + LEASE_MS } }],
    notes: [{ key: 'TURN-80', value: { at: at(-1) } }, { key: 'TURN-81', value: { at: at(0) } }],
    now,
  });
  assert.deepEqual(keys.sort(), ['TURN-15', 'TURN-60', 'TURN-70', 'TURN-80']);
  assert.equal(reasons['TURN-15'], 'active');
  assert.equal(reasons['TURN-60'], 'attention');
  assert.equal(reasons['TURN-70'], 'expiredLease');
  assert.equal(reasons['TURN-80'], 'staleNote');
});

test('sweep: a duplicated sweep is harmless (two evaluations, nothing written twice)', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  await world.evaluate('sweep');
  await world.evaluate('sweep');
  assert.equal(world.calls.filter((call) => call === 'createEscalation').length, 1);
  assert.equal(world.calls.filter((call) => call === 'addComment').length, 1);
});

// --- Lease and rounds ---------------------------------------------------------------------------

test('lease: created once; held → refused; expired → taken over; released only by its owner', async () => {
  const kv = memoryKv();
  assert.deepEqual(await acquireLease({ kv, turnaroundKey: T, owner: 'a', now: T0 }), { held: true, takenOver: false });
  const refused = await acquireLease({ kv, turnaroundKey: T, owner: 'b', now: T0 + 1000 });
  assert.equal(refused.held, false);
  assert.equal(refused.holder, 'a');
  const takeover = await acquireLease({ kv, turnaroundKey: T, owner: 'b', now: T0 + LEASE_MS + 1 });
  assert.deepEqual(takeover, { held: true, takenOver: true });
  await releaseLease({ kv, turnaroundKey: T, owner: 'a' }); // the slow, timed-out run
  assert.equal(kv.store.get(`lease:${T}`).owner, 'b', 'a stale holder never deletes the new lease');
  await releaseLease({ kv, turnaroundKey: T, owner: 'b' });
  assert.equal(kv.store.has(`lease:${T}`), false);
});

test('lease is longer than the consumer timeout (120 s in manifest.yml)', () => {
  assert.ok(LEASE_MS > 120 * 1000);
});

test('rounds: `dirty:` set during a run makes the holder evaluate again, at most 3 times, then re-queue', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  const ports = world.ports();
  const read = ports.jira.readTurnaround;
  let reads = 0;
  ports.jira.readTurnaround = async (key) => {
    reads += 1;
    await ports.kv.set(`dirty:${T}`, { at: at(0) }); // another event arrives during every round
    return read(key);
  };
  const result = await evaluateTurnaround({ turnaroundKey: T, source: 'test', ports });
  assert.equal(result.rounds, 3);
  assert.equal(reads, 3);
  assert.deepEqual(world.pushes, [{ key: T, reason: 'dirty' }]);
  assert.equal(world.kvStore.has(`lease:${T}`), false, 'released');
  assert.equal(world.calls.filter((call) => call === 'createEscalation').length, 1);
});

test('the consumer clears `pending:` before reading Jira, so a change during the run queues another', async () => {
  const world = new FakeWorld();
  world.kvStore.set(`pending:${T}`, { at: at(0) });
  await world.evaluate();
  assert.equal(world.kvStore.has(`pending:${T}`), false);
});

test('an invalid key is refused before anything is read', async () => {
  const world = new FakeWorld();
  const ports = world.ports();
  const result = await evaluateTurnaround({ turnaroundKey: 'TURN-1 OR 1=1', source: 'test', ports });
  assert.equal(result.outcome, 'invalidKey');
  assert.equal(world.calls.length, 0);
});

test('not an AveoOps turnaround: dropped, nothing written', async () => {
  const world = new FakeWorld();
  const ports = world.ports();
  ports.jira.readTurnaround = async () => null;
  const result = await evaluateTurnaround({ turnaroundKey: T, source: 'test', ports });
  assert.equal(result.outcome, 'notATurnaround');
  assert.equal(world.jiraWritesSince(0), 0);
});

// --- What-if and stale turnarounds ------------------------------------------------------------

test('a simulated (what-if) view is never evaluated: nothing written', async () => {
  const world = new FakeWorld();
  world.view = { ...makeView({ delayMin: 30 }), simulation: { simulatedAt: at(60) } };
  const result = await world.evaluate();
  assert.equal(result.outcome, 'skipped:simulation');
  assert.equal(world.jiraWritesSince(0), 0);
});

test('no forecast: nothing decided, nothing written', async () => {
  const world = new FakeWorld();
  world.view = { ...makeView(), forecast: null };
  assert.equal((await world.evaluate()).outcome, 'skipped:noForecast');
  assert.equal(world.jiraWritesSince(0), 0);
});

test('stale: 3 h past the scheduled off-block, no NEW escalation and no task flags (protects old turnarounds)', async () => {
  const world = new FakeWorld({ view: makeView({ delayMin: 400, tasks: [row('CAT', 'TURN-22')] }) });
  world.now = T0 + (40 + 181) * MIN;
  assert.equal(isStale(world.view, world.now), true);
  const result = await world.evaluate();
  assert.equal(result.results[0].stale, true);
  assert.equal(world.jiraWritesSince(0), 0);
  assert.equal(world.kvStore.has(ledgerKey(`${T}/e1/open`)), false, 'not even latched');
});

test('stale: an escalation already in progress carries on (recovery comment, unflag)', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  await world.evaluate();
  world.now = T0 + (40 + 200) * MIN;
  world.setDelay(1);
  await world.evaluate();
  assert.equal(world.commentsByEffect()[`${T}/e1/within/1`], 1);
  assert.equal(world.flagOf(T).flagged, false);
});

test('stale: an open escalation whose delay keeps growing gets no more "worse" comments, so the sweep can stop', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  await world.evaluate();
  world.now = T0 + (40 + 200) * MIN;
  for (const delayMin of [215, 220, 225]) {
    world.setDelay(delayMin);
    world.advance(5);
    await world.evaluate('sweep');
  }
  const worse = Object.keys(world.commentsByEffect()).filter((effectId) => effectId.includes('/worse/'));
  assert.deepEqual(worse, [], 'no "delay growing" comment after the active window');
  assert.equal(world.flagOf(T).flagged, true, 'the open escalation keeps its turnaround flag (no write needed)');
  world.advance(5);
  await world.evaluate('sweep');
  assert.equal(world.state().attentionAt, null, 'nothing left to settle: the sweep has no reason to come back');
});

test('a revision bump tells open pages when something visible changed (and always for a board edit)', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  await world.evaluate();
  assert.equal(world.revisionBumps, 1);
  await world.evaluate();
  assert.equal(world.revisionBumps, 1, 'nothing changed');
  await world.evaluate('trigger');
  assert.equal(world.revisionBumps, 2);
});

// --- Summary for the page ----------------------------------------------------------------------

test('summary: what the page shows, without ledger internals', async () => {
  const world = new FakeWorld({ view: makeView({ tasks: [row('CAT', 'TURN-22')] }) });
  world.setDelay(12);
  world.now = T0 + 36 * MIN;
  await world.evaluate();
  const summary = summarizeEscalationState(world.state(), T);
  assert.equal(summary.status, 'over');
  assert.equal(summary.escalated, true);
  assert.equal(summary.escalationKey, world.liveEscalations()[0].key);
  assert.equal(summary.delayMin, 12);
  assert.equal(summary.turnaroundFlagged, true);
  assert.deepEqual(summary.flaggedTasks, [{ key: 'TURN-22', reason: 'notStartedOnTime' }]);
  assert.deepEqual(summary.problems, []);
  assert.equal('known' in summary, false);
  assert.equal(summarizeEscalationState(null, T), null);
  assert.equal(summarizeEscalationState({ ...world.state(), version: 2 }, T), null);
  assert.equal(summarizeEscalationState(world.state(), 'TURN-99'), null);
});

test('summary: a refusal (403) is shown; a transient failure is not', () => {
  const base = { version: 1, turnaroundKey: T, status: 'none', known: [], pending: ['x'], unsettled: [], flags: { owned: [] } };
  const refused = summarizeEscalationState({ ...base, problems: [{ scope: 'a', message: 'Create failed: no permission', transient: false }] }, T);
  assert.equal(refused.problems.length, 1);
  assert.equal(refused.waitingToWrite, 1);
  const busy = summarizeEscalationState({ ...base, problems: [{ scope: 'a', message: 'HTTP 503', transient: true }] }, T);
  assert.equal(busy.problems.length, 0);
});
