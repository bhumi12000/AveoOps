/**
 * One escalation evaluation of one turnaround (design:
 * docs/PHASE3_ARCHITECTURE.md, section 5.5).
 *
 * Every way an evaluation starts (a crew action, a Jira edit, the 5-minute
 * sweep) ends up here, in the queue consumer. The steps:
 *
 *   1. take the per-turnaround lease; if another run holds it, leave a
 *      `dirty:` note for it and stop (the holder runs once more);
 *   2. read the turnaround as the app and build the same view the page shows;
 *   3. cache the forecast;
 *   4. rebuild what AveoOps already did from Jira (escalations by key, plus
 *      the cached state, or a full rebuild if that is missing);
 *   5. run the rules (rules.js);
 *   6. make each decision true in Jira, exactly once (effects.js);
 *   7. save the state record `esc:<key>`, bump the page's change token if
 *      anything visible changed, release the lease, and repeat if `dirty:`.
 *
 * Pure module: all Forge access is passed in as `ports`, so the tests run
 * this exact orchestration against fakes.
 *
 * @typedef {object} EvaluatePorts
 * @property {object} kv  { get, set(key, value, { ttlSeconds }?), delete, create(key, value, { ttlSeconds }?) → boolean }
 * @property {object} jira
 *   readTurnaround(key) → { view, flags: Map<issueKey, {flagged, marker}>, reporterAccountId } | null
 *   listEscalations(turnaroundKey) → [{ id, key, created, statusCategory, labels, property }]
 *   listAppComments(issueKey) → [{ id, created }]
 *   getEffectProperty(commentId) → object | null
 *   createEscalation({ turnaroundKey, summary, description, assigneeAccountId, property }) → { id, key }
 *   addComment(issueKey, body, property) → { id }
 *   deleteComment(issueKey, commentId)
 *   markCommentDuplicate(issueKey, commentId, body, property)
 *   markEscalationDuplicate(escalation, survivorKey, commentBody)
 *   readFlag(issueKey) → { flagged, marker }
 *   writeFlag(issueKey, { flagged, marker }) · writeFlagMarker(issueKey, marker) · writeFlagField(issueKey, flagged)
 * @property {() => Promise<{ flagsEnabled: boolean, flagWriteMode: 'atomic'|'stepwise', problem?: string }>} flagSupport
 * @property {(key: string, forecast: object) => Promise<boolean>} cacheForecast Resolves true if it changed.
 * @property {(key: string) => Promise<void>} bumpRevision
 * @property {(key: string, reason: string) => Promise<void>} requestEvaluation Pushes a new queue event.
 * @property {() => number} clock
 * @property {() => string} newId
 * @property {{ info: Function, warn: Function }} [log]
 */
import { ESCALATION_KEY_PREFIXES } from '../config.js';
import { createEffectRunner, escalationOfEpisode, liveEscalations } from './effects.js';
import { effectIds, parseEffectId } from './ids.js';
import { LEDGER_STATUS, SETTLE_AFTER_MS, createLedger } from './ledger.js';
import { acquireLease, releaseLease } from './lease.js';
import { evaluateEscalation } from './rules.js';
import { commentBody, commentProperty, escalationDescription, escalationProperty, escalationSummary } from './text.js';

/** Version of the `esc:` record; a different version is rebuilt from Jira. */
export const STATE_VERSION = 1;

/** A turnaround this long after its scheduled off-block gets no NEW escalation or task flag. */
export const ACTIVE_AFTER_SCHEDULED_OFF_MS = 3 * 60 * 60 * 1000;

/** Evaluations of one turnaround in one invocation while `dirty:` keeps being set. */
export const MAX_ROUNDS = 3;

/** `dirty:` and `pending:` notes expire on their own (design 5.4: stale after 30 s). */
export const NOTE_TTL_SECONDS = 30;

/** Problems kept in the state record for the page. */
const MAX_PROBLEMS = 10;

const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;

export const stateKey = (key) => `${ESCALATION_KEY_PREFIXES.state}${key}`;
export const dirtyKey = (key) => `${ESCALATION_KEY_PREFIXES.dirty}${key}`;
export const pendingKey = (key) => `${ESCALATION_KEY_PREFIXES.pending}${key}`;

/** Reads the state record, or null when it is missing, of another version or malformed (5.2.6). */
export function parseState(value, turnaroundKey) {
  if (!value || typeof value !== 'object' || value.version !== STATE_VERSION || value.turnaroundKey !== turnaroundKey) return null;
  if (!Array.isArray(value.known) || !Array.isArray(value.pending) || !Array.isArray(value.unsettled)) return null;
  return value;
}

/** True once a turnaround is long past its scheduled off-block. */
export function isStale(view, now) {
  const scheduledOffMs = Date.parse(view?.scheduledOffBlock ?? '');
  return Number.isFinite(scheduledOffMs) && now > scheduledOffMs + ACTIVE_AFTER_SCHEDULED_OFF_MS;
}

/**
 * What AveoOps already did for this turnaround, in the form the rules read
 * (rules.deriveEpisodes): escalations from Jira, comments from the state
 * record, plus a latched intent to open the next episode (from the ledger).
 */
export async function buildHistory({ turnaroundKey, escalations, state, ledger }) {
  const known = [];
  const closedEpisodes = new Set();
  const seen = new Set();

  // Escalations: always read from Jira, by key, on every run.
  const openIdsInJira = new Set();
  for (const issue of liveEscalations(escalations, turnaroundKey)) {
    const parsed = parseEffectId(issue.property.effectId);
    if (parsed?.kind !== 'open' || openIdsInJira.has(issue.property.effectId)) continue;
    openIdsInJira.add(issue.property.effectId);
    const survivor = escalationOfEpisode(escalations, turnaroundKey, parsed.episode);
    // `at`: when Jira created it, the start of the growth-comment interval.
    known.push({ effectId: issue.property.effectId, level: survivor?.property?.level, at: survivor?.created ?? null });
    seen.add(issue.property.effectId);
    if (survivor?.statusCategory === 'done') closedEpisodes.add(parsed.episode);
  }

  // Comments (and escalations that are gone) from the cached state.
  for (const entry of state?.known ?? []) {
    const parsed = parseEffectId(entry?.effectId);
    if (!parsed || parsed.turnaroundKey !== turnaroundKey || seen.has(entry.effectId)) continue;
    seen.add(entry.effectId);
    if (parsed.kind === 'open') {
      // Proven once, settled, and no longer in Jira: a person deleted the
      // escalation. Count the episode as closed so a new one can start.
      if (entry.removedByPerson || entry.status === LEDGER_STATUS.settled) closedEpisodes.add(parsed.episode);
    }
    known.push({ effectId: entry.effectId, level: entry.level, at: entry.writtenAt ?? null });
  }

  // "Delay growing" comments a previous run intended but did not record as
  // written (its write failed, or it died before recording it). Read from
  // the ledger, so a retry or a duplicate delivery sees them too: written
  // after all counts as said; still intended holds the comment interval and
  // is completed, not replaced by a second comment (rules.js).
  for (const effectId of state?.pending ?? []) {
    const parsed = parseEffectId(effectId);
    if (parsed?.kind !== 'worse' || parsed.turnaroundKey !== turnaroundKey || seen.has(effectId)) continue;
    seen.add(effectId);
    const entry = await ledger.get(effectId);
    if (entry?.status === LEDGER_STATUS.intended) known.push({ effectId, level: parsed.level, at: entry.firstAt ?? null, pending: true });
    else if (entry?.status === LEDGER_STATUS.written || entry?.status === LEDGER_STATUS.settled) {
      known.push({ effectId, level: parsed.level, at: entry.writtenAt ?? null });
    }
  }

  // A latched intent to open the next episode, not yet proven in Jira
  // (5.2.1 #6). It lives in the ledger, so it survives a lost state record.
  const episodes = known.map((entry) => parseEffectId(entry.effectId)?.episode ?? 0);
  const nextEpisode = Math.max(0, ...episodes) + 1;
  const latchedEntry = await ledger.get(effectIds.open(turnaroundKey, nextEpisode));
  if (latchedEntry?.latched && latchedEntry.status === LEDGER_STATUS.intended) {
    known.push({ effectId: latchedEntry.effectId, level: latchedEntry.level, latched: true, at: latchedEntry.firstAt ?? null });
  }

  return { known, closedEpisodes: [...closedEpisodes] };
}

/**
 * Rebuild (design 5.2.6): every AveoOps comment on the turnaround and its
 * escalations, read by key with its property. Used when the state record is
 * missing. Each one found is reconciled once (duplicates removed).
 *
 * @returns {Promise<Array<{ effectId: string, level?: number, writtenAt: string }>>}
 */
export async function scanCommentEffects({ turnaroundKey, escalations, jira }) {
  const targets = [turnaroundKey, ...liveEscalations(escalations, turnaroundKey).map((issue) => issue.key)];
  const found = new Map();
  for (const target of targets) {
    for (const comment of await jira.listAppComments(target)) {
      const property = await jira.getEffectProperty(comment.id);
      const parsed = parseEffectId(property?.effectId);
      if (!parsed || parsed.turnaroundKey !== turnaroundKey || property.duplicateOf) continue;
      const previous = found.get(property.effectId);
      const createdMs = Date.parse(comment.created ?? '') || 0;
      if (!previous || createdMs < previous.createdMs) {
        found.set(property.effectId, { effectId: property.effectId, level: property.level, createdMs, writtenAt: comment.created });
      }
    }
  }
  return [...found.values()];
}

/**
 * Drops what a stale turnaround must not start (no new episode, no task
 * flags), while an escalation already in progress carries on.
 */
export function restrictForStale(decision, turnaroundKey) {
  // Nobody is working an old turnaround, so its forecast only slides with the
  // clock: every sweep would reach a new 5-minute level. "Delay growing" and
  // "over again" comments are therefore not started either. Without this, each
  // new comment's settling time (attentionAt) made the sweep queue the
  // turnaround again, and an abandoned escalation got a comment every 5 min
  // for ever (found by tests/phase3Live.test.mjs, L9).
  const noGrowthComments = (effect) => effect.kind !== 'worse' && effect.kind !== 'crossedAgain';
  if (!decision.latch) {
    return {
      ...decision,
      effects: decision.effects.filter(noGrowthComments),
      flags: decision.flags.map((flag) => (flag.target === 'task' ? { ...flag, wanted: false } : flag)),
    };
  }
  const newEpisode = decision.latch.episode;
  return {
    ...decision,
    latch: null,
    effects: decision.effects.filter((effect) => effect.episode !== newEpisode && noGrowthComments(effect)),
    flags: decision.flags.map((flag) =>
      flag.target === 'task' || flag.issueKey === turnaroundKey ? { ...flag, wanted: false } : flag,
    ),
  };
}

/** Order in which effects are made true: the escalation first, comments after it. */
const EFFECT_ORDER = { open: 0, turnaroundComment: 1, worse: 2, within: 2, crossedAgain: 2 };

/**
 * Evaluates once (steps 2 to 7, without the lease). Exported for tests.
 *
 * @param {object} params
 * @param {string} params.turnaroundKey
 * @param {string} params.source 'action' | 'trigger' | 'sweep' | 'dirty' | …
 * @param {EvaluatePorts} params.ports
 */
export async function evaluateOnce({ turnaroundKey, source, ports }) {
  const { kv, jira, clock } = ports;
  const ledger = createLedger(kv);

  const bundle = await jira.readTurnaround(turnaroundKey);
  if (!bundle?.view) return { outcome: 'notATurnaround', writes: 0, retryable: false };
  const { view } = bundle;
  const now = clock();

  let forecastChanged = false;
  try {
    if (view.forecast) forecastChanged = await ports.cacheForecast(turnaroundKey, view.forecast);
  } catch (error) {
    ports.log?.warn?.(`Caching the forecast of ${turnaroundKey} failed`, error);
  }

  const previousState = parseState(await kv.get(stateKey(turnaroundKey)), turnaroundKey);
  const escalations = await jira.listEscalations(turnaroundKey);
  const runner = createEffectRunner({ turnaroundKey, jira, ledger, clock, escalations });

  // --- 4. History -------------------------------------------------------------------------
  let rebuilt = false;
  let state = previousState;
  if (!state) {
    // Missing or unreadable: rebuild from Jira, never trust a guess (5.2.6).
    rebuilt = true;
    const found = await scanCommentEffects({ turnaroundKey, escalations, jira });
    state = {
      known: found.map(({ effectId, level, writtenAt }) => ({ effectId, level, status: LEDGER_STATUS.written, writtenAt })),
      pending: [],
      unsettled: found.map(({ effectId, writtenAt }) => ({ effectId, writtenAt })),
    };
  }
  await runner.dedupeEscalations();
  const history = await buildHistory({ turnaroundKey, escalations: runner.escalations, state, ledger });

  // --- 5. Rules ---------------------------------------------------------------------------
  let decision = evaluateEscalation({ view, history, now });
  if (decision.skipped) return { outcome: `skipped:${decision.skipped}`, writes: 0, retryable: false };
  const stale = isStale(view, now);
  if (stale) decision = restrictForStale(decision, turnaroundKey);

  // --- 6. Effects -------------------------------------------------------------------------
  const nowIso = new Date(now).toISOString();
  const effects = [...decision.effects].sort((a, b) => EFFECT_ORDER[a.kind] - EFFECT_ORDER[b.kind]);
  const emitted = new Set(effects.map((effect) => effect.effectId));

  // Write-ahead for the index too: note every effect about to be written in
  // the state record BEFORE writing it. If this run dies after a Jira write
  // but before the state is saved, the next run still knows to look for that
  // effect (to record it, settle it, or supersede it), even if the rules no
  // longer ask for it.
  const settledIds = new Set((state.known ?? []).filter((entry) => entry.status === LEDGER_STATUS.settled).map((entry) => entry.effectId));
  const newIntents = effects.map((effect) => effect.effectId).filter((effectId) => !settledIds.has(effectId) && !(state.pending ?? []).includes(effectId));
  if (newIntents.length > 0) {
    state = { ...state, pending: [...(state.pending ?? []), ...newIntents] };
    await kv.set(stateKey(turnaroundKey), {
      ...(previousState ?? {}),
      version: STATE_VERSION,
      turnaroundKey,
      known: state.known ?? [],
      pending: state.pending,
      unsettled: state.unsettled ?? [],
    });
  }

  for (const effect of effects) {
    if (effect.kind === 'open') {
      const property = escalationProperty({
        effectId: effect.effectId,
        view,
        episode: effect.episode,
        openedAt: nowIso,
        delayMinAtOpen: effect.delayMin,
        level: effect.level,
        cause: decision.cause,
      });
      await runner.reconcile(
        effect,
        async () => {
          const created = await jira.createEscalation({
            turnaroundKey,
            summary: escalationSummary({ view, delayMin: effect.delayMin }),
            description: escalationDescription({ view, delayMin: effect.delayMin, cause: decision.cause }),
            descriptionWithoutAssignee: escalationDescription({
              view,
              delayMin: effect.delayMin,
              cause: decision.cause,
              assigneeNote: 'Unassigned: the turnaround reporter could not be assigned.',
            }),
            assigneeAccountId: bundle.reporterAccountId ?? null,
            property,
          });
          return { ref: created.key, id: created.id };
        },
        // The latch: from now on this escalation must exist (5.2.1 #6).
        { latched: true, episode: effect.episode, level: effect.level, delayMin: effect.delayMin },
      );
      continue;
    }

    const target = runner.targetOf(effect.effectId);
    const escalation = runner.escalationOf(effect.episode);
    await runner.reconcile(effect, async () => {
      const body = commentBody({
        kind: effect.kind,
        view,
        delayMin: effect.delayMin,
        cause: decision.cause,
        escalationKey: escalation?.key,
        previousLevel: effect.previousLevel,
      });
      const property = commentProperty({ effectId: effect.effectId, turnaroundKey, level: effect.kind === 'crossedAgain' ? effect.level : undefined });
      const added = await jira.addComment(target, body, property);
      return { ref: String(added.id), id: String(added.id) };
    });
  }

  // Intents the rules no longer ask for, and written effects not yet settled.
  for (const effectId of state.pending ?? []) {
    if (!emitted.has(effectId)) await runner.resolveDropped(effectId);
  }
  for (const { effectId, writtenAt } of state.unsettled ?? []) {
    if (emitted.has(effectId) || runner.report.outcomes.has(effectId)) continue;
    await runner.settleFound(effectId, writtenAt);
  }

  // Flags.
  const support = await ports.flagSupport();
  let flagResult = { owned: previousState?.flags?.owned ?? [], humanFlags: previousState?.humanFlags ?? [] };
  if (support.flagsEnabled) {
    flagResult = await runner.reconcileFlags({ flags: decision.flags, snapshots: bundle.flags ?? new Map(), mode: support.flagWriteMode });
  }

  // --- 7. State record ----------------------------------------------------------------------
  const next = await saveState({
    kv,
    turnaroundKey,
    previous: previousState,
    rebuiltState: rebuilt ? state : null,
    decision,
    runner,
    flagResult,
    support,
    stale,
    now,
  });

  const wrote = runner.report.writes > 0;
  if (forecastChanged || wrote || source === 'trigger') {
    try {
      await ports.bumpRevision(turnaroundKey);
    } catch (error) {
      ports.log?.warn?.(`Writing the change token for ${turnaroundKey} failed`, error);
    }
  }

  return {
    outcome: 'evaluated',
    writes: runner.report.writes,
    retryable: runner.report.retryable,
    problems: runner.report.problems,
    rebuilt,
    stale,
    state: next,
  };
}

/**
 * Writes `esc:<key>`. It is a cache (5.2.6), so a lost update is harmless,
 * but to make one unlikely the latest record is read again and merged just
 * before saving: ids another run added are kept unless this run resolved them.
 */
async function saveState({ kv, turnaroundKey, previous, rebuiltState, decision, runner, flagResult, support, stale, now }) {
  const nowIso = new Date(now).toISOString();
  const latest = parseState(await kv.get(stateKey(turnaroundKey)), turnaroundKey) ?? previous ?? rebuiltState;
  const base = latest ?? { known: [], pending: [], unsettled: [] };

  const known = new Map((base.known ?? []).map((entry) => [entry.effectId, entry]));
  for (const entry of rebuiltState?.known ?? []) if (!known.has(entry.effectId)) known.set(entry.effectId, entry);
  const pending = new Set(base.pending ?? []);
  const unsettled = new Map((base.unsettled ?? []).map((entry) => [entry.effectId, entry]));
  for (const entry of rebuiltState?.unsettled ?? []) if (!unsettled.has(entry.effectId)) unsettled.set(entry.effectId, entry);

  const levelOf = new Map(decision.effects.map((effect) => [effect.effectId, effect.level]));
  for (const [effectId, outcome] of runner.report.outcomes) {
    const status = outcome?.status;
    if (status === LEDGER_STATUS.intended) {
      pending.add(effectId);
      continue;
    }
    pending.delete(effectId);
    if (status === LEDGER_STATUS.superseded) {
      unsettled.delete(effectId);
      continue;
    }
    const entry = {
      effectId,
      status,
      level: levelOf.get(effectId) ?? known.get(effectId)?.level ?? outcome.entry?.level,
      ref: outcome.ref ?? null,
      // When it was written: the growth-comment interval is measured from it.
      writtenAt: outcome.entry?.writtenAt ?? known.get(effectId)?.writtenAt ?? null,
      ...(outcome.removedByPerson ? { removedByPerson: true } : {}),
    };
    known.set(effectId, entry);
    if (status === LEDGER_STATUS.written) unsettled.set(effectId, { effectId, writtenAt: outcome.entry?.writtenAt ?? nowIso });
    else unsettled.delete(effectId);
  }

  const episode = decision.state.episode;
  const escalation = episode ? runner.escalationOf(episode) : null;
  const unsettledList = [...unsettled.values()];
  // When the sweep should look at this turnaround again even without events:
  // at once for an unwritten intent, after the window for an unsettled effect.
  const attentionTimes = [
    ...(pending.size > 0 ? [now] : []),
    ...unsettledList.map((entry) => (Date.parse(entry.writtenAt) || now) + SETTLE_AFTER_MS),
  ];
  const problems = [...runner.report.problems, ...(support.flagsEnabled ? [] : [{ scope: 'flags', message: support.problem ?? 'Flags are unavailable.', at: nowIso }])];

  const record = {
    version: STATE_VERSION,
    turnaroundKey,
    episode,
    status: decision.state.status,
    escalationKey: escalation?.key ?? null,
    escalationOpenedAt: escalation?.property?.openedAt ?? null,
    crossing: decision.state.crossing,
    notifiedLevel: decision.state.notifiedLevel,
    delayMin: decision.state.delayMin,
    growthCommentHeldUntil: decision.state.growthCommentHeldUntil ?? null,
    cause: decision.cause ? { taskKey: decision.cause.taskKey, code: decision.cause.code, name: decision.cause.name, kind: decision.cause.kind } : null,
    flags: { owned: flagResult.owned },
    humanFlags: flagResult.humanFlags,
    flagsEnabled: support.flagsEnabled,
    stale,
    known: [...known.values()],
    pending: [...pending],
    unsettled: unsettledList,
    problems: problems.slice(0, MAX_PROBLEMS),
    attentionAt: attentionTimes.length > 0 ? new Date(Math.min(...attentionTimes)).toISOString() : null,
    lastEvaluatedAt: nowIso,
  };
  await kv.set(stateKey(turnaroundKey), record);
  return record;
}

/**
 * The whole evaluation for one queue event: lease, rounds while `dirty:`,
 * release (design 5.2.3 and 5.5).
 *
 * @param {object} params
 * @param {string} params.turnaroundKey
 * @param {string} params.source
 * @param {EvaluatePorts} params.ports
 * @returns {Promise<{ outcome: string, rounds: number, retryable: boolean, writes: number, results: Array<object> }>}
 */
export async function evaluateTurnaround({ turnaroundKey, source = 'unknown', ports }) {
  if (typeof turnaroundKey !== 'string' || !ISSUE_KEY_PATTERN.test(turnaroundKey)) {
    return { outcome: 'invalidKey', rounds: 0, retryable: false, writes: 0, results: [] };
  }
  const { kv, clock } = ports;
  const owner = ports.newId();

  // The queued evaluation is now running: a change from here on must queue another (5.4).
  await kv.delete(pendingKey(turnaroundKey));

  const lease = await acquireLease({ kv, turnaroundKey, owner, now: clock() });
  if (!lease.held) {
    // Someone else is evaluating: ask them to run once more, and stop.
    await kv.set(dirtyKey(turnaroundKey), { at: new Date(clock()).toISOString(), source }, { ttlSeconds: NOTE_TTL_SECONDS * 10 });
    return { outcome: 'busy', rounds: 0, retryable: false, writes: 0, results: [] };
  }

  const results = [];
  try {
    for (let round = 1; round <= MAX_ROUNDS; round += 1) {
      await kv.delete(dirtyKey(turnaroundKey));
      results.push(await evaluateOnce({ turnaroundKey, source: round === 1 ? source : 'dirty', ports }));
      if (!(await kv.get(dirtyKey(turnaroundKey)))) break;
      if (round === MAX_ROUNDS) await ports.requestEvaluation(turnaroundKey, 'dirty');
    }
  } finally {
    await releaseLease({ kv, turnaroundKey, owner });
  }
  return {
    outcome: results[results.length - 1]?.outcome ?? 'none',
    rounds: results.length,
    retryable: results.some((result) => result.retryable),
    writes: results.reduce((sum, result) => sum + (result.writes ?? 0), 0),
    results,
  };
}
