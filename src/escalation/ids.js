/**
 * Deterministic ids for everything Phase 3 writes to Jira (design:
 * docs/PHASE3_ARCHITECTURE.md, section 5.2.1).
 *
 * Why ids matter: background work can crash, be retried or run twice at once.
 * Every write therefore carries an id that is the same in every run for the
 * same situation. The id is stored inside Jira with the write (a property on
 * the escalation or comment), so a later run can always find out whether the
 * write already happened, instead of trusting a note in storage.
 *
 * Two kinds of id:
 *   - effect ids, for one-off events (an escalation, a comment). Each exists
 *     at most once in Jira.
 *       TURN-15/e1/open                  escalation of episode 1
 *       TURN-15/e1/turnaroundComment     "escalation opened" on the turnaround
 *       TURN-15/e1/worse/1/10            delay reached +10 in crossing 1
 *       TURN-15/e1/within/1              first "back within threshold"
 *       TURN-15/e1/crossedAgain/2        delay crossed the threshold a 2nd time
 *   - flag cycle ids, for flags. A flag is state, not an event: a new period
 *     in which the flag is wanted gets a new cycle id, so it can be flagged
 *     again later (section 5.2.5).
 *       TURN-15/flag/TURN-21/late/<waitingSince>
 *       TURN-15/flag/TURN-15/e1/x2
 *
 * Pure module: no Forge imports.
 */

/** Builders for effect ids. `t` is the turnaround key, `e` the episode number. */
export const effectIds = Object.freeze({
  open: (t, e) => `${t}/e${e}/open`,
  turnaroundComment: (t, e) => `${t}/e${e}/turnaroundComment`,
  worse: (t, e, crossing, level) => `${t}/e${e}/worse/${crossing}/${level}`,
  within: (t, e, n) => `${t}/e${e}/within/${n}`,
  crossedAgain: (t, e, crossing) => `${t}/e${e}/crossedAgain/${crossing}`,
});

/** Builders for flag cycle ids. */
export const flagCycleIds = Object.freeze({
  /**
   * A task waiting to start too long. `waitingSince` identifies the waiting
   * period: the time Jira last moved the task into To Do, or 'initial'.
   */
  taskLate: (t, taskKey, waitingSince) => `${t}/flag/${taskKey}/late/${waitingSince}`,
  /** The turnaround while escalated: episode `e`, threshold crossing `x`. */
  turnaround: (t, e, crossing) => `${t}/flag/${t}/e${e}/x${crossing}`,
});

const ISSUE_KEY = '[A-Z][A-Z0-9_]*-\\d+';
const EFFECT_PATTERN = new RegExp(
  `^(${ISSUE_KEY})/e([1-9]\\d*)/(open|turnaroundComment|worse/([1-9]\\d*)/(\\d+)|within/([1-9]\\d*)|crossedAgain/([1-9]\\d*))$`,
);

/**
 * Reads an effect id back into its parts, or returns null for anything that
 * is not a well-formed AveoOps effect id (ids read from Jira are data, not
 * trusted input).
 *
 * @param {unknown} effectId
 * @returns {{ turnaroundKey: string, episode: number,
 *   kind: 'open'|'turnaroundComment'|'worse'|'within'|'crossedAgain',
 *   crossing?: number, level?: number, n?: number } | null}
 */
export function parseEffectId(effectId) {
  if (typeof effectId !== 'string') return null;
  const match = EFFECT_PATTERN.exec(effectId);
  if (!match) return null;
  const [, turnaroundKey, episode, rest, worseCrossing, worseLevel, withinN, againCrossing] = match;
  const base = { turnaroundKey, episode: Number(episode) };
  if (rest === 'open' || rest === 'turnaroundComment') return { ...base, kind: rest };
  if (worseCrossing) return { ...base, kind: 'worse', crossing: Number(worseCrossing), level: Number(worseLevel) };
  if (withinN) return { ...base, kind: 'within', n: Number(withinN) };
  return { ...base, kind: 'crossedAgain', crossing: Number(againCrossing) };
}
