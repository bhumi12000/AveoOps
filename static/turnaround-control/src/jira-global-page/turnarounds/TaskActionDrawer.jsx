/**
 * The selected task's details and crew actions, shown under the map:
 *   - Start: pick now, 2, 5 or 10 minutes ago; the resulting start time is
 *     shown before confirming. The server takes the time from its own clock.
 *   - Complete: recorded at the moment the server receives it.
 *   - Report delay: reason, minutes and an optional note; adds one Jira comment.
 *
 * Starting a task whose blockers are not Done is a soft block: the server
 * refuses with the list of open blockers, and "Start anyway" sends the same
 * request again with an explicit confirmation, which is recorded.
 *
 * Duplicate-click protection: the buttons are disabled while a request runs,
 * and each confirmed click has one request id. If the network drops, "Try
 * again" re-sends the same id, so the server can never apply it twice.
 */
import React, { useEffect, useState } from 'react';
import { callResolver, ResolverError } from '../lib/api';
import { formatTime, describeOffset, STATE_LABELS, FLAG_LABELS, FLAG_HINTS } from '../lib/format';
import StatusPill, { JiraStatusPill } from '../components/StatusPill';

/** A fresh id for one confirmed click (Custom UI runs on https, so randomUUID is available). */
const newRequestId = () => crypto.randomUUID();

const RESOLVERS = { start: 'startTask', complete: 'completeTask', reportDelay: 'reportDelay' };
const ACTION_NAMES = { start: 'Start', complete: 'Complete', reportDelay: 'Report delay' };

/** Re-renders every 15 s so time previews ("will be recorded as 10:39") stay current. */
function useTicker(intervalMs = 15000) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
}

/**
 * @param {{
 *   task: object, tasks: Array<object>, turnaroundKey: string, options: object|null,
 *   clockOffsetMs: number, readOnly: boolean,
 *   onResult: (response: object) => void, onBusyChange: (busy: boolean) => void, onClose: () => void,
 * }} props
 */
export default function TaskActionDrawer({ task, tasks, turnaroundKey, options, optionsError, onRetryOptions, clockOffsetMs, readOnly, onResult, onBusyChange, onClose }) {
  useTicker();
  const serverNow = () => Date.now() + clockOffsetMs;

  const [offset, setOffset] = useState(0);
  const [delay, setDelay] = useState({ reasonCode: '', minutes: '10', note: '' });
  const [busy, setBusy] = useState(null); // the action running, or null
  const [result, setResult] = useState(null); // { tone, text, warnings[] }
  const [error, setError] = useState(null); // { text, fieldErrors, code, openBlockers, retry }

  // A different task resets the forms and messages.
  useEffect(() => {
    setOffset(0);
    setDelay({ reasonCode: '', minutes: '10', note: '' });
    setResult(null);
    setError(null);
  }, [task.key]);

  /**
   * Sends one action. `attempt` carries the request id, so a retry after a
   * network failure reuses it.
   */
  async function send(attempt) {
    setBusy(attempt.action);
    onBusyChange(true);
    setError(null);
    setResult(null);
    try {
      const response = await callResolver(RESOLVERS[attempt.action], attempt.payload);
      onResult(response);
      setResult({
        tone: response.outcome === 'applied' ? 'pass' : 'info',
        text: response.message ?? successText(attempt.action, response),
        warnings: response.warnings ?? [],
      });
      if (attempt.action === 'reportDelay' && response.outcome === 'applied') setDelay({ reasonCode: '', minutes: '10', note: '' });
    } catch (caught) {
      if (caught instanceof ResolverError) {
        // The server answered and refused: nothing was changed.
        setError({ text: caught.message, ...caught.details, attempt });
      } else {
        // No answer (network): the same request id can be sent again safely.
        setError({ text: `${ACTION_NAMES[attempt.action]} did not get through (${caught.message}).`, retry: attempt });
      }
    } finally {
      setBusy(null);
      onBusyChange(false);
    }
  }

  const base = () => ({ turnaroundKey, taskKey: task.key, requestId: newRequestId() });
  const start = (confirmOutOfSequence = false) =>
    send({ action: 'start', payload: { ...base(), startOffsetMin: offset, ...(confirmOutOfSequence ? { confirmOutOfSequence: true } : {}) } });
  const complete = () => send({ action: 'complete', payload: base() });
  const reportDelay = (event) => {
    event.preventDefault();
    send({
      action: 'reportDelay',
      payload: { ...base(), reasonCode: delay.reasonCode, minutes: Number(delay.minutes), note: delay.note.trim() || undefined },
    });
  };

  const blockers = task.blockedBy.map((blocker) => tasks.find((candidate) => candidate.key === blocker.key)).filter(Boolean);
  const openBlockers = blockers.filter((blocker) => blocker.state !== 'done');
  const hasRecordedStart = task.timeSource === 'recorded' && Boolean(task.actualStart);
  const canStart = task.state === 'notStarted' || (task.state === 'inProgress' && !hasRecordedStart);
  const canComplete = task.state === 'inProgress';
  const canDelay = task.state !== 'done';
  const fieldErrors = error?.fieldErrors ?? {};
  const startPreview = formatTime(new Date(serverNow() - offset * 60000).toISOString());
  const delayMinutes = Number(delay.minutes);
  const delayPreview = Number.isInteger(delayMinutes) && delayMinutes > 0 ? formatTime(new Date(serverNow() + delayMinutes * 60000).toISOString()) : null;

  return (
    <section className="card drawer" aria-label={`Actions for ${task.code} ${task.name}`}>
      <div className="card-header">
        <div>
          <h3 className="flush">
            {task.code} · {task.name}
          </h3>
          <p className="muted small">
            {task.team} · <JiraStatusPill status={task.status} /> · {STATE_LABELS[task.state]}
            {task.critical && (
              <>
                {' '}
                · <StatusPill state="fail">Critical</StatusPill>
              </>
            )}
          </p>
        </div>
        <button type="button" className="secondary" onClick={onClose} aria-label="Close task actions">
          Close
        </button>
      </div>

      <dl className="facts">
        <div>
          <dt>Planned</dt>
          <dd>
            {formatTime(task.plannedStart)}–{formatTime(task.plannedFinish)} ({task.plannedDurationMin} min)
          </dd>
        </div>
        <div>
          <dt>Forecast</dt>
          <dd>
            {task.forecastStart ? `${formatTime(task.forecastStart)}–${formatTime(task.forecastFinish)}` : '–'}
            {task.slackMin !== null && ` · slack ${task.slackMin} min`}
          </dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>{describeActual(task, 'start')}</dd>
        </div>
        <div>
          <dt>Finished</dt>
          <dd>{describeActual(task, 'finish')}</dd>
        </div>
        <div>
          <dt>Waits for</dt>
          <dd>
            {blockers.length === 0
              ? 'Nothing (first task)'
              : blockers.map((blocker) => `${blocker.code} (${STATE_LABELS[blocker.state] ?? blocker.state})`).join(', ')}
          </dd>
        </div>
      </dl>

      {task.flags.length > 0 && (
        <p className="flag-list">
          {task.flags.map((flag) => (
            <span key={flag} title={FLAG_HINTS[flag]}>
              <StatusPill state="warn">{FLAG_LABELS[flag] ?? flag}</StatusPill>
            </span>
          ))}
        </p>
      )}
      {task.outOfSequenceOverride && (
        <p className="muted small">
          Started while {task.outOfSequenceOverride.openBlockers.join(', ')} {task.outOfSequenceOverride.openBlockers.length === 1 ? 'was' : 'were'} not
          Done; confirmed by {task.outOfSequenceOverride.confirmedByName ?? 'a crew member'} at {formatTime(task.outOfSequenceOverride.confirmedAt)}.
        </p>
      )}
      {task.activeDelay && (
        <div className="notice notice-warn">
          <strong>Delay reported:</strong> {task.activeDelay.minutes} min, {task.activeDelay.reasonLabel}.{' '}
          {task.activeDelay.phase === 'start' ? 'Not expected to start before' : 'Not expected to finish before'}{' '}
          {formatTime(task.activeDelay.expectedAt)}.
          {task.activeDelay.note && <> Note: {task.activeDelay.note}</>}
        </div>
      )}

      {readOnly ? (
        <p className="muted small">Actions are off during a what-if simulation. Go back to live to update tasks.</p>
      ) : (
        <div className="actions">
          {result && (
            <div className={`notice notice-${result.tone}`} role="status">
              <p>{result.text}</p>
              {result.warnings.map((warning) => (
                <p key={warning.message} className="small">
                  {warning.message}
                </p>
              ))}
            </div>
          )}
          {error && (
            <div className={`notice ${error.code === 'OUT_OF_SEQUENCE' ? 'notice-warn' : 'notice-fail'}`} role="alert">
              <p>{error.text}</p>
              {error.code === 'OUT_OF_SEQUENCE' && (
                <>
                  <p className="small">
                    Starting now will be recorded as an out-of-sequence start, with your name and the time, and stays visible on the task.
                  </p>
                  <div className="form-actions">
                    <button type="button" onClick={() => start(true)} disabled={busy !== null}>
                      Start anyway
                    </button>
                    <button type="button" className="secondary" onClick={() => setError(null)} disabled={busy !== null}>
                      Cancel
                    </button>
                  </div>
                </>
              )}
              {error.retry && (
                <button type="button" onClick={() => send(error.retry)} disabled={busy !== null}>
                  Try again
                </button>
              )}
            </div>
          )}

          {canStart && (
            <fieldset className="action-group">
              <legend>{task.state === 'inProgress' ? 'Record the start time' : 'Start'}</legend>
              <div className="segmented" role="radiogroup" aria-label="When did it start?">
                {(options?.startOffsetsMin ?? [0, 2, 5, 10]).map((minutes) => (
                  <button
                    key={minutes}
                    type="button"
                    role="radio"
                    aria-checked={offset === minutes}
                    className={offset === minutes ? 'segment segment-on' : 'segment'}
                    onClick={() => setOffset(minutes)}
                    disabled={busy !== null}
                  >
                    {describeOffset(minutes)}
                  </button>
                ))}
              </div>
              <p className="small">
                Start will be recorded as <strong>{startPreview}</strong>
                {offset > 0 ? ` (${offset} min before you confirm)` : ' (when you confirm)'}.
                {openBlockers.length > 0 && ` Still waiting for ${openBlockers.map((blocker) => blocker.code).join(', ')}.`}
              </p>
              <button type="button" className="big" onClick={() => start(false)} disabled={busy !== null}>
                {busy === 'start' ? 'Starting…' : task.state === 'inProgress' ? 'Record start' : `Start ${task.code}`}
              </button>
            </fieldset>
          )}

          {canComplete && (
            <fieldset className="action-group">
              <legend>Complete</legend>
              <p className="small">The finish is recorded at the moment you confirm (now about {formatTime(new Date(serverNow()).toISOString())}).</p>
              <button type="button" className="big" onClick={complete} disabled={busy !== null}>
                {busy === 'complete' ? 'Completing…' : `Complete ${task.code}`}
              </button>
            </fieldset>
          )}

          {canDelay && !options?.delayReasons && optionsError && (
            <div className="notice notice-warn action-group" role="alert">
              <p>Report delay is unavailable: the delay reasons could not be loaded ({optionsError}).</p>
              <button type="button" className="secondary" onClick={onRetryOptions}>
                Try again
              </button>
            </div>
          )}

          {canDelay && (options?.delayReasons || !optionsError) && (
            <form className="action-group" onSubmit={reportDelay} noValidate>
              <fieldset>
                <legend>Report delay</legend>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor={`delay-reason-${task.key}`}>Reason</label>
                    <select
                      id={`delay-reason-${task.key}`}
                      value={delay.reasonCode}
                      onChange={(event) => setDelay({ ...delay, reasonCode: event.target.value })}
                      aria-invalid={Boolean(fieldErrors.reasonCode)}
                      disabled={busy !== null}
                    >
                      <option value="">Choose a reason…</option>
                      {(options?.delayReasons ?? []).map((reason) => (
                        <option key={reason.code} value={reason.code}>
                          {reason.label}
                        </option>
                      ))}
                    </select>
                    {fieldErrors.reasonCode && <p className="field-error">{fieldErrors.reasonCode}</p>}
                  </div>
                  <div className="field field-narrow">
                    <label htmlFor={`delay-minutes-${task.key}`}>Minutes</label>
                    <input
                      id={`delay-minutes-${task.key}`}
                      type="number"
                      inputMode="numeric"
                      min={options?.delayMinutes?.min ?? 1}
                      max={options?.delayMinutes?.max ?? 120}
                      step="1"
                      value={delay.minutes}
                      onChange={(event) => setDelay({ ...delay, minutes: event.target.value })}
                      aria-invalid={Boolean(fieldErrors.minutes)}
                      disabled={busy !== null}
                    />
                    {fieldErrors.minutes && <p className="field-error">{fieldErrors.minutes}</p>}
                  </div>
                </div>
                <div className="segmented" aria-label="Quick minutes">
                  {[5, 10, 15, 20].map((minutes) => (
                    <button key={minutes} type="button" className="segment" onClick={() => setDelay({ ...delay, minutes: String(minutes) })} disabled={busy !== null}>
                      {minutes} min
                    </button>
                  ))}
                </div>
                <div className="field">
                  <label htmlFor={`delay-note-${task.key}`}>Note {delay.reasonCode === 'OTHER' ? '(required)' : '(optional)'}</label>
                  <textarea
                    id={`delay-note-${task.key}`}
                    rows="2"
                    maxLength={options?.maxNoteLength ?? 500}
                    value={delay.note}
                    onChange={(event) => setDelay({ ...delay, note: event.target.value })}
                    aria-invalid={Boolean(fieldErrors.note)}
                    disabled={busy !== null}
                  />
                  {fieldErrors.note && <p className="field-error">{fieldErrors.note}</p>}
                </div>
                <p className="small">
                  {delayPreview &&
                    `${task.state === 'inProgress' ? 'Expected to finish' : 'Expected to start'} no earlier than ${delayPreview}. `}
                  A comment is added to the Jira work item.
                </p>
                <button type="submit" className="big" disabled={busy !== null || !delay.reasonCode}>
                  {busy === 'reportDelay' ? 'Reporting…' : 'Report delay'}
                </button>
              </fieldset>
            </form>
          )}

          {!canStart && !canComplete && !canDelay && <p className="muted small">This task is done. Nothing more to record.</p>}
        </div>
      )}

      {task.delays.length > 0 && (
        <details className="history">
          <summary>Delay reports ({task.delays.length})</summary>
          <ul>
            {task.delays.map((entry) => (
              <li key={`${entry.reportedAt}-${entry.reasonCode}`}>
                {formatTime(entry.reportedAt)}: {entry.minutes} min, {entry.reasonLabel}
                {entry.reportedByName ? `, by ${entry.reportedByName}` : ''}
                {entry.note ? `. ${entry.note}` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** "10:41 (recorded by Alex Kim, 2 min back)", "≈ 10:41 (from Jira status change)" or "–". */
function describeActual(task, which) {
  const time = which === 'start' ? task.actualStart : task.actualFinish;
  if (!time) return '–';
  if (task.timeSource === 'recorded') {
    const name = which === 'start' ? task.startedByName : task.finishedByName;
    const back = which === 'start' && task.startOffsetMin > 0 ? `, ${task.startOffsetMin} min back` : '';
    return `${formatTime(time)} (recorded${name ? ` by ${name}` : ''}${back})`;
  }
  return `≈ ${formatTime(time)} (from the Jira status change)`;
}

/** Message when the server sent none. */
function successText(action, response) {
  if (response.outcome !== 'applied') return 'Already recorded; nothing changed.';
  // After a partial save `recorded` is empty; the warning explains what is missing.
  if (action === 'start') return response.recorded?.actualStart ? `Started at ${formatTime(response.recorded.actualStart)}.` : 'Started.';
  if (action === 'complete') return response.recorded?.actualFinish ? `Completed at ${formatTime(response.recorded.actualFinish)}.` : 'Completed.';
  return `Delay of ${response.recorded?.delay?.minutes ?? ''} min recorded and added to Jira.`;
}
