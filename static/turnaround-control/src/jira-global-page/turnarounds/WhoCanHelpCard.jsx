/**
 * "Who can help?" card on the flight page, shown while a turnaround is late.
 *
 * It asks the backend only when the button is pressed (not on every automatic
 * refresh), because one answer needs several Teamwork Graph queries. It only
 * suggests people; assigning the task stays a decision made in Jira.
 */
import React, { useState } from 'react';
import { router } from '@forge/bridge';
import { callResolver } from '../lib/api';
import { formatTime } from '../lib/format';

/** Opens a person's Atlassian profile in a new tab; Atlassian decides what the viewer may see there. */
function openProfile(accountId) {
  router.open(`/jira/people/${encodeURIComponent(accountId)}`).catch(() => {});
}

/**
 * Choosing the team (TURN project admins; the backend checks).
 * @param {{ options: { teams: Array<{id: string, name: string}>, currentTeamId: string|null },
 *   busy: boolean, onSave: (teamId: string) => void, onCancel: () => void }} props
 */
function TeamPicker({ options, busy, onSave, onCancel }) {
  // The saved team may not be one of this person's teams; then nothing is preselected.
  const isMine = options.teams.some((team) => team.id === options.currentTeamId);
  const [teamId, setTeamId] = useState(isMine ? options.currentTeamId : '');
  if (options.teams.length === 0) {
    return (
      <p className="notice notice-warn">
        AveoOps could not see any teams you are in. Join or create an Atlassian team, or ask an organization admin to approve the Teamwork
        Graph permissions.
      </p>
    );
  }
  return (
    <div className="whatif-controls">
      <div className="field">
        <label htmlFor="help-team">Team to look in (for everyone on this site)</label>
        <select id="help-team" value={teamId} onChange={(event) => setTeamId(event.target.value)}>
          <option value="">Choose a team</option>
          {options.teams.map((team) => (
            <option key={team.id} value={team.id}>
              {team.name}
            </option>
          ))}
        </select>
      </div>
      <button type="button" onClick={() => onSave(teamId)} disabled={busy || !teamId}>
        Save team
      </button>
      <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
        Cancel
      </button>
    </div>
  );
}

/**
 * @param {{ turnaroundKey: string, onOpenTask: (key: string) => void }} props
 */
export default function WhoCanHelpCard({ turnaroundKey, onOpenTask }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [answer, setAnswer] = useState(null); // the backend's answer plus `receivedAt`
  const [teamOptions, setTeamOptions] = useState(null); // set while choosing a team

  /** Runs one piece of backend work with the shared busy and error handling. */
  const run = async (work) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  };

  const loadAnswer = async () => {
    setAnswer(null); // an old list must not stay on screen if this attempt fails
    const result = await callResolver('whoCanHelp', { key: turnaroundKey });
    setAnswer({ ...result, receivedAt: new Date().toISOString() });
  };
  const chooseTeam = () => run(async () => setTeamOptions(await callResolver('getHelpTeamOptions')));
  const saveTeam = (teamId) =>
    run(async () => {
      await callResolver('setHelpTeam', { teamId });
      setTeamOptions(null);
      await loadAnswer();
    });

  return (
    <section className="card">
      <header className="card-header">
        <div>
          <h3 className="flush">Who can help?</h3>
          <p className="muted small">
            Finds people in your ramp team with the fewest open ground tasks, for the task causing this delay. Nothing is changed in Jira.
          </p>
        </div>
        <div className="card-actions">
          <button type="button" onClick={() => run(loadAnswer)} disabled={busy}>
            {busy ? 'Looking…' : answer ? 'Look again' : 'Find helpers'}
          </button>
          {!teamOptions && (
            <button type="button" className="secondary" onClick={chooseTeam} disabled={busy}>
              Choose team
            </button>
          )}
        </div>
      </header>

      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      {teamOptions && <TeamPicker options={teamOptions} busy={busy} onSave={saveTeam} onCancel={() => setTeamOptions(null)} />}

      {answer?.message && (
        <p className="notice notice-info" role="status">
          {answer.message}
        </p>
      )}
      {answer?.outcome === 'suggested' && (
        <div role="status">
          <p>
            <strong>
              {answer.task.code} {answer.task.name}
            </strong>{' '}
            needs help. From {answer.team.name}:
          </p>
          <ol>
            {answer.helpers.map((helper) => (
              <li key={helper.accountId}>
                <button type="button" className="link-button" onClick={() => openProfile(helper.accountId)} title="Open this person's profile">
                  {helper.name}
                </button>
                {/* Only when someone else in the team has the same name. */}
                {helper.accountTag && <span className="muted"> (account {helper.accountTag})</span>}: {helper.load}
              </li>
            ))}
          </ol>
          <p>
            <button type="button" className="link-button" onClick={() => onOpenTask(answer.task.key)}>
              Open {answer.task.key} in Jira to assign someone
            </button>
          </p>
          <p className="muted small">
            As of {formatTime(answer.receivedAt)}. Counts open Jira work you can see, not who is on shift or nearby, so ask first.
            {answer.partial && ' The team is large, so not everyone was checked.'}
          </p>
        </div>
      )}
    </section>
  );
}
