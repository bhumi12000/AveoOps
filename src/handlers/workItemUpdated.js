/**
 * Product trigger: runs whenever a Jira work item is updated.
 *
 * Phase 0 recorded a marker here to prove events arrive (the readiness page
 * still shows it). Phase 3 adds the real work (design:
 * docs/PHASE3_ARCHITECTURE.md, 5.4): when a turnaround's task, the turnaround
 * itself or one of its Delay Escalations changes, queue one evaluation of
 * that turnaround. Bursts are coalesced, so creating a turnaround (about 40
 * edits) or a crew moving several tasks queues one evaluation, not dozens.
 *
 * The evaluation also writes a new change token, so a task moved on the Jira
 * board reaches open AveoOps pages within seconds instead of at their 30 s
 * full refresh (left over from Phase 2).
 *
 * @param {object} event Jira event payload (see Forge "Jira events" docs).
 */
import { route } from '@forge/api';
import { checkedRequest } from '../lib/productRequest';
import { recordMarker } from '../lib/markers';
import { classifyUpdate, turnaroundKeyFrom } from '../escalation/trigger';
import { requestEvaluation } from '../lib/escalationPorts';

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
    selfGenerated: event?.selfGenerated ?? null,
  });

  const decision = classifyUpdate(event);
  if (decision.action === 'ignore') return;

  // Which turnaround? Read the work item's AveoOps property, as the app.
  const result = await checkedRequest({
    label: `Read ${decision.issueKey}`,
    identity: 'app',
    path: route`/rest/api/3/issue/${decision.issueKey}/properties/${decision.propertyKey}`,
  });
  if (!result.ok) {
    // 404: not an AveoOps work item. Anything else: the sweep catches up.
    if (result.status !== 404) console.warn(`Trigger: reading ${decision.issueKey} failed (${result.status}): ${result.excerpt}`);
    return;
  }
  const turnaroundKey = turnaroundKeyFrom(decision.kind, decision.issueKey, result.data?.value);
  if (!turnaroundKey) return;

  try {
    const pushed = await requestEvaluation(turnaroundKey, 'trigger');
    console.log(`Trigger: ${decision.issueKey} changed; evaluation of ${turnaroundKey} ${pushed ? 'queued' : 'already queued'}.`);
  } catch (error) {
    // The sweep queues every active turnaround within five minutes anyway.
    console.warn(`Trigger: queueing the evaluation of ${turnaroundKey} failed`, error?.message ?? error);
  }
}
