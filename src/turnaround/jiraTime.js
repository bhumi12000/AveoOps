/**
 * Reading Jira's date-time strings. Pure module, unit tested through model.js.
 */

/**
 * Parses a Jira date-time such as "2026-12-11T10:41:23.456+0530".
 *
 * Jira writes the UTC offset without a colon (+0530), and in the time zone of
 * the person (or app) making the request, so the same moment can come back as
 * "+0530" for one user and "-0500" for another. JavaScript's Date.parse only
 * promises to understand "+05:30", so the colon is added first. The result is
 * an absolute moment, so the time zone no longer matters afterwards.
 *
 * @param {unknown} value
 * @returns {number|null} Milliseconds since the epoch, or null if missing or invalid.
 */
export function parseJiraDateTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const normalised = value.trim().replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(normalised);
  return Number.isNaN(ms) ? null : ms;
}
