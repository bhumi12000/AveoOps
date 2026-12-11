/**
 * Calls a backend resolver and unwraps its `{ ok, data | error }` envelope.
 *
 * The Phase 1 resolvers (src/resolvers/turnaroundResolvers.js) never throw;
 * they return `{ ok: false, error, details }` for problems the user should see.
 * This helper turns that back into a thrown error, so components can use a
 * plain try/catch and read `error.details` (for example, per-field messages).
 */
import { invoke } from '@forge/bridge';

/** Error raised for a resolver that answered `{ ok: false }`. */
export class ResolverError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ResolverError';
    this.details = details;
  }
}

/**
 * @param {string} name Resolver name, as defined with resolver.define().
 * @param {object} [payload]
 * @returns {Promise<any>} The resolver's `data`.
 */
export async function callResolver(name, payload) {
  const response = await invoke(name, payload);
  if (!response?.ok) throw new ResolverError(response?.error ?? 'The request failed.', response?.details ?? {});
  return response.data;
}
