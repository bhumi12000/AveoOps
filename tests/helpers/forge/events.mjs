/**
 * Fake `@forge/events`: a Queue whose pushes land in state.forge.queue (the
 * test's site driver delivers them to the consumer), and InvocationError.
 */
import { forge, clone } from './state.mjs';

export const InvocationErrorCode = Object.freeze({ FUNCTION_RETRY_REQUEST: 'FUNCTION_RETRY_REQUEST' });

export class InvocationError {
  constructor({ retryAfter, retryReason, retryData } = {}) {
    this.retryAfter = retryAfter;
    this.retryReason = retryReason;
    this.retryData = retryData;
  }
}

let nextJob = 1;

export class Queue {
  constructor({ key }) {
    this.key = key;
  }

  /** One event or a list of up to 50, as the real Queue.push. */
  async push(events) {
    const list = Array.isArray(events) ? events : [events];
    if (list.length === 0 || list.length > 50) throw new Error(`Queue.push takes 1 to 50 events, got ${list.length}`);
    const jobId = `job-${nextJob++}`;
    for (const event of list) {
      const entry = {
        queue: this.key,
        jobId,
        body: clone(event.body),
        dueAt: Date.now() + (event.delayInSeconds ?? 0) * 1000,
        retryCount: 0,
      };
      forge.queue.push(entry);
      forge.pushed.push(entry);
    }
    return { jobId };
  }
}
