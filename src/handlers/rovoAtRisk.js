/**
 * Rovo action: "At-risk departures" (design: docs/PHASE4_ARCHITECTURE.md §2.5).
 *
 * Uses the cached forecast `listTurnarounds()` already carries (the same
 * data the AveoOps page's list shows), so this stays fast with many
 * turnarounds: no extra per-turnaround Jira read. Which turnarounds count as
 * escalated or trending late is decided once, in src/turnaround/overview.js,
 * the same rule the page's operations overview uses (Phase 5).
 */
import { listTurnarounds } from '../turnaround/service';
import { flightLabel, formatDelay, formatUtc } from '../escalation/text.js';

/** `listTurnarounds()` items carry `registration` flat; `flightLabel` wants `aircraft.registration`. */
const label = (item) => flightLabel({ flightNumber: item.flightNumber, aircraft: { registration: item.registration }, key: item.key });

export async function handler() {
  // listTurnarounds() has already grouped every item with the same rule the
  // page's overview uses (src/turnaround/overview.js).
  const { items, overview } = await listTurnarounds();
  const escalated = items.filter((item) => item.overviewGroup === 'escalated');
  const trending = items.filter((item) => item.overviewGroup === 'trendingLate');

  if (escalated.length === 0 && trending.length === 0) {
    return `Nothing at risk right now, out of ${overview.active} active turnaround${overview.active === 1 ? '' : 's'}.`;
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
