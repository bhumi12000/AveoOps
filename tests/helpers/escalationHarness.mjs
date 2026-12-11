/**
 * Test harness for Phase 3 effects (design: docs/PHASE3_ARCHITECTURE.md §10.1).
 *
 * A fake Jira and a fake Forge KVS that implement the ports evaluate.js and
 * effects.js call, with fault injection:
 *   - crash:   throw a Crash at a named point (the invocation dies there;
 *              nothing after it runs, nothing is cleaned up);
 *   - fail:    the request fails with an HTTP status, and does nothing;
 *   - unknown: the request DOES its work, then the response is lost (a
 *              timeout): the caller cannot know it happened.
 * Faults are matched by operation name and when ('before' or 'after' the
 * operation), and can be limited to a number of hits.
 *
 * It also has a seeded scheduler that interleaves two runs at every port
 * call, to test concurrency without the lease (X10).
 */
import { evaluateOnce, evaluateTurnaround } from '../../src/escalation/evaluate.js';

export const T = 'TURN-15';
export const T0 = Date.parse('2026-12-11T10:00:00Z');
export const MIN = 60 * 1000;
export const at = (minutes, base = T0) => new Date(base + minutes * MIN).toISOString();

/** Thrown by an injected crash: the run stops dead, like a killed invocation. */
export class Crash extends Error {
  constructor(point) {
    super(`crash at ${point}`);
    this.name = 'Crash';
    this.point = point;
  }
}

const httpError = (status, message = `HTTP ${status}`) => Object.assign(new Error(message), { status, details: { status } });

// --- A small seeded random generator for the interleaving scheduler -------------------------
export function seededRandom(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 1_000_000) / 1_000_000;
  };
}

/**
 * Lets several runs proceed one port call at a time, in a seeded order.
 * Every port call awaits `gate()`; the driver releases one waiting call at a
 * time and lets it run until it reaches its next port call (or finishes).
 */
export class Scheduler {
  constructor(seed) {
    this.random = seededRandom(seed);
    this.waiting = [];
    this.enabled = false;
  }
  gate() {
    if (!this.enabled) return Promise.resolve();
    return new Promise((resolve) => this.waiting.push(resolve));
  }
  async run(tasks) {
    this.enabled = true;
    let finished = 0;
    const errors = [];
    const promises = tasks.map((task) =>
      Promise.resolve()
        .then(task)
        .catch((error) => errors.push(error))
        .finally(() => {
          finished += 1;
        }),
    );
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await settle();
    while (finished < tasks.length) {
      if (this.waiting.length === 0) {
        await settle();
        continue;
      }
      const index = Math.floor(this.random() * this.waiting.length);
      const [release] = this.waiting.splice(index, 1);
      release();
      await settle();
    }
    await Promise.all(promises);
    this.enabled = false;
    return errors;
  }
}

/** A task row as buildTurnaroundView makes it (the fields the rules and text read). */
export function row(code, key, extra = {}) {
  return {
    key,
    code,
    name: code,
    state: 'notStarted',
    plannedStart: at(30),
    statusChangedAt: at(-60),
    flags: [],
    activeDelay: null,
    ...extra,
  };
}

/** A live view with a given delay. */
export function makeView({ delayMin = 0, state = 'inProgress', tasks, criticalPath = ['CAT', 'BOA'], scheduledOffBlock = at(40) } = {}) {
  return {
    key: T,
    flightNumber: 'AI504',
    aircraft: { registration: 'VT-ABC' },
    stand: '12',
    scheduledOffBlock,
    state,
    forecast: { predictedOffBlock: at(40 + delayMin), delayMin, criticalPath, state },
    tasks: tasks ?? [row('CAT', 'TURN-22'), row('BOA', 'TURN-25')],
    simulation: null,
  };
}

/**
 * The fake world: Jira issues, comments and properties; KVS; a clock; faults.
 */
export class FakeWorld {
  constructor({ view = makeView(), now = T0, flagsEnabled = true, flagWriteMode = 'atomic' } = {}) {
    this.now = now;
    this.view = view;
    this.flagsEnabled = flagsEnabled;
    this.flagWriteMode = flagWriteMode;
    this.kvStore = new Map();
    this.issues = new Map();
    this.nextIssueId = 10100;
    this.nextCommentId = 20100;
    this.faults = [];
    this.calls = [];
    this.scheduler = null;
    this.canDeleteComments = true;
    this.jqlCalls = 0;
    this.pushes = [];
    this.revisionBumps = 0;
    this.addIssue({ key: T, type: 'Turnaround', id: '10015' });
    for (const task of this.view.tasks) this.addIssue({ key: task.key, type: 'Turnaround Task', id: task.key.split('-')[1] });
  }

  addIssue({ key, type, id, created = new Date(this.now).toISOString(), links = [], labels = [], properties = {} }) {
    const issue = { id: String(id), key, type, created, links, labels, statusCategory: 'new', flagged: false, properties: { ...properties }, comments: [] };
    this.issues.set(key, issue);
    return issue;
  }

  issue(key) {
    const issue = this.issues.get(key);
    if (!issue) throw httpError(404, `${key} not found`);
    return issue;
  }

  // --- Faults ---------------------------------------------------------------------------------
  /** @param {{ op: string, when?: 'before'|'after', kind: 'crash'|'fail'|'unknown', status?: number, times?: number, match?: Function }} fault */
  inject(fault) {
    this.faults.push({ when: 'before', times: 1, ...fault });
    return this;
  }

  async point(op, when, args) {
    if (this.scheduler) await this.scheduler.gate();
    // A crashed invocation is dead: nothing after the crash point happens,
    // even if the code under test caught the first error.
    if (this.dead) throw new Crash(`${op}:${when} (after crash)`);
    for (const fault of this.faults) {
      if (fault.times <= 0 || fault.op !== op || fault.when !== when) continue;
      if (fault.match && !fault.match(...args)) continue;
      fault.times -= 1;
      if (fault.kind === 'crash') {
        this.dead = true;
        throw new Crash(`${op}:${when}`);
      }
      if (fault.kind === 'fail') throw httpError(fault.status ?? 503);
      if (fault.kind === 'unknown') throw httpError(null, `${op}: timed out`);
    }
  }

  /** Wraps one operation with its fault points and logs it. */
  async op(name, args, work) {
    this.calls.push(name);
    await this.point(name, 'before', args);
    const result = await work();
    await this.point(name, 'after', args);
    return result;
  }

  // --- Ports ----------------------------------------------------------------------------------
  ports() {
    const world = this;
    const jira = {
      readTurnaround: (key) =>
        world.op('readTurnaround', [key], async () => {
          if (key !== T) return null;
          const flags = new Map();
          for (const issueKey of [T, ...world.view.tasks.map((task) => task.key)]) {
            const issue = world.issues.get(issueKey);
            if (issue) flags.set(issueKey, { flagged: issue.flagged, marker: issue.properties['aveoops-flag'] ?? null });
          }
          return { view: structuredClone(world.view), flags, reporterAccountId: 'reporter-1' };
        }),
      listEscalations: (turnaroundKey) =>
        world.op('listEscalations', [turnaroundKey], async () =>
          [...world.issues.values()]
            .filter((issue) => issue.type === 'Delay Escalation' && issue.links.includes(turnaroundKey))
            .map((issue) => ({
              id: issue.id,
              key: issue.key,
              created: issue.created,
              statusCategory: issue.statusCategory,
              labels: [...issue.labels],
              property: structuredClone(issue.properties['aveoops-escalation'] ?? null),
            })),
        ),
      listAppComments: (issueKey) =>
        world.op('listAppComments', [issueKey], async () =>
          world
            .issue(issueKey)
            .comments.filter((comment) => !comment.deleted && comment.author === 'app')
            .map((comment) => ({ id: comment.id, created: comment.created }))
            .reverse(),
        ),
      getEffectProperty: (commentId) =>
        world.op('getEffectProperty', [commentId], async () => {
          const comment = world.findComment(commentId);
          return comment && !comment.deleted ? structuredClone(comment.property ?? null) : null;
        }),
      createEscalation: (params) =>
        world.op('createEscalation', [params], async () => {
          const id = String(world.nextIssueId++);
          const issue = world.addIssue({
            key: `TURN-${id}`,
            id,
            type: 'Delay Escalation',
            links: [params.turnaroundKey],
            labels: ['aveoops'],
            properties: { 'aveoops-escalation': structuredClone(params.property) },
          });
          issue.summary = params.summary;
          issue.assignee = params.assigneeAccountId;
          return { id, key: issue.key };
        }),
      addComment: (issueKey, body, property) =>
        world.op('addComment', [issueKey, body, property], async () => {
          const id = String(world.nextCommentId++);
          world.issue(issueKey).comments.push({ id, author: 'app', body, property: structuredClone(property), created: new Date(world.now).toISOString() });
          return { id };
        }),
      deleteComment: (issueKey, commentId) =>
        world.op('deleteComment', [issueKey, commentId], async () => {
          if (!world.canDeleteComments) throw httpError(403, 'no permission to delete');
          const comment = world.issue(issueKey).comments.find((candidate) => candidate.id === commentId);
          if (!comment || comment.deleted) throw httpError(404, 'comment not found');
          comment.deleted = true;
        }),
      markCommentDuplicate: (issueKey, commentId, body, property) =>
        world.op('markCommentDuplicate', [issueKey, commentId], async () => {
          const comment = world.issue(issueKey).comments.find((candidate) => candidate.id === commentId);
          comment.property = structuredClone(property);
          comment.body = body;
        }),
      markEscalationDuplicate: (escalation, survivorKey, commentBody) =>
        world.op('markEscalationDuplicate', [escalation.key, survivorKey], async () => {
          const issue = world.issue(escalation.key);
          if (!issue.labels.includes('aveoops-duplicate')) {
            issue.labels.push('aveoops-duplicate');
            issue.comments.push({ id: String(world.nextCommentId++), author: 'app', body: commentBody, property: null, created: new Date(world.now).toISOString() });
          }
          issue.statusCategory = 'done';
          issue.duplicateOf = survivorKey;
        }),
      readFlag: (issueKey) =>
        world.op('readFlag', [issueKey], async () => {
          const issue = world.issue(issueKey);
          return { flagged: issue.flagged, marker: structuredClone(issue.properties['aveoops-flag'] ?? null) };
        }),
      writeFlag: (issueKey, { flagged, marker }) =>
        world.op('writeFlag', [issueKey, flagged], async () => {
          const issue = world.issue(issueKey);
          issue.flagged = flagged;
          issue.properties['aveoops-flag'] = structuredClone(marker);
        }),
      writeFlagMarker: (issueKey, marker) =>
        world.op('writeFlagMarker', [issueKey, marker], async () => {
          world.issue(issueKey).properties['aveoops-flag'] = structuredClone(marker);
        }),
      writeFlagField: (issueKey, flagged) =>
        world.op('writeFlagField', [issueKey, flagged], async () => {
          world.issue(issueKey).flagged = flagged;
        }),
      // There is deliberately no JQL port: proof is read by key only (X14).
      searchJql: () => {
        world.jqlCalls += 1;
        throw new Error('JQL must not be used for proof');
      },
    };

    const kv = {
      get: (key) => world.op('kv.get', [key], async () => structuredClone(world.kvStore.get(key))),
      set: (key, value) =>
        world.op('kv.set', [key, value], async () => {
          world.kvStore.set(key, structuredClone(value));
        }),
      delete: (key) =>
        world.op('kv.delete', [key], async () => {
          world.kvStore.delete(key);
        }),
      create: (key, value) =>
        world.op('kv.create', [key, value], async () => {
          if (world.kvStore.has(key)) return false;
          world.kvStore.set(key, structuredClone(value));
          return true;
        }),
    };

    return {
      kv,
      jira,
      flagSupport: async () =>
        world.flagsEnabled
          ? { flagsEnabled: true, flagWriteMode: world.flagWriteMode }
          : { flagsEnabled: false, flagWriteMode: 'atomic', problem: 'No Flagged field.' },
      cacheForecast: async () => false,
      bumpRevision: async () => {
        world.revisionBumps += 1;
      },
      requestEvaluation: async (key, reason) => {
        world.pushes.push({ key, reason });
      },
      clock: () => world.now,
      newId: (() => {
        let n = 0;
        return () => `run-${++n}`;
      })(),
      log: { info: () => {}, warn: () => {} },
    };
  }

  findComment(commentId) {
    for (const issue of this.issues.values()) {
      const comment = issue.comments.find((candidate) => candidate.id === commentId);
      if (comment) return comment;
    }
    return null;
  }

  // --- Running ----------------------------------------------------------------------------------
  /** One evaluation (with lease); a Crash is caught and reported, like a killed invocation. */
  async evaluate(source = 'test') {
    try {
      const result = await evaluateTurnaround({ turnaroundKey: T, source, ports: this.ports() });
      if (this.dead) return { crashed: 'swallowed' };
      return result;
    } catch (error) {
      if (error instanceof Crash) return { crashed: error.point };
      throw error;
    } finally {
      this.dead = false;
    }
  }

  /** One evaluation WITHOUT the lease (as if the lease were broken). */
  async evaluateUnleased(source = 'test') {
    try {
      return await evaluateOnce({ turnaroundKey: T, source, ports: this.ports() });
    } catch (error) {
      if (error instanceof Crash) return { crashed: error.point };
      throw error;
    } finally {
      this.dead = false;
    }
  }

  /** Moves the clock on; leases of crashed runs expire with it. */
  advance(minutes) {
    this.now += minutes * MIN;
  }

  /** Evaluates, then lets the settling window pass and evaluates again, until quiet. */
  async settle(rounds = 3) {
    for (let i = 0; i < rounds; i += 1) {
      this.advance(3);
      await this.evaluate('sweep');
    }
  }

  setDelay(delayMin, extra = {}) {
    this.view = makeView({ delayMin, tasks: this.view.tasks, ...extra });
  }

  // --- Reading the world (for assertions) -------------------------------------------------------
  /** Live escalations (not labelled duplicate) per open effect id. */
  liveEscalations() {
    return [...this.issues.values()].filter(
      (issue) => issue.type === 'Delay Escalation' && !issue.labels.includes('aveoops-duplicate'),
    );
  }

  duplicateEscalations() {
    return [...this.issues.values()].filter((issue) => issue.type === 'Delay Escalation' && issue.labels.includes('aveoops-duplicate'));
  }

  /** Live AveoOps effect comments (not deleted, not marked duplicate), by effect id. */
  commentsByEffect() {
    const counts = {};
    for (const issue of this.issues.values()) {
      // Comments on a closed duplicate escalation went with it (design 5.2.4).
      if (issue.labels.includes('aveoops-duplicate')) continue;
      for (const comment of issue.comments) {
        if (comment.deleted || !comment.property?.effectId || comment.property.duplicateOf) continue;
        counts[comment.property.effectId] = (counts[comment.property.effectId] ?? 0) + 1;
      }
    }
    return counts;
  }

  flagOf(key) {
    const issue = this.issue(key);
    return { flagged: issue.flagged, marker: issue.properties['aveoops-flag'] ?? null };
  }

  ledger(effectId) {
    return this.kvStore.get(`fx:${effectId.replaceAll('/', ':')}`) ?? null;
  }

  state() {
    return this.kvStore.get(`esc:${T}`) ?? null;
  }

  /** Number of Jira writes recorded since `from` (index into calls). */
  jiraWritesSince(from = 0) {
    const writes = new Set([
      'createEscalation',
      'addComment',
      'deleteComment',
      'markCommentDuplicate',
      'markEscalationDuplicate',
      'writeFlag',
      'writeFlagMarker',
      'writeFlagField',
    ]);
    return this.calls.slice(from).filter((name) => writes.has(name)).length;
  }
}
