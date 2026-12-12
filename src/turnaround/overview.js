/**
 * Phase 5: the operations overview — which turnarounds are active right now,
 * and of those, which are escalated, trending late or on time.
 *
 * One rule for both places that show it: the Turnarounds list (summary strip
 * and filter) and the Rovo "At-risk departures" action. If they used separate
 * code, the page and the agent could disagree about the same turnaround.
 *
 * "Active" is the automatic sweep's own window (`isActive`, src/escalation/
 * sweep.js): from 30 min before scheduled on-block to 3 h after scheduled
 * off-block, and not completed.
 *
 * Pure module: explicit `.js` imports, no Forge imports. Works on the items
 * `listTurnarounds()` returns (cached forecast + escalation summary), so it
 * adds no Jira call.
 */
import { isActive } from '../escalation/sweep.js';

/** Not escalated yet, but this many minutes late or more: worth watching. */
export const TRENDING_LATE_MIN = 3;

/** The groups, in the order the page shows them. */
export const OVERVIEW_GROUPS = Object.freeze(['escalated', 'trendingLate', 'onTime', 'noForecast']);

/**
 * @param {{ scheduledOnBlock: string, scheduledOffBlock: string, forecast?: object|null, escalation?: object|null }} item
 * @param {number} now
 * @returns {'escalated'|'trendingLate'|'onTime'|'noForecast'|'inactive'}
 */
export function overviewGroup(item, now) {
  if (!isActive(item, now)) return 'inactive';
  if (item.escalation?.escalated) return 'escalated';
  const delayMin = item.forecast?.delayMin;
  if (!Number.isFinite(delayMin)) return 'noForecast';
  return delayMin >= TRENDING_LATE_MIN ? 'trendingLate' : 'onTime';
}

/**
 * @param {Array<object>} items
 * @param {number} now
 * @returns {{ active: number, escalated: number, trendingLate: number, onTime: number, noForecast: number }}
 */
export function summarizeOverview(items, now) {
  const counts = { active: 0, escalated: 0, trendingLate: 0, onTime: 0, noForecast: 0 };
  for (const item of items) {
    const group = overviewGroup(item, now);
    if (group === 'inactive') continue;
    counts.active += 1;
    counts[group] += 1;
  }
  return counts;
}
