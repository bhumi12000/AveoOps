/**
 * Polling for the live turnaround view, as a small scheduler with no React and
 * no browser APIs (timers and the clock are passed in), so its rules are unit
 * tested (tests/polling.test.mjs). lib/usePolling.js connects it to React.
 *
 * Two tiers (docs/PHASE2_ARCHITECTURE.md, section 7.3):
 *   - every few seconds, a cheap change check: `checkRevision()` reads the
 *     turnaround's change token from Forge storage (no Jira call);
 *   - a full reload from Jira (`refresh()`) only when the token changed, or
 *     when the last full reload is older than `fullMs` (to catch status
 *     changes made directly in Jira, and the forecast moving with the clock).
 *
 * Safety rules:
 *   - never more than one request in flight (each tick schedules the next
 *     only after it finished: chained timers, not setInterval);
 *   - paused while any pause reason is active (tab hidden, what-if shown,
 *     action in flight); resuming can force an immediate reload;
 *   - errors back off (5 s, 15 s, 30 s, 60 s, then every 2 min) and recover
 *     on the next success;
 *   - once the turnaround is completed, only a slow full reload remains.
 */

export const POLLING_DEFAULTS = Object.freeze({
  checkMs: 5 * 1000,
  fullMs: 30 * 1000,
  completedMs: 120 * 1000,
  backoffMs: Object.freeze([5 * 1000, 15 * 1000, 30 * 1000, 60 * 1000, 120 * 1000]),
});

/**
 * @param {object} params
 * @param {() => Promise<string|null>} params.checkRevision Current change token.
 * @param {() => Promise<{ rev?: string|null }|void>} params.refresh Full reload; returns the token it saw.
 * @param {(status: { failures: number, lastSuccessAt: number|null, inFlight: boolean, paused: boolean }) => void} [params.onStatus]
 * @param {() => number} [params.now]
 * @param {(fn: () => void, ms: number) => unknown} [params.setTimer]
 * @param {(handle: unknown) => void} [params.clearTimer]
 * @param {Partial<typeof POLLING_DEFAULTS>} [params.options]
 */
export function createPollingScheduler({
  checkRevision,
  refresh,
  onStatus = () => {},
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
  options = {},
}) {
  const config = { ...POLLING_DEFAULTS, ...options };
  let running = false;
  let timer = null;
  let inFlight = false;
  let forceWhenFree = false;
  let completed = false;
  let failures = 0;
  let lastRev; // undefined = unknown, so the first check reloads
  let lastFullAt = Number.NEGATIVE_INFINITY;
  let lastSuccessAt = null;
  // The message of the most recent failure, so the page can say WHY it is
  // not updating (for example a permission removed), not just "retrying".
  let lastError = null;
  const pauses = new Set();

  const report = () => onStatus({ failures, lastSuccessAt, lastError, inFlight, paused: pauses.size > 0 });

  const cancel = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  const nextDelay = () => {
    if (failures > 0) return config.backoffMs[Math.min(failures - 1, config.backoffMs.length - 1)];
    return completed ? config.completedMs : config.checkMs;
  };

  const schedule = (delay) => {
    cancel();
    if (!running || pauses.size > 0) return;
    timer = setTimer(() => {
      timer = null;
      void tick(false);
    }, delay);
  };

  /** One polling step. `force` reloads from Jira without checking the token first. */
  async function tick(force) {
    if (!running || pauses.size > 0) return;
    if (inFlight) {
      // Never overlap: remember the request and run it when the current one ends.
      forceWhenFree = forceWhenFree || force;
      return;
    }
    // This tick replaces any timer still waiting; the next one is set when it ends.
    cancel();
    inFlight = true;
    report();
    try {
      const fullDue = now() - lastFullAt >= (completed ? config.completedMs : config.fullMs);
      let reload = force || fullDue;
      let rev;
      // A completed turnaround skips the change check and waits for the slow reload.
      if (!reload && !completed) {
        rev = await checkRevision();
        reload = rev !== lastRev;
      }
      if (reload) {
        const result = await refresh();
        lastFullAt = now();
        if (result && 'rev' in result) lastRev = result.rev;
        else if (rev !== undefined) lastRev = rev;
      }
      failures = 0;
      lastError = null;
      lastSuccessAt = now();
    } catch (error) {
      failures += 1;
      lastError = typeof error?.message === 'string' && error.message !== '' ? error.message : null;
    } finally {
      inFlight = false;
      report();
    }
    if (forceWhenFree) {
      forceWhenFree = false;
      void tick(true);
      return;
    }
    schedule(nextDelay());
  }

  return {
    /** Starts polling. Call markRefreshed first with the view already shown. */
    start() {
      if (running) return;
      running = true;
      schedule(nextDelay());
    },
    stop() {
      running = false;
      cancel();
    },
    /** Pauses for a reason ('hidden', 'whatIf', 'action'); several can be active. */
    pause(reason) {
      pauses.add(reason);
      cancel();
      report();
    },
    /**
     * Ends one pause reason. When none is left, polling continues, reloading
     * immediately if `reloadNow` (for example, the tab became visible again).
     */
    resume(reason, { reloadNow = false } = {}) {
      pauses.delete(reason);
      report();
      if (pauses.size > 0 || !running) return;
      if (reloadNow) void tick(true);
      else schedule(nextDelay());
    },
    /** Reloads from Jira now (Refresh button); queued if a request is in flight. */
    refreshNow() {
      return tick(true);
    },
    /** Tells the scheduler a fresh view arrived another way (first load, an action's response). */
    markRefreshed({ rev, at = now() } = {}) {
      if (rev !== undefined) lastRev = rev;
      lastFullAt = at;
      lastSuccessAt = at;
      failures = 0;
      report();
      if (running && pauses.size === 0 && !inFlight) schedule(nextDelay());
    },
    /** A completed turnaround only needs a slow reload. */
    setCompleted(value) {
      const changed = completed !== Boolean(value);
      completed = Boolean(value);
      if (changed && running && pauses.size === 0 && !inFlight) schedule(nextDelay());
    },
    /** For tests and the status label. */
    state: () => ({ running, inFlight, failures, lastError, paused: [...pauses], completed, lastRev, lastFullAt, lastSuccessAt, scheduled: timer !== null }),
  };
}
