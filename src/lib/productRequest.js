/**
 * A small wrapper around Forge's product fetch (`requestJira`) that turns every
 * call into a uniform, JSON-safe "check result" object.
 *
 * Why a wrapper? The readiness checks make many REST calls and we want each one
 * to report the same things: which identity made the call (user or app), the
 * HTTP status, how long it took, and a short excerpt of the response. That makes
 * the results easy to show in the UI and to paste into the Phase 0 report.
 */
import api from '@forge/api';

/** Longest response excerpt we keep, so results stay small enough for storage and the UI. */
const MAX_EXCERPT_LENGTH = 400;

/**
 * Picks the Forge requester for the given identity.
 *
 * - 'user' → api.asUser(): the call runs with the permissions of the person who
 *   is using the app. Only possible when a user is present (UI resolvers, Rovo).
 * - 'app'  → api.asApp(): the call runs as the app's own system account. Works in
 *   background functions too, but only sees data the app itself was granted.
 *
 * @param {'user'|'app'} identity
 */
function requesterFor(identity) {
  return identity === 'user' ? api.asUser() : api.asApp();
}

/**
 * Calls a Jira (or JSM / Assets) REST route and returns a check result.
 *
 * The function never throws: network errors and missing-user errors are caught
 * and reported as a failed result, so one broken check cannot stop the others.
 *
 * @param {object} params
 * @param {string} params.label       Human-readable name shown in the UI.
 * @param {'user'|'app'} params.identity Which identity makes the call.
 * @param {import('@forge/api').Route} params.path A route built with the `route` tagged template.
 * @param {RequestInit} [params.options] Extra fetch options (method, body...).
 * @returns {Promise<{label: string, identity: string, ok: boolean, status: number|null, durationMs: number, data: any, excerpt: string}>}
 */
export async function checkedRequest({ label, identity, path, options = {} }) {
  const startedAt = Date.now();
  try {
    const response = await requesterFor(identity).requestJira(path, {
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      ...options,
    });

    // Read the body as text first: some error responses are not valid JSON.
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    return {
      label,
      identity,
      ok: response.ok,
      status: response.status,
      durationMs: Date.now() - startedAt,
      data,
      excerpt: text.slice(0, MAX_EXCERPT_LENGTH),
    };
  } catch (error) {
    // Typical causes: asUser() called where no user exists, or a network failure.
    return {
      label,
      identity,
      ok: false,
      status: null,
      durationMs: Date.now() - startedAt,
      data: null,
      excerpt: `${error.name}: ${error.message}`.slice(0, MAX_EXCERPT_LENGTH),
    };
  }
}

/**
 * Removes the parsed `data` field before a result is sent to the browser or saved.
 * Checks keep `data` internally to read values (such as a workspace ID), but the
 * UI only needs the status and excerpt.
 *
 * @param {ReturnType<typeof checkedRequest> extends Promise<infer R> ? R : never} result
 */
export function withoutData(result) {
  const { data, ...rest } = result;
  return rest;
}
