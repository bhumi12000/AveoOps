/**
 * Ramp-team panel (Phase 2, M7): a `jira:issueContext` panel on each
 * "Turnaround Task" work item in the TURN project. It is UI Kit (Forge renders
 * it natively in Jira), so ONLY components from @forge/react are used here,
 * never HTML elements.
 *
 * What it shows, for the open work item:
 *   - the turnaround it belongs to and its predicted off-block time;
 *   - the task's planned, forecast and actual times;
 *   - the three crew actions, exactly as on the Turnaround Control page:
 *     Start (now, 2, 5 or 10 min ago), Complete, and Report delay.
 *
 * All rules live on the server (src/turnaround/taskActionFlow.js); the panel
 * only collects the input and shows the answer. The same resolver function as
 * the global page is used, so permissions, idempotency and the Jira comment for
 * a delay behave identically.
 *
 * Duplicate clicks: buttons are disabled while a request runs, and each
 * confirmed click has one request id. "Try again" after a network failure
 * re-sends the same id, so the server never applies the action twice.
 */
import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  ErrorMessage,
  Heading,
  Inline,
  Label,
  Lozenge,
  RadioGroup,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
  TextArea,
  Textfield,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';

/** Fallback start offsets if the server sent none (it always does). */
const DEFAULT_OFFSETS = [0, 2, 5, 10];

const STATE_LABELS = { notStarted: 'Not started', inProgress: 'In progress', done: 'Done' };
const STATE_APPEARANCE = { notStarted: 'default', inProgress: 'inprogress', done: 'success' };

/**
 * A fresh UUID v4 for one confirmed click. `crypto.randomUUID` is used when
 * the sandbox provides it; otherwise one is built from crypto.getRandomValues.
 */
function newRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** "10:42" in the viewer's time zone, or "–". */
function formatTime(iso) {
  if (!iso) return '–';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '–';
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** "Now" or "5 min ago". */
function describeOffset(minutes) {
  return minutes === 0 ? 'Now' : `${minutes} min ago`;
}

/**
 * Calls a resolver and unwraps the `{ ok, data | error, details }` envelope,
 * like the global page's callResolver. A refused request throws an Error with
 * `refused = true` and the server's `details`; a network failure throws as is.
 */
async function callResolver(name, payload) {
  const response = await invoke(name, payload);
  if (!response?.ok) {
    const error = new Error(response?.error ?? 'The request failed.');
    error.refused = true;
    error.details = response?.details ?? {};
    throw error;
  }
  return response.data;
}

/** "10:41 (by Alex Kim)", "≈ 10:41 (from the Jira status change)" or "–". */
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

/** One "label: value" line. */
function Fact({ label, children }) {
  return (
    <Inline space="space.100">
      <Text>
        <Strong>{label}:</Strong>
      </Text>
      <Text>{children}</Text>
    </Inline>
  );
}

function TaskPanel() {
  const context = useProductContext();
  const taskKey = context?.extension?.issue?.key ?? null;

  const [state, setState] = useState({ status: 'loading', data: null, error: null });
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [offset, setOffset] = useState('0');
  const [delay, setDelay] = useState({ reason: null, minutes: '10', note: '' });
  const [busy, setBusy] = useState(null);
  const [result, setResult] = useState(null); // { appearance, text, warnings }
  const [error, setError] = useState(null); // { text, code, fieldErrors, retry }

  /** Shows a context answer and remembers the server-clock difference. */
  const apply = useCallback((data) => {
    setState({ status: 'done', data, error: null });
    const observedMs = Date.parse(data?.observedAt ?? '');
    if (Number.isFinite(observedMs)) setClockOffsetMs(observedMs - Date.now());
  }, []);

  const load = useCallback(async () => {
    if (!taskKey) return;
    setState((current) => ({ ...current, status: 'loading', error: null }));
    try {
      apply(await callResolver('getTaskContext', { taskKey }));
    } catch (caught) {
      // Keep what was already shown: one failed refresh (after an action, or
      // the Refresh button) must not hide the task or the result just shown.
      setState((current) => ({ status: 'done', data: current.data, error: caught.message }));
    }
  }, [taskKey, apply]);

  useEffect(() => {
    load();
  }, [load]);

  /** Sends one action; `attempt` keeps the request id for a retry. */
  async function send(attempt) {
    setBusy(attempt.action);
    setError(null);
    setResult(null);
    try {
      const response = await callResolver(attempt.resolver, attempt.payload);
      setResult({
        appearance: response.outcome === 'applied' ? 'success' : 'information',
        text: response.message ?? (response.outcome === 'applied' ? `${attempt.label} recorded.` : 'Already recorded; nothing changed.'),
        warnings: response.warnings ?? [],
      });
      if (attempt.action === 'reportDelay' && response.outcome === 'applied') setDelay({ reason: null, minutes: '10', note: '' });
      // The answer carries the refreshed turnaround view: take this task from
      // it, so no second Jira read is needed. Without a view (refresh failed),
      // read the panel again.
      const freshTask = response.view?.tasks?.find((row) => row.key === state.data.taskKey);
      if (freshTask) {
        const view = response.view;
        apply({
          ...state.data,
          task: freshTask,
          turnaround: { ...state.data.turnaround, forecast: view.forecast, state: view.state },
          observedAt: view.observedAt,
        });
      } else {
        await load();
      }
    } catch (caught) {
      if (caught.refused) setError({ text: caught.message, ...caught.details });
      else setError({ text: `${attempt.label} did not get through (${caught.message}).`, retry: attempt });
    } finally {
      setBusy(null);
    }
  }

  // The product context arrives asynchronously; once it has, a missing key
  // means this panel was opened somewhere it cannot work (never spin for ever).
  if (!context) return <Spinner label="Loading" />;
  if (!taskKey) return <Text>Open this panel from a Turnaround Task work item to see its actions.</Text>;
  if (state.status === 'loading' && !state.data) return <Spinner label="Reading the task from Jira" />;
  if (state.error && !state.data) {
    return (
      <Stack space="space.100">
        <SectionMessage appearance="error">
          <Text>{state.error}</Text>
        </SectionMessage>
        <Button onClick={load}>Try again</Button>
      </Stack>
    );
  }

  const data = state.data;
  if (!data?.isAveoOpsTask) {
    return <Text>This work item was not created by AveoOps, so there are no turnaround actions for it.</Text>;
  }

  const { task, turnaround, options } = data;
  const serverNow = () => Date.now() + clockOffsetMs;
  const readOnly = turnaround.state === 'completed';
  const hasRecordedStart = task.timeSource === 'recorded' && Boolean(task.actualStart);
  const canStart = !readOnly && (task.state === 'notStarted' || (task.state === 'inProgress' && !hasRecordedStart));
  const canComplete = !readOnly && task.state === 'inProgress';
  const canDelay = !readOnly && task.state !== 'done';
  const fieldErrors = error?.fieldErrors ?? {};
  const offsetMin = Number(offset);
  const base = () => ({ turnaroundKey: turnaround.key, taskKey: task.key, requestId: newRequestId() });

  const start = (confirmOutOfSequence) =>
    send({
      action: 'start',
      resolver: 'startTask',
      label: 'Start',
      payload: { ...base(), startOffsetMin: offsetMin, ...(confirmOutOfSequence ? { confirmOutOfSequence: true } : {}) },
    });
  const complete = () => send({ action: 'complete', resolver: 'completeTask', label: 'Complete', payload: base() });
  const reportDelay = () =>
    send({
      action: 'reportDelay',
      resolver: 'reportDelay',
      label: 'Delay report',
      payload: { ...base(), reasonCode: delay.reason?.value ?? '', minutes: Number(delay.minutes), note: delay.note.trim() || undefined },
    });

  const delayReasonOptions = (options?.delayReasons ?? []).map((reason) => ({ label: reason.label, value: reason.code }));
  const offsetOptions = (options?.startOffsetsMin ?? DEFAULT_OFFSETS).map((minutes) => ({
    name: 'start-offset',
    value: String(minutes),
    label: describeOffset(minutes),
  }));
  const forecast = turnaround.forecast;

  return (
    <Stack space="space.200">
      {state.error && (
        <SectionMessage appearance="warning">
          <Text>{`Could not refresh this task (${state.error}). Showing what was read earlier.`}</Text>
          <Button onClick={load}>Try again</Button>
        </SectionMessage>
      )}
      {/* Where this task sits. */}
      <Stack space="space.050">
        <Inline space="space.100" alignBlock="center">
          <Heading as="h3">{`${task.code} · ${task.name}`}</Heading>
          <Lozenge appearance={STATE_APPEARANCE[task.state] ?? 'default'}>{STATE_LABELS[task.state] ?? task.state}</Lozenge>
          {task.critical && <Lozenge appearance="removed">Critical</Lozenge>}
          {/* Phase 3: the turnaround has an open Delay Escalation. */}
          {turnaround.escalation?.escalated && (
            <Lozenge appearance={turnaround.escalation.status === 'over' ? 'removed' : 'moved'}>
              {turnaround.escalation.status === 'over' ? 'Escalated' : 'Escalated, back within'}
            </Lozenge>
          )}
        </Inline>
        <Text>
          {turnaround.flightNumber} · {turnaround.registration ?? ''} · Stand {turnaround.stand} · {turnaround.key}
        </Text>
        <Text>
          Off-block scheduled {formatTime(turnaround.scheduledOffBlock)}
          {forecast ? `, predicted ${formatTime(forecast.predictedOffBlock)}${forecast.delayMin > 0 ? ` (${forecast.delayMin} min late)` : ''}` : ''}
        </Text>
      </Stack>

      <Box>
        <Fact label="Planned">
          {formatTime(task.plannedStart)}–{formatTime(task.plannedFinish)} ({task.plannedDurationMin} min)
        </Fact>
        <Fact label="Forecast">
          {task.forecastStart ? `${formatTime(task.forecastStart)}–${formatTime(task.forecastFinish)}` : '–'}
        </Fact>
        <Fact label="Started">{describeActual(task, 'start')}</Fact>
        <Fact label="Finished">{describeActual(task, 'finish')}</Fact>
        <Fact label="Waits for">{task.blockedBy.length === 0 ? 'Nothing (first task)' : task.blockedBy.map((blocker) => blocker.code).join(', ')}</Fact>
      </Box>

      {/* Phase 3: AveoOps set Jira's Flagged on this task (not started 5 min after its plan). */}
      {data.aveoOpsFlag && task.state === 'notStarted' && (
        <SectionMessage appearance="warning" title="Flagged by AveoOps: not started on time">
          <Text>Planned to start at {formatTime(task.plannedStart)}. The flag is removed when the task starts.</Text>
        </SectionMessage>
      )}
      {task.outOfSequenceOverride && (
        <SectionMessage appearance="warning">
          <Text>
            Started while {task.outOfSequenceOverride.openBlockers.join(', ')} not Done; confirmed by{' '}
            {task.outOfSequenceOverride.confirmedByName ?? 'a crew member'} at {formatTime(task.outOfSequenceOverride.confirmedAt)}.
          </Text>
        </SectionMessage>
      )}
      {task.activeDelay && (
        <SectionMessage appearance="warning" title={`Delay reported: ${task.activeDelay.minutes} min`}>
          <Text>
            {task.activeDelay.reasonLabel}. {task.activeDelay.phase === 'start' ? 'Not expected to start before' : 'Not expected to finish before'}{' '}
            {formatTime(task.activeDelay.expectedAt)}.{task.activeDelay.note ? ` Note: ${task.activeDelay.note}` : ''}
          </Text>
        </SectionMessage>
      )}

      {result && (
        <SectionMessage appearance={result.appearance}>
          <Text>{result.text}</Text>
          {result.warnings.map((warning) => (
            <Text key={warning.message}>{warning.message}</Text>
          ))}
        </SectionMessage>
      )}
      {error && (
        <SectionMessage appearance={error.code === 'OUT_OF_SEQUENCE' ? 'warning' : 'error'}>
          <Text>{error.text}</Text>
          {error.code === 'OUT_OF_SEQUENCE' && (
            <Stack space="space.100">
              <Text>Starting now is recorded as an out-of-sequence start, with your name and the time, and stays visible on the task.</Text>
              <ButtonGroup>
                <Button appearance="warning" onClick={() => start(true)} isDisabled={busy !== null}>
                  Start anyway
                </Button>
                <Button onClick={() => setError(null)} isDisabled={busy !== null}>
                  Cancel
                </Button>
              </ButtonGroup>
            </Stack>
          )}
          {error.retry && (
            <Button onClick={() => send(error.retry)} isDisabled={busy !== null}>
              Try again
            </Button>
          )}
        </SectionMessage>
      )}

      {readOnly && <Text>This turnaround is completed. Nothing more can be recorded.</Text>}

      {canStart && (
        <Stack space="space.100">
          <Heading as="h4">{task.state === 'inProgress' ? 'Record the start time' : 'Start'}</Heading>
          <RadioGroup
            name="start-offset"
            options={offsetOptions}
            value={offset}
            onChange={(event) => setOffset(event.target.value)}
            isDisabled={busy !== null}
          />
          <Text>
            Start will be recorded as <Strong>{formatTime(new Date(serverNow() - offsetMin * 60000).toISOString())}</Strong>
            {offsetMin > 0 ? ` (${offsetMin} min before you confirm).` : ' (when you confirm).'}
          </Text>
          <Box>
            <Button appearance="primary" onClick={() => start(false)} isDisabled={busy !== null}>
              {busy === 'start' ? 'Starting…' : task.state === 'inProgress' ? 'Record start' : `Start ${task.code}`}
            </Button>
          </Box>
        </Stack>
      )}

      {canComplete && (
        <Stack space="space.100">
          <Heading as="h4">Complete</Heading>
          <Text>The finish is recorded at the moment you confirm.</Text>
          <Box>
            <Button appearance="primary" onClick={complete} isDisabled={busy !== null}>
              {busy === 'complete' ? 'Completing…' : `Complete ${task.code}`}
            </Button>
          </Box>
        </Stack>
      )}

      {canDelay && (
        <Stack space="space.100">
          <Heading as="h4">Report delay</Heading>
          <Stack space="space.050">
            <Label labelFor="aveoops-delay-reason">Reason</Label>
            <Select
              id="aveoops-delay-reason"
              inputId="aveoops-delay-reason"
              options={delayReasonOptions}
              value={delay.reason}
              onChange={(option) => setDelay({ ...delay, reason: option })}
              placeholder="Choose a reason"
              isDisabled={busy !== null}
            />
            {fieldErrors.reasonCode && <ErrorMessage>{fieldErrors.reasonCode}</ErrorMessage>}
          </Stack>
          <Stack space="space.050">
            <Label labelFor="aveoops-delay-minutes">
              Minutes ({options?.delayMinutes?.min ?? 1}–{options?.delayMinutes?.max ?? 120})
            </Label>
            <Textfield
              id="aveoops-delay-minutes"
              type="number"
              value={delay.minutes}
              onChange={(event) => setDelay({ ...delay, minutes: event.target.value })}
              isDisabled={busy !== null}
            />
            {fieldErrors.minutes && <ErrorMessage>{fieldErrors.minutes}</ErrorMessage>}
          </Stack>
          <Stack space="space.050">
            <Label labelFor="aveoops-delay-note">Note {delay.reason?.value === 'OTHER' ? '(required)' : '(optional)'}</Label>
            <TextArea
              id="aveoops-delay-note"
              value={delay.note}
              maxLength={options?.maxNoteLength ?? 500}
              onChange={(event) => setDelay({ ...delay, note: event.target.value })}
              isDisabled={busy !== null}
            />
            {fieldErrors.note && <ErrorMessage>{fieldErrors.note}</ErrorMessage>}
          </Stack>
          <Text>A comment is added to this work item.</Text>
          <Box>
            <Button appearance="primary" onClick={reportDelay} isDisabled={busy !== null || !delay.reason}>
              {busy === 'reportDelay' ? 'Reporting…' : 'Report delay'}
            </Button>
          </Box>
        </Stack>
      )}

      <Box>
        <Button appearance="subtle" onClick={load} isDisabled={busy !== null || state.status === 'loading'}>
          {state.status === 'loading' ? 'Refreshing…' : 'Refresh'}
        </Button>
      </Box>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <TaskPanel />
  </React.StrictMode>,
);
