/**
 * Display helpers for times and delays.
 *
 * The backend stores every time as an ISO 8601 string in UTC. The page shows
 * them in the viewer's local time zone (the browser's), which is what someone
 * working at the airport expects.
 */

/** The viewer's time zone name, e.g. "Asia/Kolkata", shown once on the page. */
export const LOCAL_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** "14:20" */
export function formatTime(iso) {
  return iso ? timeFormat.format(new Date(iso)) : '–';
}

/** "11 Dec, 14:20" */
export function formatDateTime(iso) {
  return iso ? dateTimeFormat.format(new Date(iso)) : '–';
}

/**
 * Plain-language delay against the scheduled off-block time.
 * @param {number|null|undefined} delayMin Positive = late.
 * @returns {{ text: string, tone: 'pass'|'fail'|'idle' }}
 */
export function describeDelay(delayMin) {
  if (delayMin === null || delayMin === undefined) return { text: 'Not computed', tone: 'idle' };
  if (delayMin > 0) return { text: `${delayMin} min late`, tone: 'fail' };
  if (delayMin === 0) return { text: 'On time, no spare', tone: 'pass' };
  return { text: `On time, ${-delayMin} min spare`, tone: 'pass' };
}

/**
 * A `datetime-local` input value ("2026-12-11T14:20") for a Date, in local time.
 * @param {Date} date
 */
export function toLocalInputValue(date) {
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The next quarter hour from now, used as the default on-block time. */
export function nextQuarterHour(now = new Date()) {
  const date = new Date(now);
  date.setSeconds(0, 0);
  date.setMinutes(Math.ceil((date.getMinutes() + 1) / 15) * 15);
  return date;
}

/** Labels for the operational states computed by the backend. */
export const STATE_LABELS = {
  planned: 'Planned',
  inProgress: 'In progress',
  completed: 'Completed',
  notStarted: 'Not started',
  done: 'Done',
};

/** Labels for per-task lateness flags. */
export const FLAG_LABELS = {
  lateStart: 'Late start',
  overrunning: 'Overrunning',
  behindPlan: 'Behind plan',
  outOfSequence: 'Started before blockers finished',
  outOfSequenceConfirmed: 'Started out of sequence (confirmed)',
  delayReported: 'Delay reported',
  flaggedByAveoOps: 'Flagged: not started on time',
};

/** Short explanations shown when hovering over a flag. */
export const FLAG_HINTS = {
  lateStart: 'Not started, and its planned start has passed.',
  overrunning: 'Still running after its planned duration.',
  behindPlan: 'Forecast to finish after its planned finish.',
  outOfSequence: 'Moved on in Jira while a task that blocks it is not Done. The forecast trusts the Jira status.',
  outOfSequenceConfirmed: 'Someone confirmed starting this task while a task that blocks it was not Done. Kept as a record.',
  delayReported: 'The crew reported a delay; the forecast holds the task back until the expected time.',
  flaggedByAveoOps:
    'AveoOps flagged this work item in Jira because it had not started 5 min after its planned start. The flag is removed when it starts.',
};

/**
 * "now", "2 min ago" for a Start offset.
 * @param {number} minutes
 */
export function describeOffset(minutes) {
  return minutes === 0 ? 'Now' : `${minutes} min ago`;
}

/**
 * "10:42:05": the time of day with seconds, for "last updated" labels.
 * @param {number} ms
 */
export function formatClock(ms) {
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(ms));
}
