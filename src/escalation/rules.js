/**
 * Phase 3 escalation rules (design: docs/PHASE3_ARCHITECTURE.md, section 5.1).
 *
 * Given a turnaround view (the same one the page shows), what AveoOps already
 * did for it (read back from Jira by the effects layer), and the time, this
 * module decides what *should* happen next:
 *   - escalation events to make exist in Jira (open an escalation, comments);
 *   - for every task and the turnaround, whether a flag is wanted now, and in
 *     which flagging cycle.
 *
 * It decides only. It makes no calls and keeps no state, so the same inputs
 * always give the same answer, whichever run asks. Writing the results to
 * Jira exactly once is the effects layer's job (M2).
 *
 * Approved decisions used here:
 *   D1  escalate at a predicted delay of 5 min or more; comment again at
 *       every further 5 min (10, 15, 20…).
 *   D2  one escalation per episode; recovery is a comment, the escalation
 *       stays open; a new escalation only after a person closed the last one.
 *   D4  flag the turnaround while escalated (and over the threshold); flag a
 *       task not started 5 min after its planned start.
 *
 * Pure module: explicit .js imports, no Forge imports.
 */
import { effectIds, flagCycleIds, parseEffectId } from './ids.js';

/** D1: predicted off-block this many minutes late (or more) opens an escalation. */
export const ESCALATION_THRESHOLD_MIN = 5;
/** D1: a further comment each time the delay reaches the next multiple of this. */
export const ESCALATION_STEP_MIN = 5;
/** D4: a task not started this long after its planned start is flagged. */
export const LATE_START_FLAG_MIN = 5;
/**
 * At most one "delay growing" comment per this many minutes (approved
 * 2026-12-11, option C). The interval runs from the last time AveoOps told
 * people the size of the delay in the episode: the escalation's creation, a
 * "delay growing" comment or an "over the threshold again" comment, using the
 * time each was WRITTEN (from Jira or the ledger), so evaluations that write
 * nothing, retries and duplicate deliveries never move it.
 */
export const GROWTH_COMMENT_INTERVAL_MIN = 15;

const MINUTE_MS = 60 * 1000;

/** The notification level for a delay: the multiple of the step at or below it (12 → 10). */
export const levelFor = (delayMin) => Math.floor(delayMin / ESCALATION_STEP_MIN) * ESCALATION_STEP_MIN;

/**
 * Rebuilds the escalation history of one turnaround from the effects already
 * known to exist (section 5.2.6: Jira is the source of truth; this is only a
 * way of reading it).
 *
 * @param {string} turnaroundKey
 * @param {object} history
 * @param {Array<{ effectId: string, level?: number, latched?: boolean, at?: string|null, pending?: boolean }>} history.known
 *   Effects found in Jira (or recorded as written), plus a latched intent to
 *   open an episode (`latched: true`, not yet proven in Jira). `at` is when
 *   the effect was written (or, for an unproven intent, first intended).
 *   `pending: true` marks a "delay growing" comment intended but not yet
 *   proven: it does not count as said, but it holds the comment interval and
 *   is completed rather than replaced (see GROWTH_COMMENT_INTERVAL_MIN).
 *   Order and duplicates do not matter. Ids for other turnarounds are ignored.
 * @param {number[]} [history.closedEpisodes] Episodes whose escalation a person closed.
 * @returns {Map<number, { episode: number, openLevel: number, openLatchedOnly: boolean, closed: boolean,
 *   crossings: number, withinCount: number, crossingLevels: Map<number, number>, worseLevels: Map<number, number>,
 *   hasTurnaroundComment: boolean, lastNoticeAtMs: number|null,
 *   pendingWorse: null | { effectId: string, crossing: number, level: number, atMs: number|null } }>}
 */
export function deriveEpisodes(turnaroundKey, { known = [], closedEpisodes = [] } = {}) {
  const episodes = new Map();
  const episodeFor = (episode) => {
    if (!episodes.has(episode)) {
      episodes.set(episode, {
        episode,
        openLevel: null,
        openLatchedOnly: true,
        closed: closedEpisodes.includes(episode),
        crossings: 1,
        withinCount: 0,
        crossingLevels: new Map(),
        worseLevels: new Map(),
        hasTurnaroundComment: false,
        hasOpen: false,
        lastNoticeAtMs: null,
        pendingWorse: null,
      });
    }
    return episodes.get(episode);
  };

  for (const entry of known) {
    const parsed = parseEffectId(entry?.effectId);
    if (!parsed || parsed.turnaroundKey !== turnaroundKey) continue;
    const record = episodeFor(parsed.episode);
    const level = Number.isFinite(entry.level) ? entry.level : null;
    const atMs = Date.parse(entry.at ?? '');
    // The creation, "delay growing" and "over again" are the notices that start
    // the growth-comment interval (pending intents are handled separately).
    const notice = () => {
      if (Number.isFinite(atMs) && !entry.pending) record.lastNoticeAtMs = Math.max(record.lastNoticeAtMs ?? atMs, atMs);
    };
    if (entry.pending) {
      if (parsed.kind === 'worse') {
        const earlier = record.pendingWorse;
        // Several unproven intents (should not happen): keep the lowest level, deterministically.
        if (!earlier || parsed.level < earlier.level) {
          record.pendingWorse = { effectId: entry.effectId, crossing: parsed.crossing, level: parsed.level, atMs: Number.isFinite(atMs) ? atMs : null };
        }
      }
      continue;
    }
    switch (parsed.kind) {
      case 'open':
        record.hasOpen = true;
        notice();
        if (level !== null) record.openLevel = level;
        // Proven in Jira wins over a latched (not yet written) intent.
        if (!entry.latched) record.openLatchedOnly = false;
        break;
      case 'turnaroundComment':
        record.hasTurnaroundComment = true;
        break;
      case 'within':
        record.withinCount = Math.max(record.withinCount, parsed.n);
        break;
      case 'crossedAgain':
        notice();
        record.crossings = Math.max(record.crossings, parsed.crossing);
        if (level !== null) record.crossingLevels.set(parsed.crossing, level);
        break;
      case 'worse': {
        notice();
        const previous = record.worseLevels.get(parsed.crossing) ?? 0;
        record.worseLevels.set(parsed.crossing, Math.max(previous, parsed.level));
        break;
      }
      default:
        break;
    }
  }
  // Only episodes that were opened (proven or latched) count; stray comment
  // ids without their escalation are ignored rather than guessed at.
  for (const [episode, record] of episodes) {
    if (!record.hasOpen) episodes.delete(episode);
    else if (record.openLevel === null) record.openLevel = ESCALATION_THRESHOLD_MIN;
  }
  return episodes;
}

/** The level already announced in the episode's current crossing. */
function notifiedLevel(record) {
  const crossing = record.crossings;
  const base = crossing === 1 ? record.openLevel : record.crossingLevels.get(crossing) ?? ESCALATION_THRESHOLD_MIN;
  return Math.max(base, record.worseLevels.get(crossing) ?? 0);
}

/** True when the episode is over the threshold: more crossings than recoveries. */
const isOver = (record) => record.withinCount < record.crossings;

/**
 * Which waiting period a task is in, for its flag cycle id: the time Jira
 * last moved it (into To Do, for a waiting task), or 'initial'.
 */
export function waitingSince(row) {
  const ms = Date.parse(row?.statusChangedAt ?? '');
  return Number.isFinite(ms) ? String(ms) : 'initial';
}

/**
 * The cause to name in an escalation: walking the critical path from its
 * start, the first unfinished task with an active delay report, or running
 * longer than planned, or not started on time. Earlier tasks push later ones,
 * so the first one found is the root.
 *
 * @param {object} view The turnaround view.
 * @returns {null | { taskKey: string, code: string, name: string,
 *   kind: 'delayReported'|'overrunning'|'lateStart', delay?: object, plannedStart?: string }}
 */
export function escalationCause(view) {
  const rowsByCode = new Map((view?.tasks ?? []).map((row) => [row.code, row]));
  for (const code of view?.forecast?.criticalPath ?? []) {
    const row = rowsByCode.get(code);
    if (!row || row.state === 'done') continue;
    const base = { taskKey: row.key, code: row.code, name: row.name };
    if (row.activeDelay) return { ...base, kind: 'delayReported', delay: row.activeDelay };
    if (row.flags?.includes('overrunning')) return { ...base, kind: 'overrunning' };
    if (row.flags?.includes('lateStart')) return { ...base, kind: 'lateStart', plannedStart: row.plannedStart };
  }
  return null;
}

/**
 * Decides what should happen for one turnaround now.
 *
 * @param {object} params
 * @param {object} params.view The turnaround view (live, never a what-if).
 * @param {{ known?: Array<object>, closedEpisodes?: number[] }} [params.history] See deriveEpisodes.
 * @param {number} params.now Server time (ms).
 * @returns {{
 *   skipped: null | 'simulation' | 'noForecast',
 *   latch: null | { effectId: string, episode: number, level: number, delayMin: number },
 *   effects: Array<{ effectId: string, kind: string, episode: number, crossing?: number, level?: number,
 *     n?: number, on: 'escalation'|'turnaround', delayMin: number }>,
 *   flags: Array<{ issueKey: string, target: 'turnaround'|'task', wanted: boolean, cycle: string|null, reason: string|null }>,
 *   state: { episode: number|null, status: 'none'|'over'|'within'|'closed', crossing: number|null, notifiedLevel: number|null,
 *     delayMin: number|null, growthCommentHeldUntil: string|null },
 *   cause: object|null,
 * }}
 */
export function evaluateEscalation({ view, history = {}, now }) {
  const empty = (skipped) => ({
    skipped,
    latch: null,
    effects: [],
    flags: [],
    state: { episode: null, status: 'none', crossing: null, notifiedLevel: null, delayMin: null, growthCommentHeldUntil: null },
    cause: null,
  });
  // A what-if is never evaluated: it stays read-only (design 5.1).
  if (view?.simulation) return empty('simulation');
  const delayMin = view?.forecast?.delayMin;
  // Without a forecast nothing can be judged; change nothing (fail closed).
  if (!view?.forecast || !Number.isFinite(delayMin)) return empty('noForecast');

  const t = view.key;
  const completed = view.state === 'completed';
  const over = delayMin >= ESCALATION_THRESHOLD_MIN;
  const cause = escalationCause(view);
  const episodes = deriveEpisodes(t, history);
  const latest = [...episodes.values()].sort((a, b) => b.episode - a.episode)[0] ?? null;

  const effects = [];
  const add = (kind, record, extra) => {
    const on = kind === 'turnaroundComment' ? 'turnaround' : 'escalation';
    effects.push({ kind, episode: record.episode, on, delayMin, ...extra });
  };
  let latch = null;
  let current = latest;
  /** When a held "delay growing" comment may be posted (null: none held). */
  let growthCommentHeldUntil = null;

  if (!current || current.closed) {
    // No open episode. A new one starts when the delay crosses the threshold,
    // but not once the turnaround is over (nothing left to act on).
    if (over && !completed) {
      const episode = (current?.episode ?? 0) + 1;
      const level = levelFor(delayMin);
      // Latched before any write: from now on this escalation must exist,
      // even if the delay recovers before Jira accepts the write (5.2.1 #6).
      latch = { effectId: effectIds.open(t, episode), episode, level, delayMin };
      current = {
        episode,
        openLevel: level,
        openLatchedOnly: true,
        closed: false,
        crossings: 1,
        withinCount: 0,
        crossingLevels: new Map(),
        worseLevels: new Map(),
        hasTurnaroundComment: false,
      };
      add('open', current, { effectId: effectIds.open(t, episode), level });
      add('turnaroundComment', current, { effectId: effectIds.turnaroundComment(t, episode) });
    }
  } else {
    // An open episode. Make sure its escalation and turnaround comment exist:
    // a latched intent not yet written to Jira is written now (late, never lost).
    if (current.openLatchedOnly) add('open', current, { effectId: effectIds.open(t, current.episode), level: current.openLevel });
    if (!current.hasTurnaroundComment) add('turnaroundComment', current, { effectId: effectIds.turnaroundComment(t, current.episode) });

    if (isOver(current)) {
      if (!over) {
        // Recovered: say so once; the escalation stays open for the manager (D2).
        const n = current.withinCount + 1;
        add('within', current, { effectId: effectIds.within(t, current.episode, n), n });
        current = { ...current, withinCount: n };
      } else if (!completed) {
        // Worse: one comment for the highest new level reached (12 → 10; 22 after 10 → 20),
        // at most one per GROWTH_COMMENT_INTERVAL_MIN.
        const level = levelFor(delayMin);
        const previousLevel = notifiedLevel(current);
        const pending = current.pendingWorse?.crossing === current.crossings ? current.pendingWorse : null;
        const heldUntil =
          current.lastNoticeAtMs === null ? null : current.lastNoticeAtMs + GROWTH_COMMENT_INTERVAL_MIN * MINUTE_MS;
        if (pending && pending.level > previousLevel) {
          // A comment of this interval was already intended (its write failed,
          // or its outcome is unknown): complete THAT one, never a second one.
          add('worse', current, { effectId: pending.effectId, crossing: pending.crossing, level: pending.level, previousLevel });
          const worseLevels = new Map(current.worseLevels).set(current.crossings, pending.level);
          current = { ...current, worseLevels };
        } else if (level > previousLevel && heldUntil !== null && now < heldUntil) {
          // Too soon after the last notice: say nothing now, however big the
          // jump. The first evaluation after the interval announces the level
          // reached by then (the sweep evaluates active turnarounds every 5 min).
          growthCommentHeldUntil = new Date(heldUntil).toISOString();
        } else if (level > previousLevel) {
          add('worse', current, {
            effectId: effectIds.worse(t, current.episode, current.crossings, level),
            crossing: current.crossings,
            level,
            previousLevel,
          });
          const worseLevels = new Map(current.worseLevels).set(current.crossings, level);
          current = { ...current, worseLevels };
        }
      }
    } else if (over && !completed) {
      // Back over the threshold while the escalation is still open (D2).
      const crossing = current.crossings + 1;
      const level = levelFor(delayMin);
      add('crossedAgain', current, { effectId: effectIds.crossedAgain(t, current.episode, crossing), crossing, level });
      const crossingLevels = new Map(current.crossingLevels).set(crossing, level);
      current = { ...current, crossings: crossing, crossingLevels };
    }
  }

  // --- Flags (state: wanted or not, now) ---------------------------------------------
  const flags = [];
  const turnaroundFlagged = Boolean(current && !current.closed && isOver(current) && !completed);
  flags.push({
    issueKey: t,
    target: 'turnaround',
    wanted: turnaroundFlagged,
    cycle: current && !current.closed ? flagCycleIds.turnaround(t, current.episode, current.crossings) : null,
    reason: turnaroundFlagged ? 'escalated' : null,
  });
  for (const row of view.tasks ?? []) {
    const plannedStartMs = Date.parse(row.plannedStart ?? '');
    const late =
      !completed && row.state === 'notStarted' && Number.isFinite(plannedStartMs) && now >= plannedStartMs + LATE_START_FLAG_MIN * MINUTE_MS;
    flags.push({
      issueKey: row.key,
      target: 'task',
      wanted: late,
      // The cycle of the task's current waiting period. Kept even when the
      // flag is not wanted, so the effects layer can tell periods apart.
      cycle: row.state === 'notStarted' ? flagCycleIds.taskLate(t, row.key, waitingSince(row)) : null,
      reason: late ? 'notStartedOnTime' : null,
    });
  }

  let status = 'none';
  if (current) status = current.closed ? 'closed' : isOver(current) ? 'over' : 'within';
  return {
    skipped: null,
    latch,
    effects,
    flags,
    state: {
      episode: current?.episode ?? null,
      status,
      crossing: current ? current.crossings : null,
      notifiedLevel: current && !current.closed ? notifiedLevel(current) : null,
      delayMin,
      growthCommentHeldUntil,
    },
    cause,
  };
}
