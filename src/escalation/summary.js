/**
 * What the page, the list and the ramp-team panel show about escalation
 * (design: docs/PHASE3_ARCHITECTURE.md, section 7), reduced from the state
 * record `esc:<key>` that the background evaluation saves.
 *
 * The browser never sees the ledger details (effect ids, pending lists);
 * only what a person needs: is it escalated, which escalation, since when,
 * which tasks AveoOps flagged, and anything that went wrong.
 *
 * Pure module: no Forge imports.
 */
import { STATE_VERSION } from './evaluate.js';

/** Problems shown to people: Jira refused something, or it kept failing. */
function visibleProblems(problems) {
  return (problems ?? [])
    .filter((problem) => problem && (problem.transient === false || problem.scope === 'flags'))
    .slice(0, 3)
    .map((problem) => ({ message: String(problem.message ?? 'Unknown problem'), at: problem.at ?? null }));
}

/**
 * @param {unknown} value The `esc:<key>` record.
 * @param {string} turnaroundKey
 * @returns {null | {
 *   status: 'none'|'over'|'within'|'closed',
 *   escalated: boolean,
 *   episode: number|null,
 *   escalationKey: string|null,
 *   openedAt: string|null,
 *   delayMin: number|null,
 *   notifiedLevel: number|null,
 *   cause: object|null,
 *   turnaroundFlagged: boolean,
 *   flaggedTasks: Array<{ key: string, reason: string|null }>,
 *   waitingToWrite: number,
 *   problems: Array<{ message: string, at: string|null }>,
 *   lastEvaluatedAt: string|null,
 * }}
 */
export function summarizeEscalationState(value, turnaroundKey) {
  if (!value || typeof value !== 'object' || value.version !== STATE_VERSION || value.turnaroundKey !== turnaroundKey) return null;
  const owned = Array.isArray(value.flags?.owned) ? value.flags.owned : [];
  const status = ['none', 'over', 'within', 'closed'].includes(value.status) ? value.status : 'none';
  return {
    status,
    // Escalated: an open escalation episode (over the threshold or back within it).
    escalated: status === 'over' || status === 'within',
    episode: Number.isInteger(value.episode) ? value.episode : null,
    escalationKey: typeof value.escalationKey === 'string' ? value.escalationKey : null,
    openedAt: typeof value.escalationOpenedAt === 'string' ? value.escalationOpenedAt : null,
    delayMin: Number.isFinite(value.delayMin) ? value.delayMin : null,
    notifiedLevel: Number.isFinite(value.notifiedLevel) ? value.notifiedLevel : null,
    cause: value.cause ?? null,
    turnaroundFlagged: owned.some((flag) => flag.target === 'turnaround'),
    flaggedTasks: owned.filter((flag) => flag.target === 'task').map((flag) => ({ key: flag.key, reason: flag.reason ?? null })),
    waitingToWrite: Array.isArray(value.pending) ? value.pending.length : 0,
    problems: visibleProblems(value.problems),
    lastEvaluatedAt: typeof value.lastEvaluatedAt === 'string' ? value.lastEvaluatedAt : null,
  };
}
