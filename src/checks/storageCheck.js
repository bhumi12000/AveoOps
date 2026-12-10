/**
 * Phase 0 check: does Forge Key-Value Storage (KVS) work for this app?
 *
 * It writes a probe value, reads it back, compares it, then deletes it, and
 * reports how long the round trip took. AveoOps will keep task templates and
 * computed forecasts in KVS, so a slow or failing store matters.
 */
import { kvs } from '@forge/kvs';

/** Throwaway key used only by this probe. */
const PROBE_KEY = 'readiness:storage-probe';

export async function runStorageCheck() {
  const startedAt = Date.now();
  const probe = { writtenAt: new Date().toISOString(), random: Math.random() };

  try {
    await kvs.set(PROBE_KEY, probe);
    const readBack = await kvs.get(PROBE_KEY);
    await kvs.delete(PROBE_KEY);
    const afterDelete = await kvs.get(PROBE_KEY);

    // Compare field by field: KVS does not preserve the key order of stored
    // objects, so comparing JSON.stringify() output would report false mismatches.
    const roundTripOk =
      readBack?.writtenAt === probe.writtenAt && readBack?.random === probe.random;
    const deleteOk = afterDelete === undefined;

    return [
      {
        label: 'KVS write, read and delete',
        identity: 'app',
        ok: roundTripOk && deleteOk,
        status: null,
        durationMs: Date.now() - startedAt,
        // Include the actual values so a mismatch can be diagnosed from the page.
        excerpt: JSON.stringify({ roundTripOk, deleteOk, written: probe, readBack, afterDelete: afterDelete ?? 'undefined' }),
        finding: roundTripOk && deleteOk ? 'Forge storage works' : 'Storage round trip did not match',
      },
    ];
  } catch (error) {
    return [
      {
        label: 'KVS write, read and delete',
        identity: 'app',
        ok: false,
        status: null,
        durationMs: Date.now() - startedAt,
        excerpt: `${error.name}: ${error.message}`,
        finding: 'Storage call failed (is the storage:app scope in the manifest?)',
      },
    ];
  }
}
