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
 * @param {{ items: Array<object>, onOpen: (key: string) => void, canCreate: boolean }} props
 */
/** The overview tiles: which filter each sets, its label and its colour. */
const OVERVIEW_TILES = [
  { group: 'active', label: 'Active now', tone: 'idle' },
  { group: 'escalated', label: 'Escalated', tone: 'fail' },
  { group: 'trendingLate', label: 'Trending late', tone: 'warn' },
  { group: 'onTime', label: 'On time', tone: 'pass' },
];

/**
 * Phase 5 operations overview: today's active turnarounds at a glance, each
 * count a filter for the list below. The grouping is done on the server
 * (src/turnaround/overview.js), with the same rule the Rovo agent uses.
 *
 * @param {{ overview: object|null, filter: string|null, onFilter: (group: string|null) => void }} props
 */
function OverviewStrip({ overview, filter, onFilter }) {
  if (!overview) return null;
  if (overview.active === 0) {
    return <p className="muted overview-none">No turnaround is active right now (from 30 min before on-block to 3 h after off-block).</p>;
  }
  return (
    <section className="overview" aria-label="Operations overview">
      <div className="overview-tiles" role="group">
        {OVERVIEW_TILES.map(({ group, label, tone }) => {
          const count = group === 'active' ? overview.active : overview[group];
          const selected = filter === group;
          return (
            <button
              key={group}
              type="button"
              className={`overview-tile overview-${tone} ${selected ? 'overview-tile-selected' : ''}`}
              aria-pressed={selected}
              onClick={() => onFilter(selected ? null : group)}
            >
              <span className="overview-count">{count}</span>
              <span className="overview-label">{label}</span>
            </button>
          );
        })}
      </div>
      <p className="muted small">
        From each turnaround's latest forecast.
        {overview.noForecast > 0 && ` ${overview.noForecast} active turnaround${overview.noForecast === 1 ? ' has' : 's have'} no forecast yet; open it to compute one.`}
      </p>
    </section>
  );
}

/** Items the overview filter lets through ('active' = every active group). */
function applyOverviewFilter(items, filter) {
  if (!filter) return items;
  if (filter === 'active') return items.filter((item) => item.overviewGroup && item.overviewGroup !== 'inactive');
  return items.filter((item) => item.overviewGroup === filter);
}

function TurnaroundList({ items, onOpen, canCreate }) {
  if (items.length === 0) {
    return (
      <div className="empty">
        <p>
          <strong>No turnarounds yet.</strong>
        </p>
        <p className="muted">
          {canCreate
            ? 'Create one from an aircraft in Assets; AveoOps builds its ground tasks and dependencies in Jira.'
            : 'Once the setup problems above are fixed, create one from an aircraft in Assets.'}
        </p>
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
  const [list, setList] = useState({ status: 'loading', items: [], overview: null, error: null });
  // Phase 5: which overview tile filters the list (null = show everything).
  const [filter, setFilter] = useState(null);

  const loadList = useCallback(async () => {
    setList((current) => ({ ...current, status: 'loading', error: null }));
    try {
      const data = await callResolver('listTurnarounds');
      setList({ status: 'done', items: data.items, overview: data.overview ?? null, error: null });
    } catch (error) {
      setList({ status: 'done', items: [], overview: null, error: error.message });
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

      {!list.error && list.items.length > 0 && <OverviewStrip overview={list.overview} filter={filter} onFilter={setFilter} />}

      <section className="card">
        {list.error && <p className="error">{list.error}</p>}
        {filter && !list.error && (
          <p className="muted small">
            Showing {OVERVIEW_TILES.find((tile) => tile.group === filter)?.label.toLowerCase()} only.{' '}
            <button type="button" className="link-button" onClick={() => setFilter(null)}>
              Show all
            </button>
          </p>
        )}
        {list.status === 'loading' && list.items.length === 0 ? (
          <p className="muted">Loading turnarounds…</p>
        ) : filter && applyOverviewFilter(list.items, filter).length === 0 ? (
          <p className="muted">No turnaround in this group right now.</p>
        ) : (
          !list.error && (
            <TurnaroundList
              items={applyOverviewFilter(list.items, filter)}
              canCreate={Boolean(setup.data?.ok)}
              onOpen={(key) => setView({ name: 'detail', key })}
            />
          )
        )}
      </section>
    </>
  );
}
