/**
 * Product trigger: runs whenever a Jira work item is updated.
 *
 * In Phase 3 this is where AveoOps will recompute a turnaround's forecast as a
 * safety net. In Phase 0 it only proves the event arrives, and how quickly, by
 * recording a marker. To test it, edit any work item on the site and refresh
 * the markers on the readiness page.
 *
 * @param {object} event Jira event payload (see Forge "Jira events" docs).
 */
import { recordMarker } from '../lib/markers';

export async function handler(event) {
  const receivedAt = Date.now();

  // `event.issue.fields.updated` is Jira's timestamp for the change. Comparing it
  // with the time we received the event gives the delivery delay.
  const updatedField = event?.issue?.fields?.updated;
  const updatedAt = updatedField ? Date.parse(updatedField) : NaN;

  await recordMarker('workItemTrigger', {
    eventType: event?.eventType ?? null,
    issueKey: event?.issue?.key ?? null,
    deliveryDelayMs: Number.isNaN(updatedAt) ? null : receivedAt - updatedAt,
  });
}
