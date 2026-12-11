/**
 * Phase 3, M1: escalation rules (src/escalation/rules.js) and effect ids
 * (src/escalation/ids.js). Every row of docs/PHASE3_ARCHITECTURE.md §5.1,
 * the thresholds at their edges, flag cycles (§5.2.5) and determinism.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateEscalation,
  deriveEpisodes,
  escalationCause,
  levelFor,
  waitingSince,
  ESCALATION_THRESHOLD_MIN,
  LATE_START_FLAG_MIN,
  GROWTH_COMMENT_INTERVAL_MIN,
} from '../src/escalation/rules.js';
import { effectIds, flagCycleIds, parseEffectId } from '../src/escalation/ids.js';

const T0 = Date.parse('2026-12-11T10:00:00Z');
const MIN = 60 * 1000;
const at = (minutes) => new Date(T0 + minutes * MIN).toISOString();
const T = 'TURN-15';

/** A task row as buildTurnaroundView makes it (only the fields the rules read). */
function row(code, extra = {}) {
  return {
    key: `TURN-${{ CHK: 16, FUE: 21, CAT: 22, BOA: 25, DOC: 26, PSH: 27 }[code] ?? 30}`,
    code,
    name: { CHK: 'Chocks on', FUE: 'Refuelling', CAT: 'Catering', BOA: 'Boarding', DOC: 'Load sheet', PSH: 'Pushback' }[code] ?? code,
    state: 'notStarted',
    plannedStart: at(30),
    statusChangedAt: at(-60),
    flags: [],
    activeDelay: null,
    ...extra,
  };
}

/** A live turnaround view with the given predicted delay. */
function view({ delayMin = 0, state = 'inProgress', tasks = [row('CAT'), row('BOA')], criticalPath = ['CAT', 'BOA'], ...extra } = {}) {
  return {
    key: T,
    flightNumber: 'AI504',
    aircraft: { registration: 'VT-ABC' },
    stand: '12',
    scheduledOffBlock: at(40),
    state,
    forecast: { predictedOffBlock: at(40 + delayMin), delayMin, criticalPath, state },
    tasks,
    ...extra,
  };
}

/** Known effects as the effects layer would report them. */
const known = (...entries) => entries.map((entry) => (typeof entry === 'string' ? { effectId: entry } : entry));
const run = (v, history = {}, now = T0) => evaluateEscalation({ view: v, history, now });
const kinds = (result) => result.effects.map((effect) => effect.effectId);
const turnaroundFlag = (result) => result.flags.find((flag) => flag.target === 'turnaround');

// --- Ids ---------------------------------------------------------------------------------

test('ids: built and read back; anything malformed is rejected', () => {
  assert.equal(effectIds.open(T, 1), 'TURN-15/e1/open');
  assert.equal(effectIds.worse(T, 2, 3, 15), 'TURN-15/e2/worse/3/15');
  assert.deepEqual(parseEffectId('TURN-15/e2/worse/3/15'), { turnaroundKey: T, episode: 2, kind: 'worse', crossing: 3, level: 15 });
  assert.deepEqual(parseEffectId('TURN-15/e1/within/2'), { turnaroundKey: T, episode: 1, kind: 'within', n: 2 });
  assert.deepEqual(parseEffectId('TURN-15/e1/crossedAgain/2'), { turnaroundKey: T, episode: 1, kind: 'crossedAgain', crossing: 2 });
  assert.deepEqual(parseEffectId('TURN-15/e1/turnaroundComment'), { turnaroundKey: T, episode: 1, kind: 'turnaroundComment' });
  for (const bad of [null, 42, '', 'TURN-15/e0/open', 'TURN-15/e1/close', 'turn-15/e1/open', 'TURN-15/e1/open/extra', 'TURN-15/flag/TURN-21/late/initial']) {
    assert.equal(parseEffectId(bad), null, String(bad));
  }
  assert.equal(flagCycleIds.taskLate(T, 'TURN-21', 'initial'), 'TURN-15/flag/TURN-21/late/initial');
  assert.equal(flagCycleIds.turnaround(T, 1, 2), 'TURN-15/flag/TURN-15/e1/x2');
});

test('levels: the multiple of 5 at or below the delay', () => {
  assert.deepEqual([5, 7, 9, 10, 12, 15, 22].map(levelFor), [5, 5, 5, 10, 10, 15, 20]);
});

// --- Opening an escalation (D1) --------------------------------------------------------------

test('below the threshold: nothing to escalate, no turnaround flag', () => {
  const result = run(view({ delayMin: ESCALATION_THRESHOLD_MIN - 1 }));
  assert.equal(result.skipped, null);
  assert.deepEqual(result.effects, []);
  assert.equal(result.latch, null);
  assert.equal(turnaroundFlag(result).wanted, false);
  assert.equal(result.state.status, 'none');
});

test('exactly at 5 min: episode 1 opens (latched), turnaround comment, turnaround flagged in cycle e1/x1', () => {
  const result = run(view({ delayMin: 5 }));
  assert.deepEqual(kinds(result), ['TURN-15/e1/open', 'TURN-15/e1/turnaroundComment']);
  assert.deepEqual(result.latch, { effectId: 'TURN-15/e1/open', episode: 1, level: 5, delayMin: 5 });
  assert.equal(result.effects[0].on, 'escalation');
  assert.equal(result.effects[1].on, 'turnaround');
  assert.deepEqual(turnaroundFlag(result), { issueKey: T, target: 'turnaround', wanted: true, cycle: 'TURN-15/flag/TURN-15/e1/x1', reason: 'escalated' });
  assert.deepEqual(result.state, { episode: 1, status: 'over', crossing: 1, notifiedLevel: 5, delayMin: 5, growthCommentHeldUntil: null });
});

test('opening at +12 announces level 10, so the next comment is at 15', () => {
  const opened = run(view({ delayMin: 12 }));
  assert.equal(opened.latch.level, 10);
  const history = { known: known({ effectId: 'TURN-15/e1/open', level: 10 }, 'TURN-15/e1/turnaroundComment') };
  assert.deepEqual(kinds(run(view({ delayMin: 14 }), history)), []);
  assert.deepEqual(kinds(run(view({ delayMin: 15 }), history)), ['TURN-15/e1/worse/1/15']);
});

// --- An open episode: worse, within, crossed again (D1, D2) --------------------------------------

const openE1 = (level = 5, ...more) => ({ known: known({ effectId: 'TURN-15/e1/open', level }, 'TURN-15/e1/turnaroundComment', ...more) });

test('worse: one comment per new level; levels skipped in between are not back-filled', () => {
  assert.deepEqual(kinds(run(view({ delayMin: 9 }), openE1())), [], 'still level 5');
  assert.deepEqual(kinds(run(view({ delayMin: 10 }), openE1())), ['TURN-15/e1/worse/1/10']);
  assert.deepEqual(kinds(run(view({ delayMin: 13 }), openE1(5, 'TURN-15/e1/worse/1/10'))), [], 'level 10 already said');
  assert.deepEqual(kinds(run(view({ delayMin: 22 }), openE1(5, 'TURN-15/e1/worse/1/10'))), ['TURN-15/e1/worse/1/20']);
  // Getting a little better while still over: nothing (no "better" comments).
  assert.deepEqual(kinds(run(view({ delayMin: 8 }), openE1(5, 'TURN-15/e1/worse/1/20'))), []);
});

test('recovery: one "within" comment, the turnaround flag is no longer wanted, the escalation stays open', () => {
  const result = run(view({ delayMin: 4 }), openE1(5, 'TURN-15/e1/worse/1/10'));
  assert.deepEqual(kinds(result), ['TURN-15/e1/within/1']);
  assert.equal(turnaroundFlag(result).wanted, false);
  assert.equal(result.state.status, 'within');
  // Still within on the next run: nothing more.
  assert.deepEqual(kinds(run(view({ delayMin: 2 }), openE1(5, 'TURN-15/e1/within/1'))), []);
});

test('crossing again while open: "crossedAgain/2", flag wanted in the new cycle e1/x2, levels restart from that crossing', () => {
  const history = openE1(5, 'TURN-15/e1/worse/1/10', 'TURN-15/e1/within/1');
  const result = run(view({ delayMin: 7 }), history);
  assert.deepEqual(kinds(result), ['TURN-15/e1/crossedAgain/2']);
  assert.equal(result.effects[0].level, 5);
  assert.deepEqual(turnaroundFlag(result), { issueKey: T, target: 'turnaround', wanted: true, cycle: 'TURN-15/flag/TURN-15/e1/x2', reason: 'escalated' });

  const after = { known: [...history.known, { effectId: 'TURN-15/e1/crossedAgain/2', level: 5 }] };
  assert.deepEqual(kinds(run(view({ delayMin: 10 }), after)), ['TURN-15/e1/worse/2/10'], 'crossing 2 has its own levels');
  // A second recovery is numbered within/2.
  assert.deepEqual(kinds(run(view({ delayMin: 1 }), after)), ['TURN-15/e1/within/2']);
});

test('a closed escalation: a new episode only when over the threshold again', () => {
  const closed = { ...openE1(5, 'TURN-15/e1/within/1'), closedEpisodes: [1] };
  const under = run(view({ delayMin: 3 }), closed);
  assert.deepEqual(kinds(under), []);
  assert.equal(under.state.status, 'closed');
  assert.equal(turnaroundFlag(under).wanted, false);

  const result = run(view({ delayMin: 6 }), closed);
  assert.deepEqual(kinds(result), ['TURN-15/e2/open', 'TURN-15/e2/turnaroundComment']);
  assert.equal(result.latch.episode, 2);
  assert.equal(turnaroundFlag(result).cycle, 'TURN-15/flag/TURN-15/e2/x1');
});

test('closed while still over: a new episode opens straight away (D2)', () => {
  const result = run(view({ delayMin: 12 }), { ...openE1(5, 'TURN-15/e1/worse/1/10'), closedEpisodes: [1] });
  assert.deepEqual(kinds(result), ['TURN-15/e2/open', 'TURN-15/e2/turnaroundComment']);
});

// --- Late but never lost (5.2.1 #6), and repairs ------------------------------------------------------

test('a latched episode not yet in Jira is still written, even after the delay recovered, followed by "within"', () => {
  const history = { known: [{ effectId: 'TURN-15/e1/open', level: 10, latched: true }] };
  const result = run(view({ delayMin: 2 }), history);
  assert.deepEqual(kinds(result), ['TURN-15/e1/open', 'TURN-15/e1/turnaroundComment', 'TURN-15/e1/within/1']);
  assert.equal(result.effects[0].level, 10, 'the latched level, not today\'s delay');
  assert.equal(result.latch, null, 'already latched');
});

test('a latched intent is not repeated once Jira has the escalation', () => {
  const history = { known: [{ effectId: 'TURN-15/e1/open', level: 5, latched: true }, { effectId: 'TURN-15/e1/open', level: 5 }, 'TURN-15/e1/turnaroundComment'].map((e) => (typeof e === 'string' ? { effectId: e } : e)) };
  assert.deepEqual(kinds(run(view({ delayMin: 6 }), history)), []);
});

test('a missing turnaround comment is asked for again (an earlier run stopped before writing it)', () => {
  const result = run(view({ delayMin: 6 }), { known: known({ effectId: 'TURN-15/e1/open', level: 5 }) });
  assert.deepEqual(kinds(result), ['TURN-15/e1/turnaroundComment']);
});

// --- Completed, what-if, no forecast --------------------------------------------------------------

test('completed turnaround: no new episode, no worse or crossedAgain; "within" still said; no flags wanted', () => {
  const tasks = [row('CAT', { state: 'done' }), row('BOA', { state: 'done' })];
  assert.deepEqual(kinds(run(view({ delayMin: 12, state: 'completed', tasks }))), []);
  assert.deepEqual(kinds(run(view({ delayMin: 22, state: 'completed', tasks }), openE1())), []);
  const recovered = run(view({ delayMin: 3, state: 'completed', tasks }), openE1());
  assert.deepEqual(kinds(recovered), ['TURN-15/e1/within/1']);
  assert.ok(recovered.flags.every((flag) => flag.wanted === false));
  assert.ok(run(view({ delayMin: 12, state: 'completed', tasks }), openE1()).flags.every((flag) => flag.wanted === false));
});

test('a what-if view is never evaluated, and a missing forecast changes nothing', () => {
  const simulated = run(view({ delayMin: 30, simulation: { simulatedAt: at(20) } }));
  assert.equal(simulated.skipped, 'simulation');
  assert.deepEqual([simulated.effects, simulated.flags, simulated.latch], [[], [], null]);
  const noForecast = run({ ...view(), forecast: null });
  assert.equal(noForecast.skipped, 'noForecast');
  assert.deepEqual(noForecast.flags, [], 'no flag is changed without a forecast');
});

// --- Task flags and their cycles (D4, §5.2.5) -------------------------------------------------------

const taskFlag = (result, key) => result.flags.find((flag) => flag.issueKey === key);

test('task flag: wanted from 5 min after the planned start while not started; never before', () => {
  const v = view({ tasks: [row('CAT', { plannedStart: at(0) })] });
  assert.equal(taskFlag(run(v, {}, T0 + (LATE_START_FLAG_MIN * MIN - 1)), 'TURN-22').wanted, false);
  const late = taskFlag(run(v, {}, T0 + LATE_START_FLAG_MIN * MIN), 'TURN-22');
  assert.equal(late.wanted, true);
  assert.equal(late.reason, 'notStartedOnTime');
  assert.equal(late.cycle, `TURN-15/flag/TURN-22/late/${Date.parse(at(-60))}`);
});

test('task flag: started or done means not wanted; reopened to To Do and late again is a new cycle', () => {
  const now = T0 + 20 * MIN;
  const started = run(view({ tasks: [row('CAT', { plannedStart: at(0), state: 'inProgress' })] }), {}, now);
  assert.deepEqual(taskFlag(started, 'TURN-22'), { issueKey: 'TURN-22', target: 'task', wanted: false, cycle: null, reason: null });
  assert.equal(taskFlag(run(view({ tasks: [row('CAT', { plannedStart: at(0), state: 'done' })] }), {}, now), 'TURN-22').wanted, false);

  const first = taskFlag(run(view({ tasks: [row('CAT', { plannedStart: at(0), statusChangedAt: null })] }), {}, now), 'TURN-22');
  const reopened = taskFlag(run(view({ tasks: [row('CAT', { plannedStart: at(0), statusChangedAt: at(15) })] }), {}, now), 'TURN-22');
  assert.equal(first.cycle, 'TURN-15/flag/TURN-22/late/initial');
  assert.equal(reopened.cycle, `TURN-15/flag/TURN-22/late/${Date.parse(at(15))}`);
  assert.notEqual(first.cycle, reopened.cycle, 'a new waiting period is a new cycle');
  assert.equal(reopened.wanted, true);
});

test('turnaround flag cycles follow episode and crossing; not wanted when within or closed', () => {
  const cycle = (result) => turnaroundFlag(result).cycle;
  assert.equal(cycle(run(view({ delayMin: 6 }))), 'TURN-15/flag/TURN-15/e1/x1');
  assert.equal(cycle(run(view({ delayMin: 6 }), openE1(5, 'TURN-15/e1/within/1'))), 'TURN-15/flag/TURN-15/e1/x2');
  assert.equal(cycle(run(view({ delayMin: 6 }), { ...openE1(), closedEpisodes: [1] })), 'TURN-15/flag/TURN-15/e2/x1');
  assert.equal(turnaroundFlag(run(view({ delayMin: 3 }), { ...openE1(), closedEpisodes: [1] })).cycle, null);
});

test('waitingSince: the last status change, or "initial"', () => {
  assert.equal(waitingSince({ statusChangedAt: at(5) }), String(Date.parse(at(5))));
  assert.equal(waitingSince({ statusChangedAt: null }), 'initial');
  assert.equal(waitingSince({ statusChangedAt: 'not a date' }), 'initial');
});

// --- History, cause, determinism ---------------------------------------------------------------------

test('history: order and duplicates do not matter; other turnarounds and stray ids are ignored', () => {
  const ids = ['TURN-15/e1/within/1', 'TURN-15/e1/worse/1/10', { effectId: 'TURN-15/e1/open', level: 5 }, 'TURN-15/e1/worse/1/10', 'TURN-99/e1/open', 'TURN-15/e3/within/1', 'garbage'];
  const episodes = deriveEpisodes(T, { known: known(...ids) });
  assert.deepEqual([...episodes.keys()], [1], 'episode 3 has no escalation, so it is not invented');
  const e1 = episodes.get(1);
  assert.deepEqual([e1.withinCount, e1.crossings, e1.worseLevels.get(1), e1.openLatchedOnly], [1, 1, 10, false]);
  const reversed = run(view({ delayMin: 7 }), { known: known(...ids.slice().reverse()) });
  assert.deepEqual(reversed, run(view({ delayMin: 7 }), { known: known(...ids) }));
});

test('determinism: the same inputs give the same decision, every time', () => {
  const v = view({ delayMin: 17, tasks: [row('CAT', { plannedStart: at(0) }), row('BOA')] });
  const history = openE1(5, 'TURN-15/e1/worse/1/10');
  assert.deepEqual(run(v, history, T0 + 30 * MIN), run(structuredClone(v), structuredClone(history), T0 + 30 * MIN));
});

test('cause: the first unfinished critical-path task with a delay report, overrun or late start', () => {
  const delay = { reasonLabel: 'Equipment not available', minutes: 12, reportedByName: 'Alex Kim' };
  const tasks = [
    row('CHK', { state: 'done', flags: ['lateStart'] }),
    row('FUE', { flags: ['lateStart'] }),
    row('CAT', { activeDelay: delay }),
    row('BOA', { flags: ['overrunning'] }),
  ];
  // FUE is late but not on the critical path; CHK is done.
  assert.deepEqual(escalationCause(view({ tasks, criticalPath: ['CHK', 'CAT', 'BOA'] })), {
    taskKey: 'TURN-22', code: 'CAT', name: 'Catering', kind: 'delayReported', delay,
  });
  assert.equal(escalationCause(view({ tasks, criticalPath: ['CHK', 'BOA'] })).kind, 'overrunning');
  assert.equal(escalationCause(view({ tasks, criticalPath: ['FUE', 'BOA'] })).kind, 'lateStart');
  assert.equal(escalationCause(view({ tasks: [row('CAT'), row('BOA')], criticalPath: ['CAT', 'BOA'] })), null);
  assert.equal(run(view({ delayMin: 6, tasks, criticalPath: ['CAT'] })).cause.code, 'CAT');
});

// --- Growth-comment interval (option C: at most one "delay growing" comment per 15 min) ----------

/** Episode 1 opened at `openedMin`, with more known effects (each `[effectId, writtenMin, level?]`). */
const timed = (openedMin, ...more) => ({
  known: [
    { effectId: 'TURN-15/e1/open', level: 5, at: at(openedMin) },
    { effectId: 'TURN-15/e1/turnaroundComment', at: at(openedMin) },
    ...more.map(([effectId, writtenMin, level]) => ({ effectId, at: writtenMin === null ? null : at(writtenMin), ...(level ? { level } : {}) })),
  ],
});

test('growth interval: 15 min from the opening; at 14:59 held (with the time it ends), at 15:00 said', () => {
  assert.equal(GROWTH_COMMENT_INTERVAL_MIN, 15);
  const held = run(view({ delayMin: 19 }), timed(0), T0 + 15 * MIN - 1000);
  assert.deepEqual(kinds(held), []);
  assert.equal(held.state.growthCommentHeldUntil, at(15));
  assert.equal(held.state.notifiedLevel, 5, 'nothing counted as said');
  const said = run(view({ delayMin: 19 }), timed(0), T0 + 15 * MIN);
  assert.deepEqual(kinds(said), ['TURN-15/e1/worse/1/15']);
  assert.equal(said.state.growthCommentHeldUntil, null);
});

test('growth interval: measured from the LATEST notice written (worse or "over again"), never from an evaluation', () => {
  const afterWorse = timed(0, ['TURN-15/e1/worse/1/10', 20]);
  assert.deepEqual(kinds(run(view({ delayMin: 26 }), afterWorse, T0 + 34 * MIN)), [], '14 min after the worse comment');
  assert.deepEqual(kinds(run(view({ delayMin: 26 }), afterWorse, T0 + 35 * MIN)), ['TURN-15/e1/worse/1/25']);
  // "over again" starts an interval; "within" does not.
  const again = timed(0, ['TURN-15/e1/within/1', 3], ['TURN-15/e1/crossedAgain/2', 4, 5]);
  assert.deepEqual(kinds(run(view({ delayMin: 12 }), again, T0 + 18 * MIN)), []);
  assert.deepEqual(kinds(run(view({ delayMin: 12 }), again, T0 + 19 * MIN)), ['TURN-15/e1/worse/2/10']);
  // The same inputs give the same answer, whatever ran in between (pure).
  assert.deepEqual(run(view({ delayMin: 12 }), again, T0 + 18 * MIN), run(view({ delayMin: 12 }), again, T0 + 18 * MIN));
});

test('growth interval: a big jump is held too, then said once at the level reached (no back-fill)', () => {
  assert.deepEqual(kinds(run(view({ delayMin: 63 }), timed(0), T0 + 5 * MIN)), []);
  assert.deepEqual(kinds(run(view({ delayMin: 63 }), timed(0), T0 + 15 * MIN)), ['TURN-15/e1/worse/1/60']);
});

test('growth interval: opening, recovery, "over again" and flags are never held', () => {
  // Recovery 1 min after the opening.
  const recovered = run(view({ delayMin: 2 }), timed(0), T0 + MIN);
  assert.deepEqual(kinds(recovered), ['TURN-15/e1/within/1']);
  assert.equal(turnaroundFlag(recovered).wanted, false);
  // Over again 1 min after recovering, 2 min after the opening.
  const crossed = run(view({ delayMin: 30 }), timed(0, ['TURN-15/e1/within/1', 1]), T0 + 2 * MIN);
  assert.deepEqual(kinds(crossed), ['TURN-15/e1/crossedAgain/2']);
  assert.equal(turnaroundFlag(crossed).wanted, true);
  // A new episode 1 min after episode 1's last comment.
  const closed = { known: timed(0, ['TURN-15/e1/worse/1/10', 15]).known, closedEpisodes: [1] };
  assert.deepEqual(kinds(run(view({ delayMin: 12 }), closed, T0 + 16 * MIN)), ['TURN-15/e2/open', 'TURN-15/e2/turnaroundComment']);
  // Episode 2's own interval starts at its creation.
  const second = { known: [...closed.known, { effectId: 'TURN-15/e2/open', level: 10, at: at(16) }, { effectId: 'TURN-15/e2/turnaroundComment', at: at(16) }], closedEpisodes: [1] };
  assert.deepEqual(kinds(run(view({ delayMin: 22 }), second, T0 + 30 * MIN)), []);
  assert.deepEqual(kinds(run(view({ delayMin: 22 }), second, T0 + 31 * MIN)), ['TURN-15/e2/worse/1/20']);
});

test('growth interval: an intended but unproven growth comment is completed, never replaced, and is not counted as said', () => {
  const pending = { effectId: 'TURN-15/e1/worse/1/15', at: at(15), pending: true };
  const history = { known: [...timed(0).known, pending] };
  // A retry 1 min later, the delay meanwhile much worse: the SAME id, stating the current delay.
  const retry = run(view({ delayMin: 32 }), history, T0 + 16 * MIN);
  assert.deepEqual(kinds(retry), ['TURN-15/e1/worse/1/15']);
  assert.equal(retry.effects[0].delayMin, 32);
  assert.equal(retry.effects[0].previousLevel, 5, 'the pending one does not count as said');
  // Recovered before the retry: no growth comment (the effects layer supersedes it), "within" at once.
  assert.deepEqual(kinds(run(view({ delayMin: 2 }), history, T0 + 16 * MIN)), ['TURN-15/e1/within/1']);
  // A pending comment for an earlier crossing is ignored.
  const old = { known: [...timed(0, ['TURN-15/e1/within/1', 2], ['TURN-15/e1/crossedAgain/2', 3, 5]).known, { ...pending, effectId: 'TURN-15/e1/worse/1/10' }] };
  assert.deepEqual(kinds(run(view({ delayMin: 12 }), old, T0 + 20 * MIN)), ['TURN-15/e1/worse/2/10']);
});

test('growth interval: records without a time (written before this change) hold nothing', () => {
  const legacy = openE1(5, 'TURN-15/e1/worse/1/10');
  assert.deepEqual(kinds(run(view({ delayMin: 16 }), legacy, T0)), ['TURN-15/e1/worse/1/15']);
});
