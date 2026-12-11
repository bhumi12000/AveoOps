/**
 * Detail view of one turnaround: the forecast against the schedule, the
 * critical path, and every task with its Jira status, dependencies (the
 * Blocks links read from Jira), planned and forecast times and slack.
 *
 * Everything shown is computed by the backend from the live Jira work items
 * each time the view loads or "Refresh" is pressed. Changing a task's status
 * in Jira and refreshing moves the forecast.
 *
 * The "What-if" card asks the backend for the forecast at a later time,
 * assuming nothing changes in Jira until then. That simulation is read-only
 * (the backend never saves it), and while it is shown the page is clearly
 * labelled and styled as simulated. Refresh or "Back to live" returns to the
 * live forecast.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { router } from '@forge/bridge';
import { callResolver } from '../lib/api';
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
  return (
    <div className="muted small">
      {verb} {formatTime(time)}
    </div>
  );
}

/**
 * The task table.
 * @param {{ tasks: Array<object> }} props
 */
function TaskTable({ tasks }) {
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
            <tr key={task.key} className={task.critical ? 'row-critical' : undefined}>
              <td>
                <strong>{task.code}</strong> {task.name}
                <div className="small">
                  <JiraLink issueKey={task.key} />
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
 * @param {{ turnaroundKey: string, created?: object, onBack: () => void }} props
 */
export default function TurnaroundDetail({ turnaroundKey, created, onBack }) {
  const [state, setState] = useState({ status: 'loading', view: null, error: null });
  // The simulated view, kept separately so the live view is never overwritten by it.
  const [whatIf, setWhatIf] = useState({ running: false, view: null, error: null });

  const load = useCallback(async () => {
    // A refresh always returns to the live forecast.
    setWhatIf({ running: false, view: null, error: null });
    setState((current) => ({ ...current, status: 'loading', error: null }));
    try {
      const view = await callResolver('getTurnaround', { key: turnaroundKey });
      setState({ status: 'done', view, error: null });
    } catch (error) {
      setState({ status: 'done', view: null, error: error.message });
    }
  }, [turnaroundKey]);

  useEffect(() => {
    load();
  }, [load]);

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
          <button type="button" className="secondary" onClick={load} disabled={state.status === 'loading'}>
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

          {view.forecastError && <div className="notice notice-fail">Forecast unavailable: {view.forecastError}</div>}
          {view.warnings.length > 0 && (
            <div className="notice notice-info">
              {view.warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
            </div>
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
              Dependencies are the Jira Blocks links. Status changes in Jira update the forecast on refresh.
            </p>
            {view.timesApproximated && (
              <p className="muted small">
                Times marked ≈ are approximations from when the status was changed in Jira, not recorded operational times.
                Crew task updates (Phase 2) will replace them.
              </p>
            )}
            <TaskTable tasks={view.tasks} />
          </section>
        </>
      )}
    </>
  );
}
