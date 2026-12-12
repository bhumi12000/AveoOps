/**
 * Phase 0 "Platform readiness" tab.
 *
 * This page is a diagnostic tool, not a product feature. It calls the backend
 * resolvers in src/resolvers/readinessResolvers.js and shows, for each platform
 * integration AveoOps depends on, whether it works on this Jira site:
 *   Jira, Jira Assets, Forge storage, Teamwork Graph, async events (queue),
 *   triggers and Rovo.
 *
 * Checks that the page can run directly (all but the last three) return their
 * results immediately. Background functions (queue consumer, triggers, Rovo
 * action) leave "markers" in storage, which the page reads back.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import StatusPill from '../components/StatusPill';

/** How often to poll for the queue consumer's marker, and for how long. */
const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 60000;

/** Background functions, in the order they are shown, with how to trigger each one. */
const BACKGROUND_FUNCTIONS = [
  { name: 'queueConsumer', label: 'Async events: queue consumer', howTo: 'Use "Send test event" above.' },
  { name: 'workItemTrigger', label: 'Product trigger: work item updated', howTo: 'Edit any work item on this site, then refresh.' },
  { name: 'scheduledTrigger', label: 'Scheduled trigger (every 5 minutes)', howTo: 'Wait up to 5 minutes after deploying, then refresh.' },
  { name: 'rovoAction', label: 'Rovo agent action', howTo: 'In Rovo chat, open "Ramp Controller" and ask "Is AveoOps ready on this site?"' },
];

/**
 * Table of check results returned by a resolver.
 * @param {{ results: Array<object> }} props
 */
function ResultsTable({ results }) {
  return (
    <table className="results">
      <thead>
        <tr>
          <th>Result</th>
          <th>Check</th>
          <th>As</th>
          <th>HTTP</th>
          <th>Time</th>
          <th>Finding</th>
        </tr>
      </thead>
      <tbody>
        {results.map((result, index) => (
          <tr key={`${result.label}-${result.identity}-${index}`}>
            <td>
              <StatusPill state={result.ok ? 'pass' : 'fail'}>{result.ok ? 'Pass' : 'Fail'}</StatusPill>
            </td>
            <td>{result.label}</td>
            <td>{result.identity}</td>
            <td>{result.status ?? '–'}</td>
            <td>{result.durationMs ? `${result.durationMs} ms` : '–'}</td>
            <td>
              {result.finding}
              {!result.ok && result.excerpt && (
                <details>
                  <summary>Response</summary>
                  <code className="excerpt">{result.excerpt}</code>
                </details>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * One section of the page that runs a single resolver.
 * @param {{ title: string, description: string, resolverName: string, runToken: number }} props
 */
function CheckSection({ title, description, resolverName, runToken }) {
  const [state, setState] = useState({ status: 'idle', results: [], error: null });

  const run = useCallback(async () => {
    setState({ status: 'pending', results: [], error: null });
    try {
      const results = await invoke(resolverName);
      setState({ status: 'done', results, error: null });
    } catch (error) {
      setState({ status: 'done', results: [], error: error.message ?? String(error) });
    }
  }, [resolverName]);

  // "Run all checks" increments runToken, which re-runs every section.
  useEffect(() => {
    if (runToken > 0) run();
  }, [runToken, run]);

  const passed = state.results.filter((result) => result.ok).length;

  return (
    <section className="card">
      <header className="card-header">
        <div>
          <h2>{title}</h2>
          <p className="muted">{description}</p>
        </div>
        <div className="card-actions">
          {state.status === 'done' && !state.error && (
            <StatusPill state={passed === state.results.length ? 'pass' : 'fail'}>
              {passed}/{state.results.length} passed
            </StatusPill>
          )}
          <button type="button" onClick={run} disabled={state.status === 'pending'}>
            {state.status === 'pending' ? 'Checking…' : 'Run check'}
          </button>
        </div>
      </header>
      {state.error && <p className="error">Resolver error: {state.error}</p>}
      {state.results.length > 0 && <ResultsTable results={state.results} />}
    </section>
  );
}

/** Section for the background functions, which report through storage markers. */
function BackgroundSection() {
  const [markers, setMarkers] = useState(null);
  const [queueState, setQueueState] = useState({ status: 'idle', message: '' });
  // Why the markers could not be read. Without it, a failed read left every
  // row saying "Not yet", which looks like a real (and alarming) result.
  const [markersError, setMarkersError] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const latest = await invoke('getMarkers');
      setMarkers(latest);
      setMarkersError(null);
      return latest;
    } catch (error) {
      setMarkersError(error?.message ?? String(error));
      throw error; // sendTestEvent reports it in its own message
    }
  }, []);

  // The error is shown from markersError; nothing else to do with it here.
  const refreshQuietly = useCallback(() => refresh().catch(() => {}), [refresh]);

  useEffect(() => {
    refreshQuietly();
  }, [refreshQuietly]);

  /**
   * Pushes a queue event, then polls until the consumer's marker shows a run
   * that started after our push (or until the timeout).
   */
  const sendTestEvent = async () => {
    const sentAt = Date.now();
    setQueueState({ status: 'pending', message: 'Event pushed, waiting for the consumer…' });
    try {
      const { jobId } = await invoke('enqueueReadinessEvent');
      while (Date.now() - sentAt < POLL_TIMEOUT_MS) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        const latest = await refresh();
        const marker = latest.queueConsumer;
        if (marker && Date.parse(marker.at) >= sentAt) {
          setQueueState({
            status: 'pass',
            message: `Consumer ran ${((Date.parse(marker.at) - sentAt) / 1000).toFixed(1)} s after the push (job ${jobId}).`,
          });
          return;
        }
      }
      setQueueState({ status: 'fail', message: `No consumer run within ${POLL_TIMEOUT_MS / 1000} s (job ${jobId}).` });
    } catch (error) {
      setQueueState({ status: 'fail', message: `Push failed: ${error.message ?? String(error)}` });
    }
  };

  const assetsAsApp = markers?.queueConsumer?.assetsAsApp;

  return (
    <section className="card">
      <header className="card-header">
        <div>
          <h2>Background functions</h2>
          <p className="muted">
            Queue consumers, triggers and Rovo actions run without this page. Each one records when it last ran.
          </p>
        </div>
        <div className="card-actions">
          <button type="button" onClick={sendTestEvent} disabled={queueState.status === 'pending'}>
            Send test event
          </button>
          <button type="button" className="secondary" onClick={refreshQuietly}>
            Refresh
          </button>
        </div>
      </header>

      {markersError && (
        <p className="notice notice-fail" role="alert">
          Could not read the background-function records ({markersError}). The statuses below may be out of date.
        </p>
      )}

      {queueState.message && (
        <p>
          <StatusPill state={queueState.status}>{queueState.status === 'pending' ? 'Waiting' : queueState.status === 'pass' ? 'Pass' : 'Fail'}</StatusPill>{' '}
          {queueState.message}
        </p>
      )}

      <table className="results">
        <thead>
          <tr>
            <th>Result</th>
            <th>Function</th>
            <th>Last run</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          {BACKGROUND_FUNCTIONS.map(({ name, label, howTo }) => {
            const marker = markers?.[name];
            // The Assets results are shown separately below, so leave them out of the details.
            const { at, assetsAsApp: _omit, ...details } = marker ?? {};
            return (
              <tr key={name}>
                <td>
                  <StatusPill state={marker ? 'pass' : 'idle'}>{marker ? 'Ran' : 'Not yet'}</StatusPill>
                </td>
                <td>{label}</td>
                <td>{marker ? new Date(at).toLocaleString() : '–'}</td>
                <td>{marker ? <code className="excerpt">{JSON.stringify(details)}</code> : howTo}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {assetsAsApp && (
        <>
          <h3>Assets from a background function (as the app, no user)</h3>
          <ResultsTable results={assetsAsApp} />
        </>
      )}
    </section>
  );
}

/**
 * The readiness tab: one card per integration plus the background functions.
 * @param {{ environment: {siteUrl?: string, cloudId: string, environmentType?: string} | null }} props
 */
export default function ReadinessPage({ environment }) {
  const [runToken, setRunToken] = useState(0);

  return (
    <>
      <header className="page-header">
        <div>
          <h2 className="section-title">Platform readiness</h2>
          <p className="muted">
            Phase 0 feasibility checks. Nothing on this tab creates or changes Jira or Assets data.
          </p>
          {environment && (
            <p className="muted small">
              Site {environment.siteUrl ?? environment.cloudId} · environment {environment.environmentType ?? 'unknown'}
            </p>
          )}
        </div>
        <button type="button" onClick={() => setRunToken((token) => token + 1)}>
          Run all checks
        </button>
      </header>
      <CheckSection
        title="Jira"
        description="TURN project, AveoOps work item types, the Blocks link type and your permissions."
        resolverName="checkJira"
        runToken={runToken}
      />
      <CheckSection
        title="Jira Assets"
        description="Workspace, the AveoOps Airport schema and an AQL aircraft search, as you and as the app."
        resolverName="checkAssets"
        runToken={runToken}
      />
      <CheckSection
        title="Forge storage"
        description="Key-Value Storage write, read and delete."
        resolverName="checkStorage"
        runToken={runToken}
      />
      <CheckSection
        title="Teamwork Graph"
        description="Your Atlassian teams, your teammates and how much open work they have, as you. Needs organization admin approval."
        resolverName="checkTeamworkGraph"
        runToken={runToken}
      />
      <BackgroundSection />
    </>
  );
}
