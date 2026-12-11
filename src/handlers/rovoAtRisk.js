/**
 * Rovo action: "At-risk departures" (design: docs/PHASE4_ARCHITECTURE.md §2.5).
 *
 * Uses the cached forecast `listTurnarounds()` already carries (the same
 * data the AveoOps page's list shows), so this stays fast with many
 * turnarounds: no extra per-turnaround Jira read. `isActive` is the exact
 * function the automatic sweep uses to decide which turnarounds it still
 * watches, reused as is.
 */
import { listTurnarounds } from '../turnaround/service';
import { isActive } from '../escalation/sweep.js';
import { flightLabel, formatDelay, formatUtc } from '../escalation/text.js';

/** `listTurnarounds()` items carry `registration` flat; `flightLabel` wants `aircraft.registration`. */
const label = (item) => flightLabel({ flightNumber: item.flightNumber, aircraft: { registration: item.registration }, key: item.key });

/** Not escalated yet, but close enough to the 5-minute threshold to flag. */
const TRENDING_LATE_MIN = 3;

export async function handler() {
  const { items } = await listTurnarounds();
  const now = Date.now();
  const active = items.filter((item) => isActive(item, now));

  const escalated = active.filter((item) => item.escalation?.escalated);
  const trending = active.filter((item) => !item.escalation?.escalated && Number.isFinite(item.forecast?.delayMin) && item.forecast.delayMin >= TRENDING_LATE_MIN);

  if (escalated.length === 0 && trending.length === 0) {
    return `Nothing at risk right now, out of ${active.length} active turnaround${active.length === 1 ? '' : 's'}.`;
  }

  const lines = [];
  if (escalated.length > 0) {
    lines.push('Escalated:');
    for (const item of escalated) {
      const since = item.escalation.openedAt ? formatUtc(item.escalation.openedAt) : 'earlier';
      lines.push(`- ${label(item)} (${item.key}): ${formatDelay(item.forecast?.delayMin)}, open since ${since} (${item.escalation.escalationKey ?? 'key unknown'}).`);
    }
  }
  if (trending.length > 0) {
    lines.push('Trending late (not yet escalated):');
    for (const item of trending) lines.push(`- ${label(item)} (${item.key}): predicted ${formatDelay(item.forecast.delayMin)}.`);
  }
  return lines.join('\n');
}
