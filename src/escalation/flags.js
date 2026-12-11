/**
 * Flags: what to do with Jira's Flagged field on one work item (design:
 * docs/PHASE3_ARCHITECTURE.md, section 5.2.5).
 *
 * A flag is *state*, not an event: every evaluation compares the flag it
 * wants now with what Jira shows now, and acts on the difference. There is no
 * "done" record that could stop a later flag or unflag.
 *
 * What Jira shows is two things, always read together:
 *   - the Flagged field (set or empty);
 *   - AveoOps's marker, the issue property `aveoops-flag`:
 *       { owner: 'aveoops', flagged, cycle, at, removedByPerson?, state? }
 *     It says whether the flag in the field is AveoOps's, and in which
 *     flagging cycle it was set. A field set with no marker (or a marker
 *     saying `flagged: false`) is a person's flag, which AveoOps never touches.
 *
 * A *cycle* is one period in which the flag is wanted, with a deterministic id
 * (src/escalation/ids.js). A person who removes AveoOps's flag is respected
 * for the rest of that cycle only; a new cycle may flag again (I7).
 *
 * `state: 'setting' | 'clearing'` appears only in the fallback write mode
 * (B8: Jira does not apply the field and the property in one edit). The
 * marker is written first with that state, then the field, then the final
 * marker. A run that finds a half-done change completes or reverts it from
 * the field's real value.
 *
 * Pure module: no Forge imports.
 */

/** The owner value in every AveoOps marker. */
export const FLAG_OWNER = 'aveoops';

/**
 * Builds the marker to store.
 *
 * @param {{ flagged: boolean, cycle: string|null, at: string, removedByPerson?: boolean, state?: 'setting'|'clearing' }} params
 */
export function flagMarker({ flagged, cycle, at, removedByPerson = false, state = null }) {
  return {
    owner: FLAG_OWNER,
    flagged,
    cycle: cycle ?? null,
    at,
    ...(removedByPerson ? { removedByPerson: true } : {}),
    ...(state ? { state } : {}),
  };
}

/** Only a well-formed AveoOps marker counts; anything else is treated as no marker. */
export function readMarker(value) {
  if (!value || typeof value !== 'object' || value.owner !== FLAG_OWNER || typeof value.flagged !== 'boolean') return null;
  return value;
}

/**
 * Resolves a half-done fallback write (state 'setting' or 'clearing') into the
 * marker it should be, judged by the field's real value. Everything else is
 * returned unchanged.
 *
 * - setting + field set     → the flag was set: ours, flagged.
 * - setting + field empty   → the field write never happened: as if not flagged.
 * - clearing + field empty  → the flag was cleared: ours, not flagged.
 * - clearing + field set    → the field still holds OUR flag: ours, flagged.
 *
 * @param {{ flagged: boolean, marker: object|null }} current
 */
export function settleHalfDone({ flagged, marker }) {
  if (!marker?.state) return marker;
  // In both cases the field tells the truth: the marker was written first
  // (by AveoOps, for AveoOps's own flag), so whatever the field holds now is ours.
  const { state, ...rest } = marker;
  return { ...rest, flagged: Boolean(flagged) };
}

/**
 * Decides the action for one work item.
 *
 * @param {object} params
 * @param {{ wanted: boolean, cycle: string|null }} params.desired From the rules.
 * @param {{ flagged: boolean, marker: object|null }} params.current Read from Jira (field + raw marker).
 * @returns {{
 *   action: 'none'|'flag'|'unflag'|'marker',
 *   marker: object|null,   // the marker to write (for 'flag', 'unflag' and 'marker'); `at` is filled in by the caller
 *   owned: boolean,        // is the flag (after the action) AveoOps's?
 *   humanFlag: boolean,    // a person's flag is present
 *   note: null|'removedByPerson'|'respectingRemoval'|'humanFlag'|'halfDone',
 * }}
 */
export function decideFlag({ desired, current }) {
  const flagged = Boolean(current?.flagged);
  const raw = readMarker(current?.marker);
  const halfDone = Boolean(raw?.state);
  const marker = settleHalfDone({ flagged, marker: raw });
  const ours = Boolean(marker?.flagged);
  const wanted = Boolean(desired?.wanted);
  const cycle = desired?.cycle ?? null;
  const result = (action, nextMarker, owned, extra = {}) => ({
    action,
    marker: nextMarker,
    owned,
    humanFlag: false,
    note: halfDone ? 'halfDone' : null,
    ...extra,
  });

  if (flagged && !ours) {
    // A person's flag (no marker, or our marker says we are not flagging).
    // Never written over, never removed (I4).
    return { action: 'none', marker: null, owned: false, humanFlag: true, note: 'humanFlag' };
  }

  if (flagged && ours) {
    if (!wanted) return result('unflag', { flagged: false, cycle: marker.cycle ?? null }, false);
    // Still wanted. Keep the field; record the current cycle if it moved on
    // (for example a turnaround flag from crossing 1 now covering crossing 2).
    if (marker.cycle !== cycle || halfDone) return result('marker', { flagged: true, cycle }, true);
    return result('none', null, true);
  }

  // The field is empty.
  if (ours) {
    // Our marker says flagged, but the field is empty: someone (a person or
    // an automation) removed AveoOps's flag. Respect it for this cycle (I4).
    const removedCycle = marker.cycle ?? null;
    if (wanted && cycle !== removedCycle) {
      // A new cycle has started since: flag again (I7).
      return result('flag', { flagged: true, cycle }, true);
    }
    return result('marker', { flagged: false, cycle: removedCycle, removedByPerson: true }, false, { note: 'removedByPerson' });
  }

  if (!wanted) {
    // Nothing to do, except finishing a half-done fallback clear.
    return halfDone ? result('marker', { flagged: false, cycle: marker?.cycle ?? null, ...(marker?.removedByPerson ? { removedByPerson: true } : {}) }, false) : result('none', null, false);
  }

  if (marker?.removedByPerson && marker.cycle === cycle) {
    // A person removed our flag earlier in this same cycle: leave it off.
    return result(halfDone ? 'marker' : 'none', halfDone ? { flagged: false, cycle, removedByPerson: true } : null, false, { note: 'respectingRemoval' });
  }
  return result('flag', { flagged: true, cycle }, true);
}
