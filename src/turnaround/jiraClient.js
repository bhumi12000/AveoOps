/**
 * Helpers for the Phase 1 Jira and Assets calls.
 *
 * The Phase 0 helper `checkedRequest` never throws; it reports. Real features
 * want the opposite: a call either returns its JSON or stops the operation with
 * a clear message. `jiraRequest` adds that behaviour on top of `checkedRequest`,
 * so both phases share one request path.
 */
import { checkedRequest } from '../lib/productRequest';
import { UserFacingError } from './model';

/**
 * Turns a failed Jira/Assets response into one readable sentence. Jira error
 * bodies look like { errorMessages: [...], errors: { field: message } }.
 *
 * @param {{status: number|null, data: any, excerpt: string}} result
 */
function describeFailure(result) {
  const data = result.data ?? {};
  // Bulk create returns errors as a list of { failedElementNumber, elementErrors: {...} }.
  const collections = Array.isArray(data.errors) ? data.errors.map((error) => error.elementErrors ?? {}) : [data];
  const parts = collections.flatMap((collection) => [
    ...(Array.isArray(collection.errorMessages) ? collection.errorMessages : []),
    ...(Array.isArray(collection.errors) ? [] : Object.entries(collection.errors ?? {}).map(([field, message]) => `${field}: ${message}`)),
  ]);
  if (parts.length > 0) return parts.join('; ');
  if (result.status) return `HTTP ${result.status}`;
  return result.excerpt;
}

/**
 * Calls a Jira (or Assets) REST route and returns the parsed JSON body.
 *
 * Calls run as the current user by default (`api.asUser()`), so Jira applies
 * that person's permissions and the audit trail shows who did what.
 *
 * @param {object} params
 * @param {string} params.label  What the call does, used in error messages ("Create turnaround").
 * @param {import('@forge/api').Route} params.path Built with the `route` tagged template.
 * @param {'GET'|'POST'|'PUT'|'DELETE'} [params.method]
 * @param {object} [params.body] Sent as JSON.
 * @param {'user'|'app'} [params.identity]
 * @returns {Promise<any>} The response JSON (null for empty responses such as 201/204).
 * @throws {UserFacingError} When Jira answers with an error status.
 */
export async function jiraRequest({ label, path, method = 'GET', body, identity = 'user' }) {
  const result = await checkedRequest({
    label,
    identity,
    path,
    options: { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
  });
  if (!result.ok) {
    throw new UserFacingError(`${label} failed: ${describeFailure(result)}`, { status: result.status });
  }
  return result.data;
}

/**
 * Runs `worker` for every item with at most `limit` calls in flight at once.
 * Used for issue links: Jira has no bulk link API, and a dozen calls one after
 * another would be slow, while firing all at once risks rate limiting.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<PromiseSettledResult<R>[]>} One settled result per item, in input order.
 */
export async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function lane() {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: 'fulfilled', value: await worker(items[index], index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}
