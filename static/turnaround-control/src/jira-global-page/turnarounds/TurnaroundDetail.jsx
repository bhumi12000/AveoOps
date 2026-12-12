/**
 * Detail view of one turnaround: the forecast against the schedule, the
 * critical path, and every task with its Jira status, dependencies (the
 * Blocks links read from Jira), planned and forecast times and slack.
 *
 * Everything shown is computed by the backend from the live Jira work items.
 *
 * Phase 2 adds:
 *   - the Live Dependency Map (SVG) above the table;
 *   - the task action drawer (Start / Complete / Report delay) for the
 *     selected task, from the map or the table;
 *   - automatic refresh (usePolling): a cheap change-token check every few
 *     seconds and a full Jira read when something changed or every 30 s.
 *     Background refreshes never show a spinner, and an answer that arrives
 *     after a newer one (an action's response, a manual refresh) is dropped.
 *
 * The browser clock may be wrong, so every view carries the server's
 * `observedAt`; the difference is kept as `clockOffsetMs` and used for the
 * "now" line and the time previews in the drawer.
 *
 * The "What-if" card asks the backend for the forecast at a later time,
 * assuming nothing changes in Jira until then. That simulation is read-only
 * (the backend never saves it), and while it is shown the page is clearly
 * labelled and styled as simulated. Refresh or "Back to live" returns to the
 * live forecast.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { router } from '@forge/bridge';
import { callResolver } from '../lib/api';
import { usePolling } from '../lib/usePolling';
import DependencyMap from './map/DependencyMap';
import TaskActionDrawer from './TaskActionDrawer';
import WhoCanHelpCard from './WhoCanHelpCard';
import {
  formatTime,
  formatDateTime,
  describeDelay,
  toLocalInputValue,
  STATE_LABELS,
  FLAG_LABELS,
  FLAG_HINTS,
  LOCAL_TIME_ZONE,
} from '../lib/format';
import StatusPill, { JiraStatusPill } from '../components/StatusPill';

/**
 * Phase 3: the escalation banner. Shown while a Delay Escalation is open,
 * and for problems AveoOps could not solve by itself (for example Jira
 * refusing to create the escalation).
 *
 * @param {{ escalation: object|null|undefined }} props
 */
function EscalationBanner({ escalation }) {
  if (!escalation) return null;
  const { escalated, status, escalationKey, openedAt, delayMin, turnaroundFlagged, waitingToWrite, problems } = escalation;
  return (
    <>
      {escalated && status === 'over' && (
        <div className="notice notice-fail escalation-banner" role="status">
          <p>
            <strong>Delay Escalation {escalationKey ? <JiraLink issueKey={escalationKey} /> : '(being created)'} open</strong>
            {openedAt ? ` since ${formatTime(openedAt)}` : ''}, predicted off-block {describeDelay(delayMin).text}.
            {turnaroundFlagged ? ' The turnaround is flagged in Jira.' : ''}
          </p>
          <p className="small">
            AveoOps comments on the escalation each time the delay grows by another 5 min, and when it drops back under 5 min. The duty manager
            closes it in Jira.
          </p>
        </div>
      )}
      {escalated && status === 'within' && (
        <div className="notice notice-pass escalation-banner" role="status">
          <strong>Back within threshold.</strong> Delay Escalation {escalationKey ? <JiraLink issueKey={escalationKey} /> : ''} stays open until
          someone closes it in Jira; predicted off-block {describeDelay(delayMin).text}.
        </div>
      )}
      {waitingToWrite > 0 && problems.length === 0 && (
        <p className="muted small">AveoOps is still writing {waitingToWrite === 1 ? 'an escalation update' : `${waitingToWrite} escalation updates`} to Jira.</p>
      )}
      {problems.length > 0 && (
        <div className="notice notice-warn">
          <p>
            <strong>AveoOps could not update Jira for this turnaround.</strong> It keeps retrying every few minutes.
          </p>
          {problems.map((problem) => (
            <p className="small" key={`${problem.at}-${problem.message}`}>
              {problem.message}
            </p>
          ))}
        </div>
      )}
    </>
  );
}

/** Quick what-if steps offered as buttons, in minutes from now. */
const WHAT_IF_STEPS = [10, 20, 30];

/** Opens a Jira work item in a new browser tab. */
function openInJira(key) {
  router.open(`/browse/${key}`).catch(() => {});
}

/**
 * Link-styled button that opens a work item in Jira.
 * @param {{ issueKey: string, children?: React.ReactNode }} props
 */
function JiraLink({ issueKey, children }) {
  return (
    <button type="button" className="link-button" onClick={() => openInJira(issueKey)} title={`Open ${issueKey} in Jira`}>
      {children ?? issueKey}
    </button>
  );
}

/**
 * One headline number.
 * @param {{ label: string, value: React.ReactNode, note?: React.ReactNode }} props
 */
function Tile({ label, value, note }) {
  return (
    <div className="tile">
      <div className="muted small">{label}</div>
      <div className="tile-value">{value}</div>
      {note && <div className="tile-note">{note}</div>}
    </div>
  );
}

/** Explains where an approximate time came from, on hover. */
const APPROX_HINT =
  'Approximated from when the work item last changed status category in Jira (statuscategorychangedate). ' +
  'This is when someone updated Jira, not a recorded operational time.';

/**
 * The actual start or finish under the forecast, when known.
 * @param {{ task: object }} props
 */
function ActualTimeNote({ task }) {
  const time = task.state === 'done' ? task.actualFinish : task.actualStart;
  if (!time || !task.timeSource) return null;
  const verb = task.state === 'done' ? 'finished' : 'started';
  if (task.timeSource === 'statusChange') {
    return (
      <div className="muted small">
        <span className="approx" title={APPROX_HINT}>
          {verb} ≈ {formatTime(time)}
        </span>
      </div>
    );
  }
  // Recorded by a crew member through AveoOps: show who.
  const name = task.state === 'done' ? task.finishedByName : task.startedByName;
  return (
    <div className="muted small">
      {verb} {formatTime(time)}
      {name ? ` by ${name}` : ''}
    </div>
  );
}

/**
 * The task table. Each row has an "Actions" button that selects the task (the
 * same as clicking its bar on the map).
 * @param {{ tasks: Array<object>, selectedKey: string|null, onSelect: (key: string) => void }} props
 */
function TaskTable({ tasks, selectedKey, onSelect }) {
  return (
    <div className="table-scroll">
      <table className="results">
        <thead>
          <tr>
            <th>Task</th>
            <th>Team</th>
            <th>Jira status</th>
            <th>Blocked by</th>
            <th>Planned</th>
            <th>Forecast</th>
            <th>Slack</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => (
            <tr
              key={task.key}
              className={[task.critical && 'row-critical', task.key === selectedKey && 'row-selected'].filter(Boolean).join(' ') || undefined}
            >
              <td>
                <strong>{task.code}</strong> {task.name}
                <div className="small">
                  <JiraLink issueKey={task.key} /> ·{' '}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => onSelect(task.key)}
                    aria-pressed={task.key === selectedKey}
                    title={`Show details and actions for ${task.code}`}
                  >
                    Actions
                  </button>
                  {task.critical && (
                    <>
                      {' '}
                      <StatusPill state="fail">Critical</StatusPill>
                    </>
                  )}
                  {task.flags.map((flag) => (
                    <React.Fragment key={flag}>
                      {' '}
                      <span title={FLAG_HINTS[flag]}>
                        <StatusPill state="warn">{FLAG_LABELS[flag] ?? flag}</StatusPill>
                      </span>
                    </React.Fragment>
                  ))}
                </div>
              </td>
              <td>{task.team}</td>
              <td>
                <JiraStatusPill status={task.status} />
              </td>
              <td>{task.blockedBy.length > 0 ? task.blockedBy.map((blocker) => blocker.code).join(', ') : <span className="muted">–</span>}</td>
              <td>
                {formatTime(task.plannedStart)}–{formatTime(task.plannedFinish)}
                <div className="muted small">{task.plannedDurationMin} min</div>
              </td>
              <td>
                {task.forecastStart ? `${formatTime(task.forecastStart)}–${formatTime(task.forecastFinish)}` : '–'}
                <ActualTimeNote task={task} />
              </td>
              <td>{task.slackMin === null ? <span className="muted">done</span> : `${task.slackMin} min`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The what-if controls: pick a later time (or a quick step) and run the
 * read-only simulation.
 *
 * @param {{
 *   active: boolean,
 *   running: boolean,
 *   error: string|null,
 *   onRun: (simulateAt: string) => void,
 *   onClear: () => void,
 * }} props
 */
function WhatIfCard({ active, running, error, onRun, onClear }) {
  // Default to 15 minutes from now, in the viewer's local time.
  const [value, setValue] = useState(() => toLocalInputValue(new Date(Date.now() + 15 * 60 * 1000)));

  /** Runs the simulation for a `datetime-local` value (local time). */
  const runFor = (localValue) => {
    const date = new Date(localValue);
    if (Number.isNaN(date.getTime())) return;
    onRun(date.toISOString());
  };

  /** Quick step: now + N minutes. */
  const runStep = (minutes) => {
    const localValue = toLocalInputValue(new Date(Date.now() + minutes * 60 * 1000));
    setValue(localValue);
    runFor(localValue);
  };

  return (
    <section className="card">
      <h3 className="flush">What-if delay simulation</h3>
      <p className="muted small">
        See the forecast at a later time if no task changes status in Jira until then: tasks not started become late starts,
        running tasks may overrun, and the delay flows through the Blocks links. Read-only: nothing is saved to Jira or AveoOps.
      </p>
      <div className="whatif-controls">
        <div className="field">
          <label htmlFor="whatif-time">Simulated time ({LOCAL_TIME_ZONE})</label>
          <input id="whatif-time" type="datetime-local" value={value} onChange={(event) => setValue(event.target.value)} />
        </div>
        <button type="button" onClick={() => runFor(value)} disabled={running || !value}>
          {running ? 'Simulating…' : 'Run what-if'}
        </button>
        {WHAT_IF_STEPS.map((minutes) => (
          <button key={minutes} type="button" className="secondary" onClick={() => runStep(minutes)} disabled={running}>
            +{minutes} min
          </button>
        ))}
        {active && (
          <button type="button" className="secondary" onClick={onClear} disabled={running}>
            Back to live
          </button>
        )}
      </div>
      {error && <p className="field-error">{error}</p>}
    </section>
  );
}


/**
 * "Live · updated 10:42", "Paused" or "Not updating since 10:40, retrying".
 * @param {{ status: object, simulation: boolean, receivedAt: number|null }} props
 */
function LiveStatus({ status, simulation, receivedAt }) {
  if (simulation) return <span className="live-status muted small">Live updates paused during the what-if</span>;
  const lastAt = status.lastSuccessAt ?? receivedAt;
  const last = lastAt ? formatTime(new Date(lastAt).toISOString()) : '–';
  if (status.failures > 0) {
    // After a couple of failures, say why: a removed permission or a deleted
    // work item will not fix itself, and "Retrying…" alone would hide that.
    const reason = status.failures >= 2 && status.lastError ? ` (${status.lastError})` : '';
    return (
      <span className="live-status small text-danger" role="status">
        Could not refresh; showing data from {last}{reason}. Retrying…
      </span>
    );
  }
  if (status.paused) return <span className="live-status muted small">Updates paused · last {last}</span>;
  return (
    <span className="live-status muted small" role="status">
      <span className="live-dot" aria-hidden="true" /> Live · updated {last}
    </span>
  );
}

/**
 * @param {{ turnaroundKey: string, created?: object, onBack: () => void }} props
 */
export default function TurnaroundDetail({ turnaroundKey, created, onBack }) {
  const [state, setState] = useState({ status: 'loading', view: null, error: null, receivedAt: null });
  // The simulated view, kept separately so the live view is never overwritten by it.
  const [whatIf, setWhatIf] = useState({ running: false, view: null, error: null });
  // Server clock minus browser clock, from the last view's `observedAt`.
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [selectedKey, setSelectedKey] = useState(null);
  const [actionBusy, setActionBusy] = useState(false);
  // Start offsets, delay reasons and limits for the drawer (static; loaded once).
  const [actionOptions, setActionOptions] = useState(null);
  // Why the options (delay reasons, limits) could not be loaded, if they could not.
  const [optionsError, setOptionsError] = useState(null);
  const drawerRef = useRef(null);

  // Every request for the live view takes a number; an answer is shown only if
  // no newer one was started or arrived meanwhile.
  const sequence = useRef(0);

  /** Shows a live view that just arrived from the backend. */
  const applyView = useCallback((view) => {
    const receivedAt = Date.now();
    setState({ status: 'done', view, error: null, receivedAt });
    const observedMs = Date.parse(view.observedAt ?? '');
    if (Number.isFinite(observedMs)) setClockOffsetMs(observedMs - receivedAt);
  }, []);

  /**
   * Reads the live view. In the background (polling) there is no spinner, and
   * a failure is thrown to the scheduler (which backs off) while the last view
   * stays on screen.
   */
  const fetchLive = useCallback(
    async ({ background }) => {
      const id = ++sequence.current;
      if (!background) setState((current) => ({ ...current, status: 'loading', error: null }));
      try {
        const view = await callResolver('getTurnaround', { key: turnaroundKey });
        if (id !== sequence.current) return undefined; // a newer view is already on its way or shown
        applyView(view);
        return { rev: view.revision ?? null };
      } catch (error) {
        if (background) throw error;
        if (id === sequence.current) setState((current) => ({ ...current, status: 'done', error: error.message }));
        return undefined;
      }
    },
    [turnaroundKey, applyView],
  );

  const polling = usePolling({
    enabled: Boolean(state.view),
    checkRevision: async () => (await callResolver('getTurnaroundRevision', { key: turnaroundKey })).rev,
    refresh: () => fetchLive({ background: true }),
    completed: state.view?.state === 'completed',
    pauses: { whatIf: Boolean(whatIf.view), action: actionBusy },
  });
  const { markRefreshed } = polling;

  /** First load and the Refresh button: back to live, with a spinner. */
  const load = useCallback(async () => {
    setWhatIf({ running: false, view: null, error: null });
    const result = await fetchLive({ background: false });
    if (result) markRefreshed(result);
  }, [fetchLive, markRefreshed]);

  useEffect(() => {
    load();
  }, [load]);

  // The delay reasons come from the server (one list for the page, the panel
  // and Rovo). Without them a delay cannot be reported, so a failure is shown
  // in the drawer with a retry, rather than leaving an empty reason list.
  const loadActionOptions = useCallback(() => {
    setOptionsError(null);
    callResolver('getTaskActionOptions')
      .then(setActionOptions)
      .catch((error) => {
        setActionOptions(null);
        setOptionsError(error?.message ?? 'The delay reasons could not be loaded.');
      });
  }, []);

  useEffect(() => {
    loadActionOptions();
  }, [loadActionOptions]);

  /** An action's response carries the refreshed view: show it straight away. */
  const onActionResult = useCallback(
    (response) => {
      if (!response?.view) return;
      sequence.current += 1; // any poll started before the action is now stale
      applyView(response.view);
      markRefreshed({ rev: response.view.revision ?? null });
    },
    [applyView, markRefreshed],
  );

  const selectTask = useCallback((key) => setSelectedKey((current) => (current === key ? null : key)), []);

  // Selecting from the table scrolls the drawer (under the map) into view.
  useEffect(() => {
    if (selectedKey) drawerRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [selectedKey]);

  const runWhatIf = useCallback(
    async (simulateAt) => {
      setWhatIf((current) => ({ ...current, running: true, error: null }));
      try {
        const view = await callResolver('simulateTurnaround', { key: turnaroundKey, simulateAt });
        setWhatIf({ running: false, view, error: null });
      } catch (error) {
        setWhatIf((current) => ({ ...current, running: false, error: error.details?.fieldErrors?.simulateAt ?? error.message }));
      }
    },
    [turnaroundKey],
  );

  const clearWhatIf = () => setWhatIf({ running: false, view: null, error: null });

  // Show the simulation while one is active, otherwise the live view.
  const view = whatIf.view ?? state.view;
  const simulation = whatIf.view?.simulation ?? null;
  const delay = describeDelay(view?.forecast?.delayMin);
  const nameByCode = new Map((view?.tasks ?? []).map((task) => [task.code, task.name]));
  const simLabel = (label) => (simulation ? `${label} (what-if)` : label);
  const selectedTask = view?.tasks.find((task) => task.key === selectedKey) ?? null;

  return (
    <>
      <header className="page-header">
        <div>
          <button type="button" className="link-button" onClick={onBack}>
            ← All turnarounds
          </button>
          <h2 className="section-title">
            {view ? `${view.flightNumber} · ${view.aircraft?.registration ?? ''} · Stand ${view.stand}` : turnaroundKey}
            {simulation && (
              <>
                {' '}
                <StatusPill state="sim">What-if</StatusPill>
              </>
            )}
          </h2>
          {view && (
            <p className="muted">
              {[view.aircraft?.aircraftType, view.aircraft?.operator].filter(Boolean).join(', ')}
              {view.aircraft?.objectKey ? ` · Assets ${view.aircraft.objectKey}` : ''} · <JiraLink issueKey={view.key} /> ·
              times in {LOCAL_TIME_ZONE}
            </p>
          )}
        </div>
        <div className="card-actions">
          {state.view && <LiveStatus status={polling.status} simulation={Boolean(simulation)} receivedAt={state.receivedAt} />}
          <button type="button" className="secondary" onClick={load} disabled={state.status === 'loading' || actionBusy}>
            {state.status === 'loading' ? 'Refreshing…' : simulation ? 'Refresh (live)' : 'Refresh'}
          </button>
        </div>
      </header>

      {created && (
        <div className="notice notice-pass">
          Created <strong>{created.key}</strong> with {created.taskCount} tasks and {created.linkCount} links using the{' '}
          {created.templateName} template. Dependency check: {created.dependencyCheck.found} of {created.dependencyCheck.expected} Blocks
          links confirmed in Jira.
          {created.taskLinkMode !== 'parent' && ' Tasks are attached to the turnaround with Relates links (see the setup note).'}
        </div>
      )}

      {state.error && <div className="notice notice-fail">{state.error}</div>}
      {state.status === 'loading' && !view && <p className="muted">Reading the turnaround from Jira…</p>}

      {simulation && (
        <div className="notice notice-sim" role="status">
          <p>
            <strong>What-if simulation, not live.</strong> Forecast for <strong>{formatDateTime(simulation.simulatedAt)}</strong> (
            {simulation.aheadMin} min ahead), assuming no task changes status in Jira until then.
          </p>
          <p className="small">
            Based on Jira as read at {formatTime(simulation.observedAt)}. Read-only: nothing was saved to Jira, the forecast cache or the
            turnaround list.
          </p>
        </div>
      )}

      {view && (
        <>
          <div className={simulation ? 'tiles tiles-sim' : 'tiles'}>
            <Tile label="Scheduled on-block" value={formatTime(view.scheduledOnBlock)} note={formatDateTime(view.scheduledOnBlock)} />
            <Tile label="Scheduled off-block" value={formatTime(view.scheduledOffBlock)} note={`Planned ${formatTime(view.plannedOffBlock)}`} />
            <Tile
              label={simLabel('Predicted off-block')}
              value={view.forecast ? formatTime(view.forecast.predictedOffBlock) : '–'}
              note={<StatusPill state={delay.tone}>{delay.text}</StatusPill>}
            />
            <Tile label={simLabel('Turnaround')} value={STATE_LABELS[view.state] ?? view.state} note={<JiraStatusPill status={view.jiraStatus} />} />
          </div>

          {/* Phase 3: the live escalation state (never part of a what-if). */}
          {!simulation && <EscalationBanner escalation={state.view?.escalation} />}

          {view.forecastError && <div className="notice notice-fail">Forecast unavailable: {view.forecastError}</div>}
          {view.warnings.length > 0 && (
            <div className="notice notice-info">
              {view.warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
            </div>
          )}

          {/* The map draws its own card, header and legend. With no tasks there
              is nothing to draw; the task card below explains why. */}
          {view.tasks.length > 0 && (
            <DependencyMap
              view={view}
              simulatedAt={simulation?.simulatedAt ?? null}
              clockOffsetMs={clockOffsetMs}
              selectedKey={selectedKey}
              onSelect={selectTask}
            />
          )}

          {selectedTask && (
            <div ref={drawerRef}>
              <TaskActionDrawer
                task={selectedTask}
                tasks={view.tasks}
                turnaroundKey={view.key}
                options={actionOptions}
                optionsError={optionsError}
                onRetryOptions={loadActionOptions}
                clockOffsetMs={clockOffsetMs}
                readOnly={Boolean(simulation) || view.state === 'completed'}
                onResult={onActionResult}
                onBusyChange={setActionBusy}
                onClose={() => setSelectedKey(null)}
              />
            </div>
          )}

          {/* Only for a live, late turnaround: a what-if delay needs no helpers. */}
          {!simulation && view.state !== 'completed' && view.forecast?.delayMin >= 1 && (
            <WhoCanHelpCard turnaroundKey={view.key} onOpenTask={openInJira} />
          )}

          <WhatIfCard active={Boolean(simulation)} running={whatIf.running} error={whatIf.error} onRun={runWhatIf} onClear={clearWhatIf} />

          {view.forecast && view.forecast.criticalPath.length > 0 && (
            <section className="card">
              <h3 className="flush">{simLabel('Critical path')}</h3>
              <p className="muted small">The chain of tasks that decides the off-block time. Any delay here delays departure.</p>
              <ol className="chain">
                {view.forecast.criticalPath.map((code) => (
                  <li key={code}>
                    <strong>{code}</strong> {nameByCode.get(code)}
                  </li>
                ))}
              </ol>
            </section>
          )}

          <section className="card">
            <h3 className="flush">{simLabel('Ground tasks')}</h3>
            <p className="muted small">
              Dependencies are the Jira Blocks links. The page refreshes by itself when a task changes, in AveoOps or in Jira.
            </p>
            {view.timesApproximated && (
              <p className="muted small">
                Times marked ≈ are approximations from when the status was changed in Jira, not recorded operational times. Starting and
                completing tasks here records exact times.
              </p>
            )}
            {view.tasks.length === 0 ? (
              <p className="notice notice-warn">
                AveoOps found no ground tasks for this turnaround in Jira. They may have been deleted, or you may not have permission to see
                them. Open {view.key} in Jira to check.
              </p>
            ) : (
              <TaskTable tasks={view.tasks} selectedKey={selectedKey} onSelect={selectTask} />
            )}
          </section>
        </>
      )}
    </>
  );
}
