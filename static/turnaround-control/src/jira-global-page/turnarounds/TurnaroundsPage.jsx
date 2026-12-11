/**
 * Turnarounds tab: setup status, the list of turnarounds, the create form and
 * the detail view. Which of the three is shown is kept in `view` state:
 *   { name: 'list' } | { name: 'create' } | { name: 'detail', key, created? }
 */
import React, { useCallback, useEffect, useState } from 'react';
import { callResolver } from '../lib/api';
import { formatDateTime, describeDelay, LOCAL_TIME_ZONE } from '../lib/format';
import StatusPill, { JiraStatusPill } from '../components/StatusPill';
import CreateTurnaroundForm from './CreateTurnaroundForm';
import TurnaroundDetail from './TurnaroundDetail';

/**
 * Shows whether the TURN project is ready, and how tasks will be attached.
 * @param {{ setup: object|null, error: string|null, onOpenReadiness: () => void }} props
 */
function SetupNotice({ setup, error, onOpenReadiness }) {
  if (error) {
    return (
      <div className="notice notice-fail">
        <strong>Could not check the Jira setup.</strong> {error}
      </div>
    );
  }
  if (!setup) return <p className="muted">Checking the TURN project…</p>;
  if (!setup.ok) {
    return (
      <div className="notice notice-fail">
        <strong>Jira is not ready for turnarounds yet.</strong>
        <ul>
          {setup.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
        <button type="button" className="secondary" onClick={onOpenReadiness}>
          Open platform readiness
        </button>
      </div>
    );
  }
  if (setup.warnings.length > 0) {
    return (
      <div className="notice notice-info">
        {setup.warnings.map((warning) => (
          <p key={warning}>{warning}</p>
        ))}
      </div>
    );
  }
  return null;
}

/**
 * Table of turnarounds; selecting a row opens its detail view.
 * @param {{ items: Array<object>, onOpen: (key: string) => void }} props
 */
function TurnaroundList({ items, onOpen }) {
  if (items.length === 0) {
    return (
      <div className="empty">
        <p>
          <strong>No turnarounds yet.</strong>
        </p>
        <p className="muted">Create one from an aircraft in Assets; AveoOps builds its ground tasks and dependencies in Jira.</p>
      </div>
    );
  }
  return (
    <div className="table-scroll">
      <table className="results clickable">
        <thead>
          <tr>
            <th>Flight</th>
            <th>Aircraft</th>
            <th>Stand</th>
            <th>On-block</th>
            <th>Off-block</th>
            <th>Forecast</th>
            <th>Jira</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const delay = describeDelay(item.forecast?.delayMin);
            return (
              <tr
                key={item.key}
                tabIndex={0}
                onClick={() => onOpen(item.key)}
                onKeyDown={(event) => event.key === 'Enter' && onOpen(item.key)}
              >
                <td>
                  <strong>{item.flightNumber}</strong>
                  <div className="muted small">{item.key}</div>
                </td>
                <td>
                  {item.registration ?? '–'}
                  {item.aircraftType && <div className="muted small">{item.aircraftType}</div>}
                </td>
                <td>{item.stand}</td>
                <td>{formatDateTime(item.scheduledOnBlock)}</td>
                <td>{formatDateTime(item.scheduledOffBlock)}</td>
                <td>
                  {item.forecast ? (
                    <>
                      {formatDateTime(item.forecast.predictedOffBlock)}
                      <div>
                        <StatusPill state={delay.tone}>{delay.text}</StatusPill>
                      </div>
                    </>
                  ) : (
                    <span className="muted">Open to compute</span>
                  )}
                  {!item.setupComplete && (
                    <div>
                      <StatusPill state="warn">Incomplete</StatusPill>
                    </div>
                  )}
                </td>
                <td>
                  <JiraStatusPill status={item.jiraStatus} />
                  {item.escalation?.escalated && (
                    <>
                      {' '}
                      <span title={item.escalation.escalationKey ? `Delay Escalation ${item.escalation.escalationKey}` : 'Delay Escalation'}>
                        <StatusPill state={item.escalation.status === 'over' ? 'fail' : 'warn'}>
                          {item.escalation.status === 'over' ? 'Escalated' : 'Escalated, back within'}
                        </StatusPill>
                      </span>
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** @param {{ onOpenReadiness: () => void }} props */
export default function TurnaroundsPage({ onOpenReadiness }) {
  const [view, setView] = useState({ name: 'list' });
  const [setup, setSetup] = useState({ data: null, error: null });
  const [list, setList] = useState({ status: 'loading', items: [], error: null });

  const loadList = useCallback(async () => {
    setList((current) => ({ ...current, status: 'loading', error: null }));
    try {
      const data = await callResolver('listTurnarounds');
      setList({ status: 'done', items: data.items, error: null });
    } catch (error) {
      setList({ status: 'done', items: [], error: error.message });
    }
  }, []);

  useEffect(() => {
    callResolver('getTurnaroundSetup')
      .then((data) => setSetup({ data, error: null }))
      .catch((error) => setSetup({ data: null, error: error.message }));
    loadList();
  }, [loadList]);

  const backToList = () => {
    setView({ name: 'list' });
    loadList();
  };

  if (view.name === 'create') {
    return (
      <CreateTurnaroundForm
        onCancel={() => setView({ name: 'list' })}
        onCreated={(result) => setView({ name: 'detail', key: result.key, created: result })}
      />
    );
  }
  if (view.name === 'detail') {
    return <TurnaroundDetail turnaroundKey={view.key} created={view.created} onBack={backToList} />;
  }

  return (
    <>
      <header className="page-header">
        <div>
          <h2 className="section-title">Turnarounds</h2>
          <p className="muted">
            Each turnaround is a Jira work item with one task per ground activity, linked by Blocks dependencies.
            Times are shown in your time zone ({LOCAL_TIME_ZONE}).
          </p>
        </div>
        <div className="card-actions">
          <button type="button" className="secondary" onClick={loadList} disabled={list.status === 'loading'}>
            Refresh
          </button>
          <button type="button" onClick={() => setView({ name: 'create' })} disabled={!setup.data?.ok}>
            New turnaround
          </button>
        </div>
      </header>

      <SetupNotice setup={setup.data} error={setup.error} onOpenReadiness={onOpenReadiness} />

      <section className="card">
        {list.error && <p className="error">{list.error}</p>}
        {list.status === 'loading' && list.items.length === 0 ? (
          <p className="muted">Loading turnarounds…</p>
        ) : (
          !list.error && <TurnaroundList items={list.items} onOpen={(key) => setView({ name: 'detail', key })} />
        )}
      </section>
    </>
  );
}
