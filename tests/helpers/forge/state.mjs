/**
 * Shared state of the in-memory Forge runtime used by the Phase 3 automated
 * live-scenario tests (tests/phase3Live.test.mjs).
 *
 * The loader hook (loader.mjs) makes every `import ... from '@forge/api'`,
 * `'@forge/kvs'` and `'@forge/events'` in src/ load the fakes in this folder
 * instead of the real Forge packages. The fakes keep everything here, so a
 * test can look at what the real code did: every REST request, every KVS
 * write, every queue push. Nothing ever leaves the process.
 */

export const forge = {
  /** Answers one product REST call: ({ identity, method, path, body }) => { status, body }. */
  jira: null,
  /** Answers one Teamwork Graph query: ({ query, variables }) => { status, body }. */
  teamworkGraph: null,
  /** Forge KVS: key -> { value, expiresAt|null }. */
  kv: new Map(),
  /** Every KVS write (set/delete), in order: { op, key }. */
  kvWrites: [],
  /** Events pushed to async queues, not yet consumed. */
  queue: [],
  /** Every queue push, in order (for counting). */
  pushed: [],
  /** Every REST request, in order: { identity, method, path, body }. */
  requests: [],
};

/** Clears everything (call before each test). */
export function resetForge() {
  forge.jira = null;
  forge.teamworkGraph = null;
  forge.kv.clear();
  forge.kvWrites.length = 0;
  forge.queue.length = 0;
  forge.pushed.length = 0;
  forge.requests.length = 0;
}

/** Deep copy, so stored values cannot be changed by the caller afterwards (as with real storage). */
export const clone = (value) => (value === undefined ? undefined : structuredClone(value));
