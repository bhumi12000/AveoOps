/**
 * The write-ahead ledger for escalation events (design:
 * docs/PHASE3_ARCHITECTURE.md, sections 5.2.1 and 5.2.2).
 *
 * One KVS entry per effect id, `fx:<encoded effect id>`:
 *   { effectId, status, firstAt, lastAt, attempts, writtenAt, settledAt, ref, lastError, ... }
 *
 * The statuses each mean one thing:
 *   intended    "this must exist in Jira, eventually". Blocks nothing: the
 *               next run searches Jira for proof and writes if there is none.
 *   written     proof was confirmed (Jira's response, or a later read).
 *               Blocks a NEW write, but duplicates are still reconciled.
 *   settled     proof read back with exactly one survivor after the settling
 *               window, so no racing writer can still add a duplicate. Only
 *               now may a run skip every Jira read for it.
 *   superseded  an intended follow-up comment that the rules no longer ask
 *               for (the situation changed before it could be written), and
 *               a proof search found nothing. Kept for the record (5.2.1 #6).
 *
 * Jira is the source of truth; the ledger only saves work and records intent.
 *
 * Pure module: the storage is passed in (a `kv` port), so tests use a fake.
 */
import { ESCALATION_KEY_PREFIXES } from '../config.js';

/** Settling window (design 5.2.4): longer than the consumer's 120 s timeout. */
export const SETTLE_AFTER_MS = 150 * 1000;

export const LEDGER_STATUS = Object.freeze({
  intended: 'intended',
  written: 'written',
  settled: 'settled',
  superseded: 'superseded',
});

/**
 * KVS keys may not contain `/`, which effect ids use, so it becomes `:`.
 * Effect ids never contain `:` themselves (ids.js), so this is reversible.
 *
 * @param {string} effectId e.g. TURN-15/e1/worse/1/10
 * @returns {string} e.g. fx:TURN-15:e1:worse:1:10
 */
export const ledgerKey = (effectId) => `${ESCALATION_KEY_PREFIXES.ledger}${effectId.replaceAll('/', ':')}`;

/**
 * Reads and writes ledger entries.
 *
 * @param {{ get: (key: string) => Promise<any>, set: (key: string, value: any) => Promise<void> }} kv
 */
export function createLedger(kv) {
  return {
    /** @returns {Promise<object|null>} */
    async get(effectId) {
      const entry = await kv.get(ledgerKey(effectId));
      return entry && typeof entry === 'object' && entry.effectId === effectId ? entry : null;
    },

    /**
     * Records the intent to write, before the write (step 2 of 5.2.2).
     * Keeps the first time and counts attempts; never moves an entry backwards
     * from written or settled (the caller checks that first).
     */
    async intend(effectId, previous, nowIso, extra = {}) {
      const entry = {
        ...(previous ?? {}),
        ...extra,
        effectId,
        status: LEDGER_STATUS.intended,
        firstAt: previous?.firstAt ?? nowIso,
        lastAt: nowIso,
        attempts: (previous?.attempts ?? 0) + 1,
      };
      await kv.set(ledgerKey(effectId), entry);
      return entry;
    },

    /** Saves an entry as given (written, settled, superseded, or an error on an intent). */
    async put(entry) {
      await kv.set(ledgerKey(entry.effectId), entry);
      return entry;
    },
  };
}
