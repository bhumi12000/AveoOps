/**
 * The per-turnaround lease (design: docs/PHASE3_ARCHITECTURE.md, 5.2.3, layer 1).
 *
 * Only one evaluation of a turnaround should run at a time. The lease makes
 * overlap rare; it is an optimisation, NOT the guarantee. KVS has no
 * compare-and-set, so two runs taking over the same expired lease at the
 * same moment could both believe they hold it. The effects layer stays
 * correct even then (5.2.3, layer 2).
 *
 *   lease:<key> = { owner, until }, created only if absent (FAIL_IF_EXISTS).
 *   It lasts 150 s, longer than the consumer's 120 s timeout. Forge stops an
 *   invocation at its timeout, so a holder can never outlive its lease.
 *
 * Pure module: the storage is passed in (a `kv` port).
 */
import { ESCALATION_KEY_PREFIXES } from '../config.js';

export const LEASE_MS = 150 * 1000;

export const leaseKey = (turnaroundKey) => `${ESCALATION_KEY_PREFIXES.lease}${turnaroundKey}`;

/**
 * Tries to take the lease.
 *
 * @param {object} params
 * @param {{ get: Function, delete: Function, create: (key: string, value: any) => Promise<boolean> }} params.kv
 *   `create` writes only if the key does not exist, and says whether it did.
 * @param {string} params.turnaroundKey
 * @param {string} params.owner A unique id for this run.
 * @param {number} params.now
 * @returns {Promise<{ held: boolean, takenOver: boolean, holder?: string }>}
 */
export async function acquireLease({ kv, turnaroundKey, owner, now }) {
  const key = leaseKey(turnaroundKey);
  const value = { owner, until: now + LEASE_MS };
  if (await kv.create(key, value)) return { held: true, takenOver: false };

  const existing = await kv.get(key);
  // Deleted between our create and our read: try once more.
  if (!existing) return { held: await kv.create(key, value), takenOver: false };
  if (Number(existing.until) > now) return { held: false, takenOver: false, holder: existing.owner };

  // Expired: its holder crashed or timed out. Take it over.
  await kv.delete(key);
  return { held: await kv.create(key, value), takenOver: true };
}

/**
 * Releases the lease, but only if this run still holds it (a slow run must
 * never delete the lease of the run that took over from it).
 */
export async function releaseLease({ kv, turnaroundKey, owner }) {
  const key = leaseKey(turnaroundKey);
  const existing = await kv.get(key);
  if (existing?.owner === owner) await kv.delete(key);
}
