/**
 * Phase 4: finds which turnaround a Rovo user meant, from a short, free-text
 * query ("TURN-28", "AI505", "VT-ABC", or a looser fragment of either).
 *
 * Pure module: explicit `.js` imports, no Forge imports (AGENTS.md). Every
 * Rovo action handler calls `listTurnarounds()` once (a Forge read, as the
 * signed-in user) and hands the result here before doing anything else.
 */

/** A Jira work item key, loosely: letters, then a dash, then digits. The
 * user may type "turn28" or "turn-28" or "TURN-28"; all three should match. */
const KEY_PATTERN = /^([a-z]+)-?(\d+)$/i;

/** Lower-cased, trimmed; collapses the optional dash in a key-shaped query. */
function normalise(text) {
  return String(text ?? '').trim().toLowerCase();
}

/**
 * @param {Array<{ key: string, flightNumber?: string|null, registration?: string|null }>} items
 *   What `listTurnarounds()` returns (only `key`, `flightNumber` and
 *   `registration` are read here).
 * @param {string} query
 * @returns {{ outcome: 'found', item: object }
 *   | { outcome: 'ambiguous', candidates: object[] }
 *   | { outcome: 'notFound' }
 *   | { outcome: 'empty' }}
 */
export function matchTurnaround(items, query) {
  if (!Array.isArray(items) || items.length === 0) return { outcome: 'empty' };
  const q = normalise(query);
  if (q === '') return { outcome: 'notFound' };

  // An exact key match (any case, with or without the dash) always wins
  // outright: a key is unambiguous by definition, even if it happens to
  // also look like a substring of some flight number.
  const keyMatch = KEY_PATTERN.exec(q);
  if (keyMatch) {
    const [, project, number] = keyMatch;
    const normalisedKey = `${project}-${number}`.toLowerCase();
    const exact = items.find((item) => normalise(item.key) === normalisedKey);
    if (exact) return { outcome: 'found', item: exact };
  }

  // An exact, case-insensitive match on flight number or registration also
  // wins outright: "AI505" should never be left ambiguous by "AI5050".
  const exactField = items.find(
    (item) => normalise(item.flightNumber) === q || normalise(item.registration) === q,
  );
  if (exactField) return { outcome: 'found', item: exactField };

  // Otherwise, substring matches on either field are candidates.
  const candidates = items.filter(
    (item) => (item.flightNumber && normalise(item.flightNumber).includes(q)) || (item.registration && normalise(item.registration).includes(q)),
  );
  if (candidates.length === 1) return { outcome: 'found', item: candidates[0] };
  if (candidates.length > 1) return { outcome: 'ambiguous', candidates };
  return { outcome: 'notFound' };
}

/** A one-line description of a turnaround, for an ambiguous-match list or a header. */
export function describeTurnaround(item) {
  const parts = [item.key];
  if (item.flightNumber) parts.push(item.flightNumber);
  if (item.registration) parts.push(item.registration);
  if (item.stand) parts.push(`stand ${item.stand}`);
  return parts.join(' · ');
}
