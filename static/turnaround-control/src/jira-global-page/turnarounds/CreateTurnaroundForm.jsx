/**
 * "New turnaround" form.
 *
 * The aircraft list comes from Jira Assets (resolver `listAircraft`). On
 * submit, the backend creates the Turnaround work item, its tasks and their
 * Blocks links in Jira, verifies the links, and returns the new key; this can
 * take several seconds, so the button shows progress and cannot be pressed twice.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { callResolver } from '../lib/api';
import { toLocalInputValue, nextQuarterHour, LOCAL_TIME_ZONE } from '../lib/format';

const MINUTE_MS = 60 * 1000;

/**
 * One labelled form field with its error message.
 * @param {{ id: string, label: string, error?: string, hint?: string, children: React.ReactNode }} props
 */
function Field({ id, label, error, hint, children }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && !error && <p className="muted small">{hint}</p>}
      {error && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

/** @param {{ onCancel: () => void, onCreated: (result: object) => void }} props */
export default function CreateTurnaroundForm({ onCancel, onCreated }) {
  const [aircraftState, setAircraftState] = useState({ status: 'loading', aircraft: [], schemaFound: true, error: null });
  const defaultOnBlock = useMemo(() => nextQuarterHour(), []);
  const [form, setForm] = useState({
    aircraftObjectId: '',
    flightNumber: '',
    stand: '',
    scheduledOnBlock: toLocalInputValue(defaultOnBlock),
    scheduledOffBlock: toLocalInputValue(new Date(defaultOnBlock.getTime() + 40 * MINUTE_MS)),
  });
  // Until the person edits off-block, keep it at on-block + the template's standard time.
  const [offBlockTouched, setOffBlockTouched] = useState(false);
  const [submit, setSubmit] = useState({ status: 'idle', error: null, fieldErrors: {} });

  useEffect(() => {
    callResolver('listAircraft')
      .then((data) => setAircraftState({ status: 'done', aircraft: data.aircraft, schemaFound: data.schemaFound, truncated: data.truncated, error: null }))
      .catch((error) => setAircraftState({ status: 'done', aircraft: [], schemaFound: true, error: error.message }));
  }, []);

  const selectedAircraft = aircraftState.aircraft.find((item) => item.objectId === form.aircraftObjectId) ?? null;
  const standardMin = selectedAircraft?.template.standardTurnaroundMin ?? 40;

  /** Updates one field; moving on-block (or changing aircraft) also moves an untouched off-block. */
  const update = (name, value) => {
    setForm((current) => {
      const next = { ...current, [name]: value };
      if (!offBlockTouched && (name === 'scheduledOnBlock' || name === 'aircraftObjectId')) {
        const aircraft = aircraftState.aircraft.find((item) => item.objectId === next.aircraftObjectId);
        const minutes = aircraft?.template.standardTurnaroundMin ?? 40;
        const onBlock = new Date(next.scheduledOnBlock);
        if (!Number.isNaN(onBlock.getTime())) next.scheduledOffBlock = toLocalInputValue(new Date(onBlock.getTime() + minutes * MINUTE_MS));
      }
      return next;
    });
    if (name === 'scheduledOffBlock') setOffBlockTouched(true);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setSubmit({ status: 'pending', error: null, fieldErrors: {} });
    // datetime-local values are local time without a zone; Date() reads them as local, toISOString() sends UTC.
    const toIso = (value) => {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? '' : date.toISOString();
    };
    try {
      const result = await callResolver('createTurnaround', {
        ...form,
        scheduledOnBlock: toIso(form.scheduledOnBlock),
        scheduledOffBlock: toIso(form.scheduledOffBlock),
      });
      onCreated(result);
    } catch (error) {
      setSubmit({ status: 'idle', error: error.message, fieldErrors: error.details?.fieldErrors ?? {} });
    }
  };

  const errors = submit.fieldErrors;
  const pending = submit.status === 'pending';

  return (
    <>
      <header className="page-header">
        <div>
          <button type="button" className="link-button" onClick={onCancel} disabled={pending}>
            ← All turnarounds
          </button>
          <h2 className="section-title">New turnaround</h2>
          <p className="muted">
            Creates a Turnaround work item in TURN with {selectedAircraft?.template.taskCount ?? 12} ground tasks and their Blocks
            dependencies. Times are in your time zone ({LOCAL_TIME_ZONE}).
          </p>
        </div>
      </header>

      <form className="card form" onSubmit={handleSubmit} noValidate>
        <Field
          id="aircraft"
          label="Aircraft (from Assets)"
          error={errors.aircraftObjectId ?? aircraftState.error}
          hint={
            selectedAircraft
              ? `${selectedAircraft.template.name}, standard ${selectedAircraft.template.standardTurnaroundMin} min` +
                (selectedAircraft.template.matched ? '' : ' (default template: aircraft type not recognised)')
              : undefined
          }
        >
          <select
            id="aircraft"
            value={form.aircraftObjectId}
            onChange={(event) => update('aircraftObjectId', event.target.value)}
            disabled={aircraftState.status === 'loading' || pending}
            aria-invalid={Boolean(errors.aircraftObjectId)}
            required
          >
            <option value="">{aircraftState.status === 'loading' ? 'Loading aircraft…' : 'Choose an aircraft'}</option>
            {aircraftState.aircraft.map((item) => (
              <option key={item.objectId} value={item.objectId}>
                {[item.registration, item.aircraftType, item.operator].filter(Boolean).join(' · ')}
              </option>
            ))}
          </select>
        </Field>
        {aircraftState.status === 'done' && !aircraftState.error && aircraftState.aircraft.length === 0 && (
          <p className="notice notice-info">No aircraft found. Add Aircraft objects to the AveoOps Airport schema in Assets.</p>
        )}
        {aircraftState.truncated && (
          <p className="notice notice-info">
            Only the first {aircraftState.aircraft.length} aircraft are listed. If yours is missing, ask an admin to narrow the Aircraft
            objects in Assets.
          </p>
        )}
        {!aircraftState.schemaFound && (
          <p className="notice notice-info">The AveoOps Airport schema was not found, so aircraft from every schema are listed.</p>
        )}

        <div className="field-row">
          <Field id="flight" label="Flight number" error={errors.flightNumber}>
            <input
              id="flight"
              value={form.flightNumber}
              onChange={(event) => update('flightNumber', event.target.value)}
              placeholder="AI504"
              autoComplete="off"
              disabled={pending}
              aria-invalid={Boolean(errors.flightNumber)}
              required
            />
          </Field>
          <Field id="stand" label="Stand" error={errors.stand}>
            <input
              id="stand"
              value={form.stand}
              onChange={(event) => update('stand', event.target.value)}
              placeholder="12"
              autoComplete="off"
              disabled={pending}
              aria-invalid={Boolean(errors.stand)}
              required
            />
          </Field>
        </div>

        <div className="field-row">
          <Field id="on-block" label="Scheduled on-block" error={errors.scheduledOnBlock}>
            <input
              id="on-block"
              type="datetime-local"
              value={form.scheduledOnBlock}
              onChange={(event) => update('scheduledOnBlock', event.target.value)}
              disabled={pending}
              aria-invalid={Boolean(errors.scheduledOnBlock)}
              required
            />
          </Field>
          <Field
            id="off-block"
            label="Scheduled off-block"
            error={errors.scheduledOffBlock}
            hint={offBlockTouched ? undefined : `On-block + ${standardMin} min`}
          >
            <input
              id="off-block"
              type="datetime-local"
              value={form.scheduledOffBlock}
              onChange={(event) => update('scheduledOffBlock', event.target.value)}
              disabled={pending}
              aria-invalid={Boolean(errors.scheduledOffBlock)}
              required
            />
          </Field>
        </div>

        {submit.error && <div className="notice notice-fail">{submit.error}</div>}

        <div className="form-actions">
          <button type="submit" disabled={pending || aircraftState.status === 'loading'}>
            {pending ? 'Creating tasks and dependencies in Jira…' : 'Create turnaround'}
          </button>
          <button type="button" className="secondary" onClick={onCancel} disabled={pending}>
            Cancel
          </button>
        </div>
      </form>
    </>
  );
}
