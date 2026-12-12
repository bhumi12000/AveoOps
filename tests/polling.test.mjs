/**
 * The polling scheduler (static/.../lib/pollingScheduler.js) with a fake clock
 * and fake timers: two tiers, no overlapping requests, pauses, backoff and the
 * slow mode for completed turnarounds.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPollingScheduler, POLLING_DEFAULTS } from '../static/turnaround-control/src/jira-global-page/lib/pollingScheduler.js';

/** A fake world: a clock, a timer queue, and backend calls that can be held or made to fail. */
function harness() {
  let clock = 1_000_000;
  const timers = [];
  const calls = { check: 0, refresh: 0 };
  const world = { rev: 'r1', checkFails: 0, refreshFails: 0, holdRefresh: null };
  const scheduler = createPollingScheduler({
    now: () => clock,
    setTimer: (fn, ms) => {
      const handle = { fn, due: clock + ms, ms, cancelled: false };
      timers.push(handle);
      return handle;
    },
    clearTimer: (handle) => {
      handle.cancelled = true;
    },
    checkRevision: async () => {
      calls.check += 1;
      if (world.checkFails > 0) {
        world.checkFails -= 1;
        throw new Error('check failed');
      }
      return world.rev;
    },
    refresh: async () => {
      calls.refresh += 1;
      if (world.holdRefresh) await world.holdRefresh;
      if (world.refreshFails > 0) {
        world.refreshFails -= 1;
        throw new Error('refresh failed');
      }
      return { rev: world.rev };
    },
  });
  /** The next live timer, or null. */
  const pending = () => timers.filter((timer) => !timer.cancelled && !timer.fired);
  /** Advances the clock to the next timer and runs it, letting its promises settle. */
  async function step() {
    const [next] = pending().sort((a, b) => a.due - b.due);
    if (!next) return null;
    clock = next.due;
    next.fired = true;
    next.fn();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    return next.ms;
  }
  return { scheduler, world, calls, step, pending, advance: (ms) => (clock += ms), now: () => clock };
}

test('tier 1: a cheap check every 5 s; no Jira reload while nothing changed', async () => {
  const h = harness();
  h.scheduler.markRefreshed({ rev: 'r1' });
  h.scheduler.start();
  assert.equal(await h.step(), POLLING_DEFAULTS.checkMs);
  assert.equal(await h.step(), POLLING_DEFAULTS.checkMs);
  assert.deepEqual(h.calls, { check: 2, refresh: 0 });
});

test('a new change token triggers one full reload', async () => {
  const h = harness();
  h.scheduler.markRefreshed({ rev: 'r1' });
  h.scheduler.start();
  await h.step();
  h.world.rev = 'r2';
  await h.step();
  assert.equal(h.calls.refresh, 1);
  await h.step();
  assert.equal(h.calls.refresh, 1, 'the token is remembered');
});

test('tier 2: a full reload every 30 s even without changes (direct Jira edits, the clock)', async () => {
  const h = harness();
  h.scheduler.markRefreshed({ rev: 'r1' });
  h.scheduler.start();
  for (let index = 0; index < 6; index += 1) await h.step(); // 30 s of 5 s ticks
  assert.equal(h.calls.refresh, 1);
  assert.equal(h.calls.check, 5, 'the 30-second tick reloads instead of checking');
});

test('never two requests at once: a refresh during a slow reload waits for it', async () => {
  const h = harness();
  h.scheduler.markRefreshed({ rev: 'r1' });
  h.scheduler.start();
  let release;
  h.world.holdRefresh = new Promise((resolve) => {
    release = resolve;
  });
  const first = h.scheduler.refreshNow();
  const second = h.scheduler.refreshNow(); // a second click while the first is in flight
  assert.equal(h.calls.refresh, 1);
  assert.equal(h.pending().length, 0, 'nothing else scheduled while in flight');
  h.world.holdRefresh = null;
  release();
  await first;
  await second;
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
  assert.equal(h.calls.refresh, 2, 'the queued refresh runs after, not alongside');
  assert.equal(h.pending().length, 1);
});

test('paused while hidden, in a what-if or during an action; resuming can reload at once', async () => {
  const h = harness();
  h.scheduler.markRefreshed({ rev: 'r1' });
  h.scheduler.start();
  h.scheduler.pause('hidden');
  h.scheduler.pause('whatIf');
  assert.equal(h.pending().length, 0);
  h.scheduler.resume('hidden', { reloadNow: true });
  assert.equal(h.calls.refresh, 0, 'still paused for the what-if');
  h.scheduler.resume('whatIf', { reloadNow: true });
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
  assert.equal(h.calls.refresh, 1);
  assert.equal(h.pending().length, 1);
});

test('errors back off and recover', async () => {
  const h = harness();
  h.scheduler.markRefreshed({ rev: 'r1' });
  h.scheduler.start();
  h.world.checkFails = 3;
  assert.equal(await h.step(), POLLING_DEFAULTS.checkMs);
  assert.equal(h.scheduler.state().failures, 1);
  assert.equal(await h.step(), POLLING_DEFAULTS.backoffMs[0]);
  assert.equal(await h.step(), POLLING_DEFAULTS.backoffMs[1]);
  assert.equal(h.scheduler.state().failures, 3);
  assert.equal(h.scheduler.state().lastError, 'check failed', 'the reason is kept, so the page can show it');
  assert.equal(h.pending()[0].ms, POLLING_DEFAULTS.backoffMs[2]);
  await h.step();
  assert.equal(h.scheduler.state().failures, 0, 'a success resets the backoff');
  assert.equal(h.scheduler.state().lastError, null, 'and clears the reason');
  assert.equal(h.pending()[0].ms, POLLING_DEFAULTS.checkMs);
});

test('a completed turnaround only reloads slowly, without change checks', async () => {
  const h = harness();
  h.scheduler.markRefreshed({ rev: 'r1' });
  h.scheduler.setCompleted(true);
  h.scheduler.start();
  assert.equal(await h.step(), POLLING_DEFAULTS.completedMs);
  assert.deepEqual(h.calls, { check: 0, refresh: 1 });
});

test('stop cancels everything; markRefreshed after an action restarts the clock', async () => {
  const h = harness();
  h.scheduler.markRefreshed({ rev: 'r1' });
  h.scheduler.start();
  h.scheduler.stop();
  assert.equal(h.pending().length, 0);
  assert.equal(await h.step(), null);

  const g = harness();
  g.scheduler.markRefreshed({ rev: 'r1' });
  g.scheduler.start();
  for (let index = 0; index < 5; index += 1) await g.step(); // 25 s
  g.scheduler.markRefreshed({ rev: 'r9' }); // an action's response just arrived
  g.world.rev = 'r9';
  await g.step();
  await g.step();
  assert.equal(g.calls.refresh, 0, 'the full-reload timer restarted from the action');
});
