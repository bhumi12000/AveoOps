/**
 * What Phase 3 writes in Jira: the Delay Escalation's summary and
 * description, the comments, and the property stored on the escalation
 * (design: docs/PHASE3_ARCHITECTURE.md, sections 5.1 and 5.3).
 *
 * Every body is Atlassian Document Format (ADF) built only from plain text
 * nodes (plus bold labels). Task names, notes and reasons come from Jira and
 * from crews, so they are never interpreted as markup: a note such as
 * "*urgent* [link](x)" appears exactly as typed.
 *
 * Times are written in UTC with the zone named, because Jira shows comment
 * text as is to readers in any time zone (the same rule as Phase 1 and 2).
 *
 * Pure module: no Forge imports.
 */
import { ESCALATION_STEP_MIN, ESCALATION_THRESHOLD_MIN } from './rules.js';

/** Jira's limit for a summary. */
const SUMMARY_MAX = 255;

/** "10:42 UTC", or "unknown" for a missing time. */
export function formatUtc(iso) {
  const ms = Date.parse(iso ?? '');
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(11, 16)} UTC` : 'unknown';
}

/** "+9 min", "on time" or "3 min early". */
export function formatDelay(delayMin) {
  if (!Number.isFinite(delayMin)) return 'unknown';
  if (delayMin > 0) return `+${delayMin} min`;
  if (delayMin < 0) return `${-delayMin} min early`;
  return 'on time';
}

// --- ADF helpers -------------------------------------------------------------------

/** A text node; empty strings are dropped by `paragraph` (ADF rejects empty text). */
const text = (value, strong = false) => ({ type: 'text', text: String(value), ...(strong ? { marks: [{ type: 'strong' }] } : {}) });

/** A paragraph from text nodes and strings; nothing empty is kept. */
function paragraph(...parts) {
  const content = parts
    .filter((part) => part !== null && part !== undefined && part !== '')
    .map((part) => (typeof part === 'string' ? text(part) : part))
    .filter((node) => node.type !== 'text' || node.text.length > 0);
  return { type: 'paragraph', content };
}

const doc = (...paragraphs) => ({ type: 'doc', version: 1, content: paragraphs.filter((p) => p && p.content.length > 0) });

// --- Pieces ------------------------------------------------------------------------

/** "AI504 VT-ABC" (whatever is known). Exported: reused by the Phase 4 Rovo actions. */
export function flightLabel(view) {
  return [view?.flightNumber, view?.aircraft?.registration].filter(Boolean).join(' ') || view?.key || 'Turnaround';
}

/**
 * One sentence naming the cause found by rules.escalationCause.
 *
 * @param {object|null} cause
 * @returns {string}
 */
export function describeCause(cause) {
  if (!cause) return 'No single task is late; the delay builds up along the critical path.';
  const task = `${cause.name} (${cause.code})`;
  if (cause.kind === 'delayReported') {
    const delay = cause.delay ?? {};
    const who = delay.reportedByName ? `, reported by ${delay.reportedByName}` : '';
    const note = delay.note ? `. Note: ${delay.note}` : '';
    return `${task}: delay reported, ${delay.reasonLabel ?? 'reason not given'}, ${delay.minutes} min${who}${note}`;
  }
  if (cause.kind === 'overrunning') return `${task}: running longer than planned`;
  return `${task}: not started on time (planned ${formatUtc(cause.plannedStart)})`;
}

/** "CAT → BOA → DOC → PSH", or "–". Exported: reused by the Phase 4 Rovo actions. */
export const criticalPathText = (view) => (view?.forecast?.criticalPath?.length ? view.forecast.criticalPath.join(' → ') : '–');

// --- The escalation ------------------------------------------------------------------

/**
 * "Delay: AI504 VT-ABC, predicted off-block +9 min (TURN-15)", at most 255 characters.
 *
 * @param {{ view: object, delayMin: number }} params
 */
export function escalationSummary({ view, delayMin }) {
  const summary = `Delay: ${flightLabel(view)}, predicted off-block ${formatDelay(delayMin)} (${view.key})`;
  return summary.length <= SUMMARY_MAX ? summary : `${summary.slice(0, SUMMARY_MAX - 1)}…`;
}

/**
 * The escalation's description.
 *
 * @param {object} params
 * @param {object} params.view The turnaround view at the time of writing.
 * @param {number} params.delayMin Predicted delay now.
 * @param {object|null} params.cause From rules.escalationCause.
 * @param {string|null} [params.assigneeNote] Why it is unassigned (D3), if it is.
 */
export function escalationDescription({ view, delayMin, cause, assigneeNote = null }) {
  return doc(
    paragraph(text('Opened automatically by AveoOps. ', true), `The predicted off-block of ${flightLabel(view)} on stand ${view.stand ?? '–'} is ${formatDelay(delayMin)}.`),
    paragraph(
      text('Scheduled off-block: ', true),
      formatUtc(view.scheduledOffBlock),
      '. ',
      text('Predicted off-block: ', true),
      formatUtc(view.forecast?.predictedOffBlock),
      '.',
    ),
    paragraph(text('Cause: ', true), describeCause(cause)),
    paragraph(text('Critical path: ', true), criticalPathText(view)),
    paragraph(text('Turnaround: ', true), view.key),
    paragraph(
      `AveoOps escalates when the predicted delay reaches ${ESCALATION_THRESHOLD_MIN} min, and comments here each time it grows by another ${ESCALATION_STEP_MIN} min or drops back below. ` +
        'Close this escalation when it has been dealt with; AveoOps never closes it.',
    ),
    assigneeNote ? paragraph(text('Assignee: ', true), assigneeNote) : null,
  );
}

/**
 * The property stored on the escalation in its create request, holding its
 * effect id: the proof that this escalation exists (design 5.2.1).
 */
export function escalationProperty({ effectId, view, episode, openedAt, delayMinAtOpen, level, cause }) {
  return {
    effectId,
    turnaroundKey: view.key,
    episode,
    openedAt,
    thresholdMin: ESCALATION_THRESHOLD_MIN,
    delayMinAtOpen,
    level,
    cause: cause ? { taskKey: cause.taskKey, code: cause.code, kind: cause.kind } : null,
  };
}

// --- Comments ----------------------------------------------------------------------

/**
 * The body of one escalation comment.
 *
 * @param {object} params
 * @param {'turnaroundComment'|'worse'|'within'|'crossedAgain'} params.kind
 * @param {object} params.view
 * @param {number} params.delayMin
 * @param {object|null} params.cause
 * @param {string} [params.escalationKey] For the turnaround comment: the escalation it announces.
 * @param {number} [params.previousLevel] For "worse": the level announced before.
 */
export function commentBody({ kind, view, delayMin, cause, escalationKey, previousLevel }) {
  const predicted = `Predicted off-block ${formatUtc(view.forecast?.predictedOffBlock)} (${formatDelay(delayMin)}; scheduled ${formatUtc(view.scheduledOffBlock)}).`;
  const causeLine = paragraph(text('Cause: ', true), describeCause(cause));
  switch (kind) {
    case 'turnaroundComment':
      return doc(
        paragraph(text('AveoOps: Delay Escalation opened. ', true), `${escalationKey ?? 'A Delay Escalation'} was opened for ${flightLabel(view)}. ${predicted}`),
        causeLine,
      );
    case 'worse':
      return doc(
        paragraph(
          text('AveoOps: delay growing. ', true),
          `The predicted delay is now ${formatDelay(delayMin)}${Number.isFinite(previousLevel) ? ` (last reported at +${previousLevel} min)` : ''}. ${predicted}`,
        ),
        causeLine,
      );
    case 'within':
      return doc(
        paragraph(
          text('AveoOps: back within threshold. ', true),
          `The predicted delay is ${formatDelay(delayMin)}, under ${ESCALATION_THRESHOLD_MIN} min. ${predicted} This escalation stays open until someone closes it.`,
        ),
      );
    case 'crossedAgain':
      return doc(paragraph(text('AveoOps: delay back over the threshold. ', true), `The predicted delay is ${formatDelay(delayMin)} again. ${predicted}`), causeLine);
    default:
      throw new Error(`Unknown escalation comment kind: ${kind}`);
  }
}

/**
 * The property stored on every Phase 3 comment in its create request (design
 * 5.2.1). `level` is kept for a "crossed again" comment, so the level it
 * announced can be read back from Jira when the cached state is rebuilt.
 */
export const commentProperty = ({ effectId, turnaroundKey, level }) => ({
  effectId,
  turnaroundKey,
  ...(Number.isFinite(level) ? { level } : {}),
});

/** The text that replaces a duplicate comment when Jira will not let AveoOps delete it (design 5.2.4, B9). */
export const duplicateCommentBody = () => doc(paragraph('(Duplicate AveoOps comment, see the comment above.)'));

/** The comment added to a duplicate escalation when it is closed (design 5.2.4). */
export const duplicateEscalationComment = (survivorKey) =>
  doc(
    paragraph(
      text('AveoOps: duplicate. ', true),
      `Duplicate of ${survivorKey}, created by a simultaneous evaluation; nothing to do here.`,
    ),
  );
