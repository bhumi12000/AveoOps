/**
 * Effects: making the rules' decisions true in Jira, each event exactly once
 * (design: docs/PHASE3_ARCHITECTURE.md, section 5.2).
 *
 * The rules (rules.js) decide WHAT should exist. This module writes it, and
 * is built so that crashes, retries and two runs at once can never lose an
 * escalation or comment, and never leave a duplicate for good:
 *
 *   1. Every effect has a deterministic id (ids.js).
 *   2. Every Jira write carries that id inside Jira, in the same request
 *      (a property on the escalation or comment), so the write and its proof
 *      can never be separated.
 *   3. Before writing, the run records its intent in the ledger (ledger.js).
 *      An intent blocks nothing; it only says "this must exist".
 *   4. Before writing, the run searches Jira for the proof, by key (never by
 *      JQL, whose index can lag). Found → no write.
 *   5. After writing, and on every later run until the settling window has
 *      passed, duplicates are reconciled by a rule every run applies the same
 *      way: the lowest id survives; the others are removed.
 *
 * Flags are state, not events: they have no ledger entry, and every run
 * compares the wanted flag with what Jira shows now (flags.js, 5.2.5).
 *
 * Pure module: every Jira and storage operation is a port passed in, so the
 * tests (tests/escalationEffects.test.mjs, tests/escalationFlags.test.mjs)
 * run this exact code against a fake Jira that can crash at any step.
 */
import { DUPLICATE_LABEL } from '../config.js';
import { parseJiraDateTime } from '../turnaround/jiraTime.js';
import { decideFlag, flagMarker } from './flags.js';
import { LEDGER_STATUS, SETTLE_AFTER_MS } from './ledger.js';
import { parseEffectId } from './ids.js';
import { duplicateCommentBody, duplicateEscalationComment } from './text.js';

// --- Errors -----------------------------------------------------------------------------

/** The HTTP status carried by an error from a port (null for network errors and timeouts). */
export function errorStatus(error) {
  const status = error?.details?.status ?? error?.status ?? null;
  return Number.isInteger(status) ? status : null;
}

/**
 * A "definite" failure will not succeed by retrying now (bad request, no
 * permission, not found). Anything else (timeouts, 5xx, 429, network) is
 * transient, and its outcome is UNKNOWN: the write may have happened.
 * Either way the next attempt searches for proof before writing again.
 */
export function isTransient(status) {
  return !(status !== null && status >= 400 && status < 500 && status !== 429 && status !== 408);
}

const describe = (error) => String(error?.message ?? error).slice(0, 300);

// --- Small helpers ----------------------------------------------------------------------

/** Jira ids are numeric strings; compare them as numbers (the lowest id survives). */
const byNumericId = (a, b) => Number(a.id) - Number(b.id) || String(a.id).localeCompare(String(b.id));

/** The earliest `created` of the proofs, or `fallbackMs`. */
function earliestCreated(proofs, fallbackMs) {
  const times = proofs.map((proof) => parseJiraDateTime(proof.created)).filter((ms) => ms !== null);
  return times.length > 0 ? Math.min(...times) : fallbackMs;
}

/** Escalations that count: AveoOps's, for this turnaround, not labelled as duplicates. */
export function liveEscalations(escalations, turnaroundKey) {
  return (escalations ?? []).filter(
    (issue) =>
      issue?.property?.turnaroundKey === turnaroundKey &&
      typeof issue.property.effectId === 'string' &&
      !(issue.labels ?? []).includes(DUPLICATE_LABEL),
  );
}

/**
 * The escalation of one episode: the survivor (lowest id) among the live
 * escalations carrying that episode's `open` effect id.
 */
export function escalationOfEpisode(escalations, turnaroundKey, episode) {
  const candidates = liveEscalations(escalations, turnaroundKey)
    .filter((issue) => {
      const parsed = parseEffectId(issue.property.effectId);
      return parsed?.kind === 'open' && parsed.episode === episode;
    })
    .sort(byNumericId);
  return candidates[0] ?? null;
}

/**
 * Creates the effect runner for one evaluation of one turnaround.
 *
 * @param {object} params
 * @param {string} params.turnaroundKey
 * @param {object} params.jira Jira ports (see evaluate.js for the full list).
 * @param {ReturnType<import('./ledger.js').createLedger>} params.ledger
 * @param {() => number} params.clock
 * @param {Array<object>} params.escalations The escalations read at the start of the run.
 */
export function createEffectRunner({ turnaroundKey, jira, ledger, clock, escalations }) {
  /** Escalations as last read; refreshed whenever a proof search reads them again. */
  let escalationsNow = escalations ?? [];
  /** Comment properties read in this run (a comment's property does not change, except by us). */
  const propertyCache = new Map();
  /** What this run did, for the state record and the logs. */
  const report = { writes: 0, retryable: false, problems: [], outcomes: new Map() };

  const nowIso = () => new Date(clock()).toISOString();

  const problem = (scope, error, extra = {}) => {
    const status = errorStatus(error);
    const transient = isTransient(status);
    if (transient) report.retryable = true;
    report.problems.push({ scope, status, transient, message: describe(error), at: nowIso(), ...extra });
    return { status, transient };
  };

  /**
   * Where a comment effect lives: the turnaround, or its episode's
   * escalation. Null while that escalation does not exist yet: every comment
   * of an episode waits for its escalation (the turnaround comment announces
   * it by key, so it waits too).
   */
  function targetOf(effectId) {
    const parsed = parseEffectId(effectId);
    if (!parsed) return null;
    const escalation = escalationOfEpisode(escalationsNow, turnaroundKey, parsed.episode);
    if (!escalation) return null;
    return parsed.kind === 'turnaroundComment' ? turnaroundKey : escalation.key;
  }

  /**
   * Every copy of an effect in Jira, lowest id first: the proof (design 5.2.1).
   * Returns null when it cannot be searched yet (a comment for an escalation
   * that does not exist yet).
   */
  async function proofsFor(effectId) {
    const parsed = parseEffectId(effectId);
    if (parsed?.kind === 'open') {
      escalationsNow = await jira.listEscalations(turnaroundKey);
      return liveEscalations(escalationsNow, turnaroundKey)
        .filter((issue) => issue.property.effectId === effectId)
        .map((issue) => ({ id: issue.id, ref: issue.key, created: issue.created, escalation: issue }))
        .sort(byNumericId);
    }
    const target = targetOf(effectId);
    if (!target) return null;
    const comments = await jira.listAppComments(target);
    const proofs = [];
    for (const comment of comments) {
      if (!propertyCache.has(comment.id)) propertyCache.set(comment.id, await jira.getEffectProperty(comment.id));
      const property = propertyCache.get(comment.id);
      // A comment marked as a duplicate (5.2.4 fallback) no longer counts as proof.
      if (property?.effectId === effectId && property.turnaroundKey === turnaroundKey && !property.duplicateOf) {
        proofs.push({ id: String(comment.id), ref: String(comment.id), created: comment.created, target, property });
      }
    }
    return proofs.sort(byNumericId);
  }

  /** Removes one duplicate (design 5.2.4). Every step is idempotent. */
  async function removeDuplicate(effectId, duplicate, survivor) {
    if (duplicate.escalation) {
      await jira.markEscalationDuplicate(duplicate.escalation, survivor.ref, duplicateEscalationComment(survivor.ref));
      return;
    }
    try {
      await jira.deleteComment(duplicate.target, duplicate.id);
    } catch (error) {
      const status = errorStatus(error);
      // 404: another reconciler deleted it already. That is success.
      if (status === 404) return;
      if (status !== 403) throw error;
      // No permission to delete (B9): make it say it is a duplicate, and stop it counting as proof.
      const property = { ...(duplicate.property ?? {}), effectId, turnaroundKey, duplicateOf: survivor.id };
      await jira.markCommentDuplicate(duplicate.target, duplicate.id, duplicateCommentBody(), property);
      propertyCache.set(duplicate.id, property);
    }
  }

  /**
   * Reconciles a `written` effect (design 5.2.4): removes duplicates, moves
   * `ref` to the survivor, and settles it once the window has passed.
   */
  async function settle(entry, knownProofs = null) {
    const { effectId } = entry;
    const proofs = knownProofs ?? (await proofsFor(effectId));
    if (proofs === null) return { status: entry.status, ref: entry.ref ?? null, entry };
    const windowPassed = clock() >= Date.parse(entry.writtenAt) + SETTLE_AFTER_MS;

    if (proofs.length === 0) {
      // Written, but gone. Before the window this may be a short read lag;
      // after it, a person deleted it: respect that and never post it again.
      if (!windowPassed) return { status: LEDGER_STATUS.written, ref: entry.ref ?? null, entry };
      const settled = await ledger.put({ ...entry, status: LEDGER_STATUS.settled, settledAt: nowIso(), removedByPerson: true });
      return { status: LEDGER_STATUS.settled, ref: null, removedByPerson: true, entry: settled };
    }

    const [survivor, ...duplicates] = proofs;
    let allRemoved = true;
    for (const duplicate of duplicates) {
      try {
        await removeDuplicate(effectId, duplicate, survivor);
        report.writes += 1;
      } catch (error) {
        allRemoved = false;
        problem(effectId, error, { step: 'removeDuplicate', duplicate: duplicate.ref });
      }
    }
    if (windowPassed && allRemoved) {
      const settled = await ledger.put({ ...entry, status: LEDGER_STATUS.settled, settledAt: nowIso(), ref: survivor.ref, removedByPerson: false });
      return { status: LEDGER_STATUS.settled, ref: survivor.ref, entry: settled };
    }
    const updated = entry.ref === survivor.ref ? entry : await ledger.put({ ...entry, ref: survivor.ref });
    return { status: LEDGER_STATUS.written, ref: survivor.ref, entry: updated };
  }

  /**
   * Records proof found in Jira as `written` (with the earliest copy's time,
   * which bounds every racing writer), then reconciles.
   */
  async function recordFound(entry, proofs) {
    const writtenAtMs = earliestCreated(proofs, clock());
    const written = await ledger.put({
      ...entry,
      status: LEDGER_STATUS.written,
      writtenAt: new Date(writtenAtMs).toISOString(),
      ref: proofs[0].ref,
      lastError: null,
    });
    return settle(written, proofs);
  }

  /**
   * The sequence for one effect (design 5.2.2).
   *
   * @param {object} effect `{ effectId, ... }` from the rules.
   * @param {() => Promise<{ ref: string }>} write Makes the Jira write, with the proof inside it.
   * @param {object} [intentExtra] Saved with the intent (for example the latched episode).
   */
  async function reconcile(effect, write, intentExtra = {}) {
    const { effectId } = effect;
    let entry = await ledger.get(effectId);
    let outcome;
    if (entry?.status === LEDGER_STATUS.settled) {
      outcome = { status: LEDGER_STATUS.settled, ref: entry.ref ?? null, removedByPerson: Boolean(entry.removedByPerson), entry };
    } else if (entry?.status === LEDGER_STATUS.written) {
      // No new write, but duplicates are still reconciled until settled (I6).
      outcome = await settle(entry);
    } else {
      // Step 2: write-ahead intent. Never blocks anything.
      entry = await ledger.intend(effectId, entry, nowIso(), intentExtra);
      // Step 3: proof search, by key.
      const proofs = await proofsFor(effectId);
      if (proofs === null) {
        entry = await ledger.put({ ...entry, lastError: { message: 'Waiting for the Delay Escalation to exist.', status: null, transient: true, at: nowIso() } });
        outcome = { status: LEDGER_STATUS.intended, blocked: true, entry };
      } else if (proofs.length > 0) {
        outcome = await recordFound(entry, proofs);
      } else {
        // Step 4: one request, the proof inside it.
        let result = null;
        try {
          result = await write();
          report.writes += 1;
        } catch (error) {
          const { status, transient } = problem(effectId, error, { step: 'write' });
          entry = await ledger.put({ ...entry, lastError: { message: describe(error), status, transient, at: nowIso() } });
          outcome = { status: LEDGER_STATUS.intended, error: describe(error), transient, entry };
        }
        if (result) {
          const written = await ledger.put({ ...entry, status: LEDGER_STATUS.written, writtenAt: nowIso(), ref: result.ref, lastError: null });
          // Step 5: dedupe now; it settles on a later run once the window has passed.
          outcome = await settle(written);
        }
      }
    }
    report.outcomes.set(effectId, outcome);
    return outcome;
  }

  /**
   * An intent the rules no longer ask for (design 5.2.1 #6). If it was
   * written after all (a crash after the write), it is recorded and
   * reconciled; if not, it is marked superseded. An escalation (`open`) is
   * never superseded: it is latched and always written.
   */
  async function resolveDropped(effectId) {
    const entry = await ledger.get(effectId);
    if (!entry || entry.status === LEDGER_STATUS.superseded || entry.status === LEDGER_STATUS.settled) return entry ? { status: entry.status, entry } : null;
    if (entry.status === LEDGER_STATUS.written) {
      const outcome = await settle(entry);
      report.outcomes.set(effectId, outcome);
      return outcome;
    }
    const proofs = await proofsFor(effectId);
    let outcome;
    if (proofs === null) outcome = { status: entry.status, blocked: true, entry };
    else if (proofs.length > 0) outcome = await recordFound(entry, proofs);
    else if (parseEffectId(effectId)?.kind === 'open') {
      // Latched: never superseded. It stays intended and is written when the rules ask again.
      outcome = { status: entry.status, entry };
    } else {
      const superseded = await ledger.put({ ...entry, status: LEDGER_STATUS.superseded, supersededAt: nowIso() });
      outcome = { status: LEDGER_STATUS.superseded, entry: superseded };
    }
    report.outcomes.set(effectId, outcome);
    return outcome;
  }

  /**
   * Settles an effect found in Jira while rebuilding the state (design 5.2.6),
   * whether or not the ledger still knows it.
   */
  async function settleFound(effectId, writtenAtHint) {
    let entry = await ledger.get(effectId);
    if (entry?.status === LEDGER_STATUS.settled) return { status: LEDGER_STATUS.settled, ref: entry.ref, entry };
    if (!entry || entry.status !== LEDGER_STATUS.written) {
      const proofs = await proofsFor(effectId);
      if (!proofs || proofs.length === 0) return null;
      entry = entry ?? { effectId, attempts: 0, firstAt: writtenAtHint };
      const outcome = await recordFound(entry, proofs);
      report.outcomes.set(effectId, outcome);
      return outcome;
    }
    const outcome = await settle(entry);
    report.outcomes.set(effectId, outcome);
    return outcome;
  }

  /**
   * Closes duplicate escalations of every episode, from the escalations
   * already read (no extra reads). Cheap, so it runs on every evaluation.
   */
  async function dedupeEscalations() {
    const byEffect = new Map();
    for (const issue of liveEscalations(escalationsNow, turnaroundKey)) {
      if (parseEffectId(issue.property.effectId)?.kind !== 'open') continue;
      if (!byEffect.has(issue.property.effectId)) byEffect.set(issue.property.effectId, []);
      byEffect.get(issue.property.effectId).push(issue);
    }
    for (const [effectId, issues] of byEffect) {
      if (issues.length < 2) continue;
      const [survivor, ...duplicates] = [...issues].sort(byNumericId);
      for (const duplicate of duplicates) {
        try {
          await jira.markEscalationDuplicate(duplicate, survivor.key, duplicateEscalationComment(survivor.key));
          report.writes += 1;
        } catch (error) {
          problem(effectId, error, { step: 'removeDuplicate', duplicate: duplicate.key });
        }
      }
    }
  }

  /**
   * Makes each flag match the rules (design 5.2.5). Reads the field and the
   * marker again, by key, before any write.
   *
   * @param {object} params
   * @param {Array<{ issueKey: string, wanted: boolean, cycle: string|null, target: string, reason: string|null }>} params.flags
   * @param {Map<string, { flagged: boolean, marker: object|null }>} params.snapshots What the evaluation's read showed.
   * @param {'atomic'|'stepwise'} params.mode Atomic: field and marker in one edit. Stepwise: the B8 fallback.
   */
  async function reconcileFlags({ flags, snapshots, mode }) {
    const owned = [];
    const humanFlags = [];
    for (const desired of flags) {
      const { issueKey } = desired;
      try {
        let decision = decideFlag({ desired, current: snapshots.get(issueKey) ?? { flagged: false, marker: null } });
        if (decision.action !== 'none') {
          // Decide again from a fresh read by key: never act on a stale view.
          decision = decideFlag({ desired, current: await jira.readFlag(issueKey) });
        }
        if (decision.action !== 'none') {
          const at = nowIso();
          const marker = flagMarker({ ...decision.marker, at });
          if (decision.action === 'marker') {
            await jira.writeFlagMarker(issueKey, marker);
          } else if (mode === 'atomic') {
            await jira.writeFlag(issueKey, { flagged: decision.action === 'flag', marker });
          } else {
            // B8 fallback: marker (half-done state) → field → final marker.
            await jira.writeFlagMarker(issueKey, flagMarker({ ...decision.marker, at, state: decision.action === 'flag' ? 'setting' : 'clearing' }));
            await jira.writeFlagField(issueKey, decision.action === 'flag');
            await jira.writeFlagMarker(issueKey, marker);
          }
          report.writes += 1;
        }
        if (decision.owned) owned.push({ key: issueKey, target: desired.target, reason: desired.reason, cycle: desired.cycle });
        if (decision.humanFlag) humanFlags.push(issueKey);
      } catch (error) {
        problem(issueKey, error, { step: 'flag' });
      }
    }
    return { owned, humanFlags };
  }

  return {
    reconcile,
    resolveDropped,
    settleFound,
    dedupeEscalations,
    reconcileFlags,
    proofsFor,
    targetOf,
    escalationOf: (episode) => escalationOfEpisode(escalationsNow, turnaroundKey, episode),
    get escalations() {
      return escalationsNow;
    },
    report,
  };
}
