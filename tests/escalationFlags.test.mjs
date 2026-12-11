/**
 * Phase 3, M2: flags, recovery and ownership (src/escalation/flags.js and the
 * flag part of effects.js). docs/PHASE3_ARCHITECTURE.md §5.2.5 and §10.1.2
 * (F1 to F13), plus the Flagged-field lookup row of §10.1.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeWorld, Scheduler, T, at, row, makeView } from './helpers/escalationHarness.mjs';
import { decideFlag, flagMarker, FLAG_OWNER } from '../src/escalation/flags.js';
import { flagCycleIds } from '../src/escalation/ids.js';

const TASK = 'TURN-22';
const ours = (cycle, extra = {}) => ({ owner: FLAG_OWNER, flagged: true, cycle, at: at(0), ...extra });
const count = (world, name) => world.calls.filter((call) => call === name).length;

// --- The decision table (5.2.5), row by row ---------------------------------------------------

test('decideFlag: every row of the table in 5.2.5', () => {
  const c = 'C1';
  const want = { wanted: true, cycle: c };
  const dontWant = { wanted: false, cycle: null };
  // Not flagged, no marker → flag.
  assert.equal(decideFlag({ desired: want, current: { flagged: false, marker: null } }).action, 'flag');
  // Not flagged, person removed ours in this cycle → nothing.
  assert.equal(decideFlag({ desired: want, current: { flagged: false, marker: ours(c, { flagged: false, removedByPerson: true }) } }).action, 'none');
  // Not flagged, person removed ours in an EARLIER cycle → flag again (I7).
  const again = decideFlag({ desired: want, current: { flagged: false, marker: ours('C0', { flagged: false, removedByPerson: true }) } });
  assert.equal(again.action, 'flag');
  assert.equal(again.marker.cycle, c);
  // Flagged and ours → nothing; a moved-on cycle updates the marker only.
  assert.equal(decideFlag({ desired: want, current: { flagged: true, marker: ours(c) } }).action, 'none');
  assert.equal(decideFlag({ desired: want, current: { flagged: true, marker: ours('C0') } }).action, 'marker');
  // Flagged with no marker (a person's flag) → never touched, flag or unflag (I4).
  for (const desired of [want, dontWant]) {
    const decision = decideFlag({ desired, current: { flagged: true, marker: null } });
    assert.equal(decision.action, 'none');
    assert.equal(decision.humanFlag, true);
  }
  // A person's flag after we stopped flagging (marker flagged: false) → also theirs.
  assert.equal(decideFlag({ desired: dontWant, current: { flagged: true, marker: ours(c, { flagged: false }) } }).action, 'none');
  // Flagged and ours, not wanted → unflag.
  assert.equal(decideFlag({ desired: dontWant, current: { flagged: true, marker: ours(c) } }).action, 'unflag');
  // Our marker says flagged but the field is empty → someone removed it: record that.
  const removed = decideFlag({ desired: want, current: { flagged: false, marker: ours(c) } });
  assert.equal(removed.action, 'marker');
  assert.equal(removed.marker.removedByPerson, true);
  assert.equal(removed.marker.cycle, c);
  // A marker from someone else (wrong owner) counts as no marker.
  assert.equal(decideFlag({ desired: dontWant, current: { flagged: true, marker: { owner: 'other', flagged: true } } }).action, 'none');
});

test('flagMarker: the stored shape', () => {
  assert.deepEqual(flagMarker({ flagged: true, cycle: 'C', at: 'x' }), { owner: 'aveoops', flagged: true, cycle: 'C', at: 'x' });
  assert.deepEqual(flagMarker({ flagged: false, cycle: 'C', at: 'x', removedByPerson: true, state: 'clearing' }), {
    owner: 'aveoops', flagged: false, cycle: 'C', at: 'x', removedByPerson: true, state: 'clearing',
  });
});

// --- Worlds ---------------------------------------------------------------------------------

/** CAT (TURN-22) planned to start at +30, not started. */
function lateTaskWorld(options = {}) {
  return new FakeWorld({ view: makeView({ delayMin: 0, tasks: [row('CAT', TASK), row('BOA', 'TURN-25', { plannedStart: at(90) })] }), ...options });
}
const setNow = (world, minutes) => {
  world.now = Date.parse(at(minutes));
};
const setTask = (world, changes) => {
  world.view = { ...world.view, tasks: world.view.tasks.map((task) => (task.key === TASK ? { ...task, ...changes } : task)) };
};

// --- F1 to F13 --------------------------------------------------------------------------------

test('F1: flag, crash before the edit: the retry flags once, marker flagged: true', async () => {
  const world = lateTaskWorld();
  setNow(world, 36);
  world.inject({ op: 'writeFlag', kind: 'crash', match: (key) => key === TASK });
  assert.ok((await world.evaluate()).crashed);
  assert.equal(world.flagOf(TASK).flagged, false);
  world.advance(3);
  await world.evaluate();
  assert.equal(world.flagOf(TASK).flagged, true);
  assert.equal(world.flagOf(TASK).marker.flagged, true);
  assert.equal(world.flagOf(TASK).marker.cycle, flagCycleIds.taskLate(T, TASK, String(Date.parse(at(-60)))));
});

test('F2: flag, crash after the edit: the retry sees "already ours" and writes nothing', async () => {
  const world = lateTaskWorld();
  setNow(world, 36);
  world.inject({ op: 'writeFlag', when: 'after', kind: 'crash', match: (key) => key === TASK });
  assert.ok((await world.evaluate()).crashed);
  world.advance(3);
  const from = world.calls.length;
  await world.evaluate();
  assert.equal(world.jiraWritesSince(from), 0);
  assert.equal(world.flagOf(TASK).flagged, true);
});

test('F3: a person\'s flag is present: no write, no ownership; the later unflag leaves it', async () => {
  const world = lateTaskWorld();
  world.issue(TASK).flagged = true; // a person flagged it, no marker
  setNow(world, 36);
  await world.evaluate();
  assert.equal(world.flagOf(TASK).marker, null);
  assert.ok(world.state().humanFlags.includes(TASK));
  assert.deepEqual(world.state().flags.owned, []);
  setTask(world, { state: 'inProgress' }); // started: no flag wanted any more
  world.advance(5);
  await world.evaluate();
  assert.equal(world.flagOf(TASK).flagged, true, 'still flagged: it is theirs');
  assert.equal(count(world, 'writeFlag') + count(world, 'writeFlagField'), 0);
});

test('F4: a person removes AveoOps\'s flag: recorded, not re-flagged in that cycle; a new episode may flag again', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  await world.evaluate();
  assert.equal(world.flagOf(T).flagged, true);
  world.issue(T).flagged = false; // a person unflags the turnaround
  world.advance(1);
  await world.evaluate();
  assert.equal(world.flagOf(T).marker.removedByPerson, true);
  world.advance(5);
  await world.evaluate();
  assert.equal(world.flagOf(T).flagged, false, 'not re-flagged in the same cycle');
  // The manager closes the escalation; a new episode starts.
  world.liveEscalations()[0].statusCategory = 'done';
  world.setDelay(13);
  world.advance(1);
  await world.evaluate();
  assert.equal(world.liveEscalations().filter((issue) => issue.statusCategory !== 'done').length, 1);
  assert.equal(world.flagOf(T).flagged, true);
  assert.equal(world.flagOf(T).marker.cycle, flagCycleIds.turnaround(T, 2, 1));
});

test('F5: unflag, crash before or after the edit: converges to a cleared field and marker flagged: false', async () => {
  for (const when of ['before', 'after']) {
    const world = new FakeWorld();
    world.setDelay(12);
    await world.evaluate();
    world.setDelay(2);
    world.advance(1);
    world.inject({ op: 'writeFlag', when, kind: 'crash', match: (key) => key === T });
    assert.ok((await world.evaluate()).crashed);
    world.advance(3);
    await world.evaluate();
    assert.deepEqual([world.flagOf(T).flagged, world.flagOf(T).marker.flagged], [false, false], when);
  }
});

test('F6: stepwise mode (B8 fallback): a crash at each of the three steps converges; a person\'s flag is never removed', async () => {
  const steps = [
    { op: 'writeFlagMarker', nth: 1 },
    { op: 'writeFlagField', nth: 1 },
    { op: 'writeFlagMarker', nth: 2 },
  ];
  for (const { op, nth } of steps) {
    for (const when of ['before', 'after']) {
      for (const direction of ['flag', 'unflag']) {
        const world = new FakeWorld({ flagWriteMode: 'stepwise' });
        world.setDelay(12);
        if (direction === 'unflag') {
          await world.evaluate();
          world.setDelay(2);
          world.advance(1);
        }
        let seen = 0;
        world.inject({ op, when, kind: 'crash', match: (key) => key === T && ++seen === nth });
        await world.evaluate();
        world.advance(3);
        await world.evaluate();
        const { flagged, marker } = world.flagOf(T);
        const label = `${direction} ${op}#${nth} ${when}`;
        assert.equal(flagged, direction === 'flag', label);
        assert.equal(marker.flagged, flagged, `${label}: field and marker agree`);
        assert.equal(marker.state, undefined, `${label}: nothing half-done`);
      }
    }
  }
  // A person's flag on a task during stepwise unflagging of another stays.
  const world = lateTaskWorld({ flagWriteMode: 'stepwise' });
  world.issue('TURN-25').flagged = true;
  setNow(world, 36);
  await world.evaluate();
  setTask(world, { state: 'done' });
  world.advance(5);
  await world.evaluate();
  assert.equal(world.flagOf('TURN-25').flagged, true);
  assert.equal(world.flagOf(TASK).flagged, false);
});

test('F7: two runs flag and unflag in opposite order (desired state changed between them): the field and marker agree at rest', async () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    const world = new FakeWorld();
    world.setDelay(12);
    await world.evaluate();
    // Run A saw +12 (flag wanted); run B sees +2 (unflag wanted). They overlap.
    const viewA = makeView({ delayMin: 12, tasks: world.view.tasks });
    const viewB = makeView({ delayMin: 2, tasks: world.view.tasks });
    world.scheduler = new Scheduler(seed);
    const portsA = world.ports();
    const portsB = world.ports();
    const readA = portsA.jira.readTurnaround;
    portsA.jira.readTurnaround = async (key) => ({ ...(await readA(key)), view: structuredClone(viewA) });
    const readB = portsB.jira.readTurnaround;
    portsB.jira.readTurnaround = async (key) => ({ ...(await readB(key)), view: structuredClone(viewB) });
    const { evaluateOnce } = await import('../src/escalation/evaluate.js');
    await world.scheduler.run([
      () => evaluateOnce({ turnaroundKey: T, source: 'a', ports: portsA }),
      () => evaluateOnce({ turnaroundKey: T, source: 'b', ports: portsB }),
    ]);
    world.scheduler = null;
    // The latest evaluation (the real current state: +2) wins.
    world.view = viewB;
    world.advance(3);
    await world.evaluate();
    const { flagged, marker } = world.flagOf(T);
    assert.equal(marker.flagged, flagged, `seed ${seed}: field and marker agree`);
    // Either cleared, or (if a person-removal was recorded) left clear; never flagged without our marker.
    assert.equal(flagged, false, `seed ${seed}`);
  }
});

test('F8: a task flagged "not started on time" starts: unflagged on the next evaluation', async () => {
  const world = lateTaskWorld();
  setNow(world, 34.9);
  await world.evaluate();
  assert.equal(world.flagOf(TASK).flagged, false, 'not yet: under 5 min late');
  setNow(world, 35);
  await world.evaluate();
  assert.equal(world.flagOf(TASK).flagged, true);
  assert.deepEqual(world.state().flags.owned.map((flag) => [flag.key, flag.reason]), [[TASK, 'notStartedOnTime']]);
  setTask(world, { state: 'inProgress', statusChangedAt: at(36) });
  setNow(world, 37);
  await world.evaluate();
  assert.deepEqual([world.flagOf(TASK).flagged, world.flagOf(TASK).marker.flagged], [false, false]);
});

test('F9: task flag, second cycle: flagged, started, reopened to To Do and late again: flagged again in a new cycle', async () => {
  const world = lateTaskWorld();
  setNow(world, 36);
  await world.evaluate();
  const cycle1 = world.flagOf(TASK).marker.cycle;
  setTask(world, { state: 'inProgress', statusChangedAt: at(37) });
  setNow(world, 38);
  await world.evaluate();
  assert.equal(world.flagOf(TASK).flagged, false);
  setTask(world, { state: 'notStarted', statusChangedAt: at(40) }); // reopened
  setNow(world, 41);
  await world.evaluate();
  assert.equal(world.flagOf(TASK).flagged, true);
  const cycle2 = world.flagOf(TASK).marker.cycle;
  assert.notEqual(cycle2, cycle1);
  assert.equal(cycle2, flagCycleIds.taskLate(T, TASK, String(Date.parse(at(40)))));
});

test('F10: a person removed the flag in cycle 1: never re-flagged in cycle 1, flagged again in cycle 2', async () => {
  const world = lateTaskWorld();
  setNow(world, 36);
  await world.evaluate();
  world.issue(TASK).flagged = false; // removed by a person
  setNow(world, 37);
  await world.evaluate();
  setNow(world, 45);
  await world.evaluate();
  assert.equal(world.flagOf(TASK).flagged, false);
  assert.equal(world.flagOf(TASK).marker.removedByPerson, true);
  // Cycle 2: started, then reopened, late again.
  setTask(world, { state: 'inProgress', statusChangedAt: at(46) });
  setNow(world, 47);
  await world.evaluate();
  setTask(world, { state: 'notStarted', statusChangedAt: at(48) });
  setNow(world, 49);
  await world.evaluate();
  assert.equal(world.flagOf(TASK).flagged, true);
});

test('F11: turnaround flag across crossings and episodes: one flag edit per cycle start, one unflag per recovery', async () => {
  const world = new FakeWorld();
  const flagEdits = () => world.calls.filter((call) => call === 'writeFlag').length;
  world.setDelay(12); // e1/x1
  await world.evaluate();
  await world.evaluate();
  assert.equal(flagEdits(), 1);
  world.setDelay(2); // recover
  world.advance(1);
  await world.evaluate();
  await world.evaluate();
  assert.equal(flagEdits(), 2);
  world.setDelay(9); // e1/x2
  world.advance(1);
  await world.evaluate();
  assert.equal(flagEdits(), 3);
  assert.equal(world.flagOf(T).marker.cycle, flagCycleIds.turnaround(T, 1, 2));
  world.liveEscalations()[0].statusCategory = 'done'; // manager closes e1
  world.advance(1);
  await world.evaluate(); // e2/x1: a new escalation; the flag stays, its cycle moves on
  assert.equal(world.flagOf(T).flagged, true);
  assert.equal(world.flagOf(T).marker.cycle, flagCycleIds.turnaround(T, 2, 1));
  assert.equal(flagEdits(), 3, 'the field stayed; only the marker moved on');
  assert.equal(count(world, 'createEscalation'), 2);
});

test('F12: cycle ids are deterministic: a second run, and a run after `esc:` is deleted, make no flag edits', async () => {
  const world = lateTaskWorld();
  world.setDelay(12);
  setNow(world, 36);
  await world.evaluate();
  const from = world.calls.length;
  await world.evaluate();
  world.kvStore.delete(`esc:${T}`);
  await world.evaluate();
  assert.equal(world.jiraWritesSince(from), 0);
});

test('F13: a wanted flag cleared by something other than a person (automation) counts as a removal in this cycle', async () => {
  const world = new FakeWorld();
  world.setDelay(12);
  await world.evaluate();
  world.issue(T).flagged = false; // an automation rule cleared it
  world.advance(1);
  await world.evaluate();
  await world.evaluate();
  assert.equal(world.flagOf(T).flagged, false, 'AveoOps does not fight it');
  world.setDelay(2);
  world.advance(1);
  await world.evaluate();
  world.setDelay(8); // a new crossing: a new cycle
  world.advance(1);
  await world.evaluate();
  assert.equal(world.flagOf(T).flagged, true);
});

test('Flagged field missing: no flag writes, the problem is reported, escalations still work', async () => {
  const world = lateTaskWorld({ flagsEnabled: false });
  world.setDelay(12);
  setNow(world, 36);
  await world.evaluate();
  assert.equal(world.liveEscalations().length, 1);
  assert.equal(count(world, 'writeFlag') + count(world, 'writeFlagMarker') + count(world, 'readFlag'), 0);
  assert.ok(world.state().problems.some((problem) => problem.scope === 'flags'));
});

test('Turnaround completed: AveoOps removes only its own flags; no new escalation', async () => {
  const world = lateTaskWorld();
  world.setDelay(12);
  setNow(world, 36);
  world.issue('TURN-25').flagged = true; // a person's flag
  await world.evaluate();
  assert.equal(world.flagOf(T).flagged, true);
  assert.equal(world.flagOf(TASK).flagged, true);
  world.view = { ...makeView({ delayMin: 12, state: 'completed', tasks: world.view.tasks.map((task) => ({ ...task, state: 'done' })) }) };
  setNow(world, 60);
  await world.evaluate();
  assert.equal(world.flagOf(T).flagged, false);
  assert.equal(world.flagOf(TASK).flagged, false);
  assert.equal(world.flagOf('TURN-25').flagged, true);
  assert.equal(count(world, 'createEscalation'), 1);
});
