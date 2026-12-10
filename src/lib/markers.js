/**
 * "Markers" are small records that background functions write to Forge
 * Key-Value Storage (KVS) to prove they ran.
 *
 * Triggers, queue consumers and Rovo actions are invoked by Atlassian, not by the
 * browser, so they have no way to answer the readiness page directly. Instead
 * each one saves a marker such as { at: '2026-12-10T09:00:00Z', ... } and the
 * page reads the markers back through a resolver.
 *
 * KVS is called with the app's own identity; there is no user involved.
 */
import { kvs } from '@forge/kvs';
import { MARKER_KEYS } from '../config';

/**
 * Saves a marker for one background function.
 *
 * @param {keyof typeof MARKER_KEYS} name Which function is reporting in.
 * @param {object} details Extra JSON-safe facts worth showing in the UI.
 */
export async function recordMarker(name, details = {}) {
  await kvs.set(MARKER_KEYS[name], { at: new Date().toISOString(), ...details });
}

/**
 * Reads every marker in one request.
 *
 * @returns {Promise<Record<string, object|null>>} Marker per function name, or null if it never ran.
 */
export async function readAllMarkers() {
  const names = Object.keys(MARKER_KEYS);
  const { successfulKeys } = await kvs.batchGet(names.map((name) => ({ key: MARKER_KEYS[name] })));

  // batchGet only returns keys that exist, so start every marker at null.
  const markers = Object.fromEntries(names.map((name) => [name, null]));
  for (const item of successfulKeys) {
    const name = names.find((candidate) => MARKER_KEYS[candidate] === item.key);
    if (name) markers[name] = item.value;
  }
  return markers;
}
