/**
 * React hook that keeps an open turnaround fresh, using the pure scheduler in
 * pollingScheduler.js (unit tested). It adds the browser parts:
 *   - pauses while the tab is hidden (`visibilitychange`), and reloads at
 *     once when it becomes visible again;
 *   - pauses for the reasons the page passes in (what-if shown, action running);
 *   - reports "last updated" and how many polls in a row have failed.
 *
 * The callbacks are read through refs, so the scheduler is created once and
 * always calls the latest functions without restarting.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPollingScheduler } from './pollingScheduler';

/**
 * @param {object} params
 * @param {boolean} params.enabled Start polling (for example, once the first view has loaded).
 * @param {() => Promise<string|null>} params.checkRevision
 * @param {() => Promise<{ rev?: string|null }|void>} params.refresh Background reload; must not show a spinner.
 * @param {boolean} [params.completed] The turnaround is completed: slow mode.
 * @param {Record<string, boolean>} [params.pauses] Extra pause reasons, e.g. `{ whatIf: true, action: false }`.
 * @returns {{ status: { failures: number, lastSuccessAt: number|null, lastError: string|null, inFlight: boolean, paused: boolean },
 *   markRefreshed: (info: { rev?: string|null }) => void, refreshNow: () => Promise<void> }}
 */
export function usePolling({ enabled, checkRevision, refresh, completed = false, pauses = {} }) {
  const checkRef = useRef(checkRevision);
  const refreshRef = useRef(refresh);
  checkRef.current = checkRevision;
  refreshRef.current = refresh;

  const [status, setStatus] = useState({ failures: 0, lastSuccessAt: null, lastError: null, inFlight: false, paused: false });
  const schedulerRef = useRef(null);
  if (schedulerRef.current === null) {
    schedulerRef.current = createPollingScheduler({
      checkRevision: () => checkRef.current(),
      refresh: () => refreshRef.current(),
      onStatus: setStatus,
    });
  }
  const scheduler = schedulerRef.current;

  // Start and stop with the component (and the `enabled` switch).
  useEffect(() => {
    if (!enabled) return undefined;
    scheduler.start();
    return () => scheduler.stop();
  }, [enabled, scheduler]);

  // Hidden tabs do not poll; coming back reloads straight away.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') scheduler.pause('hidden');
      else scheduler.resume('hidden', { reloadNow: true });
    };
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [scheduler]);

  // Page-specific pause reasons. Only reasons that changed are applied, so
  // ending an action does not also "resume" (and reload for) the what-if.
  const previousPauses = useRef({});
  const pauseKey = Object.entries(pauses)
    .map(([reason, active]) => `${reason}:${active ? 1 : 0}`)
    .join(',');
  useEffect(() => {
    for (const [reason, active] of Object.entries(pauses)) {
      const wasActive = Boolean(previousPauses.current[reason]);
      if (Boolean(active) === wasActive) continue;
      // Leaving a what-if returns to live data immediately.
      if (active) scheduler.pause(reason);
      else scheduler.resume(reason, { reloadNow: reason === 'whatIf' });
    }
    previousPauses.current = { ...pauses };
    // `pauses` is a new object each render; `pauseKey` captures its content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pauseKey, scheduler]);

  useEffect(() => scheduler.setCompleted(completed), [completed, scheduler]);

  const markRefreshed = useCallback((info) => scheduler.markRefreshed(info ?? {}), [scheduler]);
  const refreshNow = useCallback(() => scheduler.refreshNow(), [scheduler]);
  return { status, markRefreshed, refreshNow };
}
