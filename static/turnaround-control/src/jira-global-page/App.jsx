/**
 * AveoOps Turnaround Control page.
 *
 * Two tabs:
 *   - Turnarounds (Phase 1): create turnarounds from Assets aircraft, list
 *     them, and see each one's tasks, dependencies and live forecast.
 *   - Platform readiness (Phase 0): the feasibility checks, kept so the setup
 *     can be re-verified on any site (for example a judge's).
 *
 * Tabs are plain React state; Jira hosts this page in an iframe, so there is
 * no need for a router.
 */
import React, { useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import TurnaroundsPage from './turnarounds/TurnaroundsPage';
import ReadinessPage from './readiness/ReadinessPage';
import ErrorBoundary from './components/ErrorBoundary';

const TABS = [
  { id: 'turnarounds', label: 'Turnarounds' },
  { id: 'readiness', label: 'Platform readiness' },
];

function App() {
  const [tab, setTab] = useState('turnarounds');
  const [environment, setEnvironment] = useState(null);

  useEffect(() => {
    invoke('getEnvironment').then(setEnvironment).catch(() => setEnvironment(null));
  }, []);

  return (
    <main className="page">
      <h1>AveoOps</h1>
      <nav className="tabs" role="tablist" aria-label="AveoOps sections">
        {TABS.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`tab ${tab === id ? 'tab-active' : ''}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      {/* Both tabs stay mounted only while visible, so each fetches fresh data when opened.
          The boundary is keyed by tab, so switching tabs also clears a caught error. */}
      <ErrorBoundary key={tab}>
        {tab === 'turnarounds' && <TurnaroundsPage onOpenReadiness={() => setTab('readiness')} />}
        {tab === 'readiness' && <ReadinessPage environment={environment} />}
      </ErrorBoundary>
    </main>
  );
}

export default App;
