/**
 * A fake Jira Cloud site for the Phase 3 automated live-scenario tests.
 *
 * Two parts:
 *   - FakeJira: the Jira REST API v3 endpoints AveoOps calls, over an
 *     in-memory TURN project. It answers like Jira does (status codes, field
 *     errors, `+0000` date-times, comment authors, transitions) and records
 *     an "issue updated" event for every edit, with the changelog items and
 *     who made it.
 *   - FakeSite: drives the REAL AveoOps code the way Forge does on the site:
 *     crew actions call the real resolvers' functions; Jira events go through
 *     the manifest's trigger filter (ignoreSelf, project TURN) to the real
 *     `workItemUpdated` handler; queued events go to the real
 *     `evaluateConsumer` (with Forge's retry on InvocationError); every five
 *     minutes the real `scheduledHeartbeat` sweep runs.
 *
 * The seeded turnaround copies the live test data: TURN-28, flight AI505,
 * VT-ABC, narrowbody template, tasks TURN-29 to TURN-40 (Catering = TURN-35),
 * so the next work item created is TURN-41, as on the site.
 *
 * Nothing here touches the network: requests reach FakeJira through the fake
 * `@forge/api` (tests/helpers/forge/api.mjs).
 */
import { randomUUID } from 'node:crypto';
import { forge, resetForge, clone } from './forge/state.mjs';
import { app } from './forgeRuntime.mjs';
import { computeSchedule } from '../../src/engine/schedule.js';
import { NARROWBODY_TEMPLATE } from '../../src/turnaround/template.js';
import { taskProperty, turnaroundProperty } from '../../src/turnaround/model.js';
import { PROPERTY_KEYS } from '../../src/config.js';

export const APP = 'app-aveoops-system';
export const CREW = 'acc-crew-lead';
export const PERSON = 'acc-duty-manager';
export const FLAGGED_FIELD = 'customfield_10021';
export const TURNAROUND = 'TURN-28';
export const MINUTE = 60 * 1000;

/** runQueue() without `until` runs events due this soon (covers the 3 s coalescing delay). */
const QUEUE_HORIZON_MS = 10 * 1000;

const TYPE_IDS = { Turnaround: '10001', 'Turnaround Task': '10002', 'Delay Escalation': '10005' };
const STATUS_NAMES = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };
const TRANSITIONS = [
  { id: '11', name: 'Back to To Do', to: 'new' },
  { id: '21', name: 'Start', to: 'indeterminate' },
  { id: '31', name: 'Done', to: 'done' },
];

/** Jira's date-time format: 2026-12-11T10:00:00.000+0000. */
export const jiraTime = (ms) => new Date(ms).toISOString().replace('Z', '+0000');

const reply = (status, body) => ({ status, body });
const notFound = (what) => reply(404, { errorMessages: [`${what} does not exist or you do not have permission to see it.`], errors: {} });

// =============================================================================
// FakeJira
// =============================================================================

export class FakeJira {
  constructor() {
    this.issues = new Map();
    this.nextIssueNumber = 28;
    this.nextCommentId = 40100;
    /** "Issue updated" events not yet delivered to the trigger. */
    this.events = [];
    /** Requests for endpoints the fake does not know (a test fails on any). */
    this.unhandled = [];
    /** One-off failures: { match(request) => bool, status, body?, times }. */
    this.faults = [];
    this.options = {
      hasFlaggedField: true,
      /** B8: does an edit with `properties` save them? (false = Jira ignores them) */
      editAppliesProperties: true,
      canDeleteComments: true,
      /** Who may be assigned a TURN work item (GET /user/assignable/search). */
      assignableUsers: [],
      /** Permission keys the signed-in user lacks (GET /mypermissions answers false). */
      deniedPermissions: new Set(),
      /** Account ids that cannot be assigned (create answers 400 on assignee). */
      unassignable: new Set(),
      /** Fields not on the create screen (create answers 400 naming them). */
      notOnCreateScreen: new Set(),
    };
  }

  // --- Data -------------------------------------------------------------------------------------

  addIssue({ type, summary, reporter = CREW, properties = {}, statusCategory = 'new', fields = {} }) {
    const number = this.nextIssueNumber++;
    const now = Date.now();
    const issue = {
      id: String(10000 + number),
      key: `TURN-${number}`,
      type,
      summary,
      reporter,
      assignee: null,
      labels: [],
      links: [],
      properties: clone(properties),
      comments: [],
      flagged: false,
      statusCategory,
      statusChangedAt: now,
      created: now,
      updated: now,
      description: null,
      ...fields,
    };
    this.issues.set(issue.key, issue);
    return issue;
  }

  issue(key) {
    return this.issues.get(key) ?? null;
  }

  link(type, fromKey, toKey) {
    // fromKey "blocks"/"relates to" toKey: outward on from, inward on to.
    this.issue(fromKey).links.push({ type, direction: 'outward', key: toKey });
    this.issue(toKey).links.push({ type, direction: 'inward', key: fromKey });
  }

  /** Records an "issue updated" event (what Forge would deliver to the trigger). */
  emit(issue, actor, items) {
    issue.updated = Date.now();
    this.events.push({ key: issue.key, actor, items, at: issue.updated });
  }

  findComment(commentId) {
    for (const issue of this.issues.values()) {
      const comment = issue.comments.find((candidate) => candidate.id === String(commentId));
      if (comment) return { issue, comment };
    }
    return null;
  }

  // --- Serialising --------------------------------------------------------------------------------

  linkedIssue(key) {
    const other = this.issue(key);
    return {
      key,
      id: other?.id,
      fields: {
        summary: other?.summary,
        issuetype: { name: other?.type },
        status: { name: STATUS_NAMES[other?.statusCategory ?? 'new'], statusCategory: { key: other?.statusCategory ?? 'new' } },
      },
    };
  }

  serialize(issue, propertyKeys = []) {
    const fields = {
      summary: issue.summary,
      project: { key: 'TURN' },
      issuetype: { id: TYPE_IDS[issue.type], name: issue.type },
      status: { name: STATUS_NAMES[issue.statusCategory], statusCategory: { key: issue.statusCategory } },
      statuscategorychangedate: jiraTime(issue.statusChangedAt),
      created: jiraTime(issue.created),
      updated: jiraTime(issue.updated),
      reporter: issue.reporter ? { accountId: issue.reporter } : null,
      assignee: issue.assignee ? { accountId: issue.assignee } : null,
      labels: [...issue.labels],
      issuelinks: issue.links.map((link, index) => ({
        id: String(index + 1),
        type: { name: link.type },
        [link.direction === 'inward' ? 'inwardIssue' : 'outwardIssue']: this.linkedIssue(link.key),
      })),
    };
    if (this.options.hasFlaggedField) fields[FLAGGED_FIELD] = issue.flagged ? [{ id: '10019', value: 'Impediment' }] : null;
    const properties = {};
    for (const key of propertyKeys) if (issue.properties[key] !== undefined) properties[key] = clone(issue.properties[key]);
    return { id: issue.id, key: issue.key, fields, properties };
  }

  // --- REST ---------------------------------------------------------------------------------------

  /** One REST call (from the fake @forge/api). */
  async handle({ identity, method, path, body }) {
    const actor = identity === 'app' ? APP : CREW;
    const url = new URL(path, 'https://one-atlas.example');
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const query = (name) => url.searchParams.get(name);
    const list = (name) => (query(name) ? query(name).split(',').filter(Boolean) : []);

    for (const fault of this.faults) {
      if (fault.times > 0 && fault.match({ identity, method, path: url.pathname, body })) {
        fault.times -= 1;
        return reply(fault.status, fault.body ?? { errorMessages: [`Injected HTTP ${fault.status}`], errors: {} });
      }
    }

    // segments: rest, api, 3, ...
    const [, , , resource, id, sub, subId, subSub, subSubId] = segments;
    const route = `${method} ${[resource, id && ':id', sub, subId && ':id', subSub, subSubId && ':id'].filter(Boolean).join('/')}`;

    switch (route) {
      case 'GET field':
        return reply(200, [
          { id: 'summary', name: 'Summary', custom: false },
          ...(this.options.hasFlaggedField ? [{ id: FLAGGED_FIELD, name: 'Flagged', custom: true }] : []),
        ]);
      case 'GET project/:id':
        return reply(200, {
          id: '10000',
          key: 'TURN',
          issueTypes: Object.entries(TYPE_IDS).map(([name, typeId]) => ({ id: typeId, name })),
        });
      case 'GET myself':
        return reply(200, { accountId: actor, displayName: actor === APP ? 'AveoOps' : 'Crew Lead' });
      case 'GET mypermissions': {
        const permissions = {};
        for (const name of list('permissions')) permissions[name] = { key: name, havePermission: !this.options.deniedPermissions.has(name) };
        return reply(200, { permissions });
      }
      case 'GET user/:id/search': // user/assignable/search
        return reply(200, clone(this.options.assignableUsers));
      case 'POST search/:id':
        return this.search(body);
      case 'POST issue':
        return this.create(body, actor);
      case 'POST issueLink': {
        const from = this.issue(body.inwardIssue.key);
        const to = this.issue(body.outwardIssue.key);
        if (!from || !to) return notFound('Issue');
        this.link(body.type.name, from.key, to.key);
        this.emit(to, actor, [{ field: 'Link' }]);
        return reply(201, undefined);
      }
      case 'GET issue/:id': {
        const issue = this.issue(id);
        return issue ? reply(200, this.serialize(issue, list('properties'))) : notFound(`Issue ${id}`);
      }
      case 'PUT issue/:id':
        return this.edit(id, body, actor);
      case 'GET issue/:id/transitions': {
        const issue = this.issue(id);
        if (!issue) return notFound(`Issue ${id}`);
        return reply(200, {
          transitions: TRANSITIONS.filter((transition) => transition.to !== issue.statusCategory).map((transition) => ({
            id: transition.id,
            name: transition.name,
            isAvailable: true,
            to: { name: STATUS_NAMES[transition.to], statusCategory: { key: transition.to } },
            fields: {},
          })),
        });
      }
      case 'POST issue/:id/transitions': {
        const issue = this.issue(id);
        if (!issue) return notFound(`Issue ${id}`);
        const transition = TRANSITIONS.find((candidate) => candidate.id === body?.transition?.id);
        if (!transition || transition.to === issue.statusCategory) return reply(400, { errorMessages: ['Transition is not valid.'], errors: {} });
        issue.statusCategory = transition.to;
        issue.statusChangedAt = Date.now();
        this.emit(issue, actor, [{ field: 'status', fieldId: 'status' }]);
        return reply(204, undefined);
      }
      case 'GET issue/:id/properties/:id': {
        const issue = this.issue(id);
        if (!issue) return notFound(`Issue ${id}`);
        return issue.properties[subId] === undefined ? notFound(`Property ${subId}`) : reply(200, { key: subId, value: clone(issue.properties[subId]) });
      }
      case 'PUT issue/:id/properties/:id': {
        const issue = this.issue(id);
        if (!issue) return notFound(`Issue ${id}`);
        const existed = issue.properties[subId] !== undefined;
        issue.properties[subId] = clone(body);
        // Jira sends no "issue updated" event for an entity property change.
        return reply(existed ? 200 : 201, undefined);
      }
      case 'GET issue/:id/comment': {
        const issue = this.issue(id);
        if (!issue) return notFound(`Issue ${id}`);
        const comments = issue.comments
          .filter((comment) => !comment.deleted)
          .sort((a, b) => b.created - a.created || Number(b.id) - Number(a.id))
          .slice(0, Number(query('maxResults') ?? 50));
        return reply(200, {
          comments: comments.map((comment) => ({ id: comment.id, author: { accountId: comment.author }, body: clone(comment.body), created: jiraTime(comment.created) })),
        });
      }
      case 'POST issue/:id/comment': {
        const issue = this.issue(id);
        if (!issue) return notFound(`Issue ${id}`);
        const comment = { id: String(this.nextCommentId++), author: actor, body: clone(body.body), created: Date.now(), properties: {} };
        for (const property of body.properties ?? []) comment.properties[property.key] = clone(property.value);
        issue.comments.push(comment);
        return reply(201, { id: comment.id, created: jiraTime(comment.created) });
      }
      case 'PUT issue/:id/comment/:id': {
        const found = this.findComment(subId);
        if (!found || found.comment.deleted) return notFound(`Comment ${subId}`);
        found.comment.body = clone(body.body);
        return reply(200, { id: found.comment.id });
      }
      case 'DELETE issue/:id/comment/:id': {
        if (!this.options.canDeleteComments) return reply(403, { errorMessages: ['You do not have permission to delete this comment.'], errors: {} });
        const found = this.findComment(subId);
        if (!found || found.comment.deleted) return notFound(`Comment ${subId}`);
        found.comment.deleted = true;
        return reply(204, undefined);
      }
      case 'GET comment/:id/properties/:id': {
        const found = this.findComment(id);
        if (!found || found.comment.deleted || found.comment.properties[subId] === undefined) return notFound(`Property ${subId}`);
        return reply(200, { key: subId, value: clone(found.comment.properties[subId]) });
      }
      case 'PUT comment/:id/properties/:id': {
        const found = this.findComment(id);
        if (!found || found.comment.deleted) return notFound(`Comment ${id}`);
        found.comment.properties[subId] = clone(body);
        return reply(200, undefined);
      }
      default:
        this.unhandled.push(`${method} ${url.pathname}`);
        return reply(404, { errorMessages: [`Fake Jira: no endpoint ${method} ${url.pathname}`], errors: {} });
    }
  }

  search(body) {
    const jql = String(body?.jql ?? '');
    const properties = body?.properties ?? [];
    const keyList = jql.match(/^key in \(([^)]*)\)$/);
    if (keyList) {
      const keys = keyList[1].split(',').map((key) => key.trim());
      const missing = keys.find((key) => !this.issue(key));
      if (missing) return reply(400, { errorMessages: [`An issue with key '${missing}' does not exist for field 'key'.`], errors: {} });
      return reply(200, { issues: keys.map((key) => this.serialize(this.issue(key), properties)) });
    }
    const type = jql.match(/issuetype = "([^"]+)"/)?.[1];
    const days = Number(jql.match(/created >= -(\d+)d/)?.[1] ?? 3650);
    const since = Date.now() - days * 24 * 60 * MINUTE;
    const issues = [...this.issues.values()]
      .filter((issue) => (!type || issue.type === type) && issue.created >= since)
      .sort((a, b) => b.created - a.created)
      .map((issue) => this.serialize(issue, properties));
    return reply(200, { issues });
  }

  create(body, actor) {
    const fields = body?.fields ?? {};
    const type = Object.entries(TYPE_IDS).find(([, typeId]) => typeId === fields.issuetype?.id)?.[0];
    const errors = {};
    if (fields.project?.key !== 'TURN') errors.project = 'Specify a valid project ID or key';
    if (!type) errors.issuetype = 'Specify an issue type';
    if (!fields.summary) errors.summary = 'You must specify a summary of the issue.';
    if (fields.assignee && this.options.unassignable.has(fields.assignee.accountId)) {
      errors.assignee = `User '${fields.assignee.accountId}' cannot be assigned issues.`;
    }
    for (const field of this.options.notOnCreateScreen) {
      const present = field === 'issuelinks' ? Boolean(body?.update?.issuelinks) : fields[field] !== undefined;
      if (present) errors[field] = `Field '${field}' cannot be set. It is not on the appropriate screen, or unknown.`;
    }
    for (const add of body?.update?.issuelinks ?? []) {
      if (!this.issue(add.add?.outwardIssue?.key ?? add.add?.inwardIssue?.key)) errors.issuelinks = 'The linked issue does not exist.';
    }
    if (Object.keys(errors).length > 0) return reply(400, { errorMessages: [], errors });

    const properties = {};
    for (const property of body.properties ?? []) properties[property.key] = clone(property.value);
    const issue = this.addIssue({ type, summary: fields.summary, reporter: actor, properties });
    issue.description = clone(fields.description ?? null);
    issue.assignee = fields.assignee?.accountId ?? null;
    issue.labels = [...(fields.labels ?? [])];
    issue.createdBy = actor;
    for (const add of body.update?.issuelinks ?? []) {
      const target = add.add.outwardIssue?.key ?? add.add.inwardIssue?.key;
      this.link(add.add.type.name, issue.key, target);
      this.emit(this.issue(target), actor, [{ field: 'Link' }]);
    }
    return reply(201, { id: issue.id, key: issue.key });
  }

  edit(key, body, actor) {
    const issue = this.issue(key);
    if (!issue) return notFound(`Issue ${key}`);
    const items = [];
    for (const [field, value] of Object.entries(body?.fields ?? {})) {
      if (field === FLAGGED_FIELD && this.options.hasFlaggedField) {
        const flagged = Array.isArray(value) && value.length > 0;
        if (flagged !== issue.flagged) items.push({ field: 'Flagged', fieldId: FLAGGED_FIELD });
        issue.flagged = flagged;
      } else if (field === 'labels') {
        issue.labels = [...value];
        items.push({ field: 'labels' });
      } else {
        return reply(400, { errorMessages: [], errors: { [field]: `Field '${field}' cannot be set.` } });
      }
    }
    for (const label of body?.update?.labels ?? []) {
      if (label.add && !issue.labels.includes(label.add)) {
        issue.labels.push(label.add);
        items.push({ field: 'labels' });
      }
    }
    for (const comment of body?.update?.comment ?? []) {
      issue.comments.push({ id: String(this.nextCommentId++), author: actor, body: clone(comment.add.body), created: Date.now(), properties: {} });
    }
    if (this.options.editAppliesProperties) {
      for (const property of body?.properties ?? []) issue.properties[property.key] = clone(property.value);
    }
    if (items.length > 0) this.emit(issue, actor, items);
    return reply(204, undefined);
  }

  // --- Reading the site (for assertions; not REST) ------------------------------------------------

  escalations() {
    return [...this.issues.values()].filter((issue) => issue.type === 'Delay Escalation');
  }

  /** Live AveoOps comments (not deleted) on an issue, with their effect property. */
  appComments(key) {
    return this.issue(key)
      .comments.filter((comment) => !comment.deleted && comment.author === APP)
      .map((comment) => ({ id: comment.id, effect: comment.properties['aveoops-effect'] ?? null, body: comment.body }));
  }

  effectComments(key) {
    return this.appComments(key).filter((comment) => comment.effect?.effectId && !comment.effect.duplicateOf);
  }

  /** What JQL `Flagged is not EMPTY` would return. */
  flaggedKeys() {
    return [...this.issues.values()].filter((issue) => issue.flagged).map((issue) => issue.key);
  }

  /** What JQL `issuetype = "Delay Escalation"` would return. */
  escalationKeys() {
    return this.escalations().map((issue) => issue.key);
  }
}

// =============================================================================
// FakeSite
// =============================================================================

/**
 * @param {object} options
 * @param {{ setTime(ms: number): void }} options.timers node:test mock.timers (Date mocked)
 * @param {number} options.now Start time (ms)
 */
export class FakeSite {
  constructor({ timers, now }) {
    resetForge();
    this.timers = timers;
    this.timers.setTime(now);
    this.jira = new FakeJira();
    forge.jira = (request) => this.jira.handle(request);
    /** Manifest: `filter.ignoreSelf: true`. Set false to test a site where it is not honoured (B1). */
    this.ignoreSelf = true;
    this.evaluations = [];
    this.triggerRuns = 0;
    this.logs = [];
    this.captureConsole();
  }

  get now() {
    return Date.now();
  }

  setTime(ms) {
    if (ms > Date.now()) this.timers.setTime(ms);
  }

  /** Keeps the app's console output for assertions (and out of the test output). */
  captureConsole() {
    this.original = { log: console.log, warn: console.warn, error: console.error };
    for (const level of ['log', 'warn', 'error']) {
      console[level] = (...args) => this.logs.push({ level, text: args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' ') });
    }
  }

  dispose() {
    Object.assign(console, this.original);
  }

  logText() {
    return this.logs.map((entry) => `${entry.level}: ${entry.text}`).join('\n');
  }

  // --- Seeding --------------------------------------------------------------------------------------

  /**
   * Creates TURN-28 as AveoOps would (finished setup), with its 12 tasks and
   * Blocks links, WITHOUT sending the ~40 creation events (see creationBurst).
   */
  seedTurnaround({ onBlockMs, turnaroundMin = 40, flightNumber = 'AI505', registration = 'VT-ABC', stand = '12' }) {
    const template = NARROWBODY_TEMPLATE;
    const scheduledOnBlock = new Date(onBlockMs).toISOString();
    const scheduledOffBlock = new Date(onBlockMs + turnaroundMin * MINUTE).toISOString();
    const plan = computeSchedule({
      startAt: scheduledOnBlock,
      deadline: scheduledOffBlock,
      tasks: template.tasks.map((task) => ({ id: task.code, durationMin: task.durationMin, predecessors: task.predecessors })),
    });
    const parent = this.jira.addIssue({ type: 'Turnaround', summary: `${flightNumber} ${registration} stand ${stand}` });
    const refs = template.tasks.map((task) => {
      const issue = this.jira.addIssue({ type: 'Turnaround Task', summary: `${task.name} (${flightNumber})` });
      issue.properties[PROPERTY_KEYS.task] = taskProperty({ task, plan, turnaroundKey: parent.key });
      return { code: task.code, key: issue.key, id: issue.id };
    });
    const keyOf = Object.fromEntries(refs.map((ref) => [ref.code, ref.key]));
    for (const task of template.tasks) {
      for (const predecessor of task.predecessors) this.jira.link('Blocks', keyOf[predecessor], keyOf[task.code]);
      this.jira.link('Relates', parent.key, keyOf[task.code]);
    }
    parent.properties[PROPERTY_KEYS.turnaround] = turnaroundProperty({
      input: { flightNumber, stand, scheduledOnBlock, scheduledOffBlock },
      aircraft: { registration, aircraftType: 'A320', operator: 'AveoAir' },
      template,
      plan,
      setup: { taskLinkMode: 'link' },
      accountId: CREW,
      tasks: refs,
      setupComplete: true,
    });
    this.keyOf = keyOf;
    this.turnaroundKey = parent.key;
    return { key: parent.key, keyOf, plan };
  }

  /**
   * A second, independent active turnaround (Phase 4: lookup and at-risk
   * tests need more than one). Leaves `this.turnaroundKey`/`this.keyOf` (and
   * so the no-argument `start`/`complete`/`reportDelay` helpers) pointing at
   * whichever turnaround they already did; pass the returned `{ key, keyOf }`
   * as `turnaround` to `crew`/`start`/`complete`/`reportDelay` to act on this one.
   */
  seedAdditionalTurnaround(opts) {
    const previousKey = this.turnaroundKey;
    const previousKeyOf = this.keyOf;
    const result = this.seedTurnaround(opts);
    this.turnaroundKey = previousKey;
    this.keyOf = previousKeyOf;
    return result;
  }

  /**
   * The events creating a turnaround produces on the site (~40: each task's
   * links and the final property update), delivered as one burst (L8).
   */
  creationBurst() {
    const keys = [this.turnaroundKey, ...Object.values(this.keyOf)];
    for (const key of keys) {
      this.jira.emit(this.jira.issue(key), CREW, [{ field: 'Link' }]);
      this.jira.emit(this.jira.issue(key), CREW, [{ field: 'Link' }]);
    }
    for (const key of Object.values(this.keyOf).slice(0, 14)) this.jira.emit(this.jira.issue(key), CREW, [{ field: 'description' }]);
  }

  // --- Crew and people --------------------------------------------------------------------------------

  /**
   * A crew action through the real resolver function (as the ramp panel or
   * page calls it). `turnaround`, if given (`{ key, keyOf }`, as
   * `seedTurnaround`/`seedAdditionalTurnaround` return it), acts on that
   * turnaround instead of the site's "current" one.
   */
  async crew(action, code, extra = {}, turnaround) {
    const key = turnaround?.key ?? this.turnaroundKey;
    const keyOf = turnaround?.keyOf ?? this.keyOf;
    const fn = { start: app.taskActions.startTask, complete: app.taskActions.completeTask, delay: app.taskActions.reportDelay }[action];
    const result = await fn({ turnaroundKey: key, taskKey: keyOf[code], requestId: randomUUID(), ...extra }, { accountId: CREW });
    await this.deliverEvents();
    return result;
  }

  async start(code, extra, turnaround) {
    return this.crew('start', code, { confirmOutOfSequence: true, ...extra }, turnaround);
  }

  async complete(code, turnaround) {
    return this.crew('complete', code, {}, turnaround);
  }

  async reportDelay(code, minutes, reasonCode = 'EQUIPMENT', note = null, turnaround) {
    return this.crew('delay', code, { minutes, reasonCode, note }, turnaround);
  }

  /** A person edits a work item in Jira (board drag, flag, close): not through AveoOps. */
  async personEdit(key, change) {
    const issue = this.jira.issue(key);
    if (change.statusCategory) {
      issue.statusCategory = change.statusCategory;
      issue.statusChangedAt = Date.now();
      this.jira.emit(issue, PERSON, [{ field: 'status', fieldId: 'status' }]);
    }
    if (change.flagged !== undefined) {
      issue.flagged = change.flagged;
      this.jira.emit(issue, PERSON, [{ field: 'Flagged', fieldId: FLAGGED_FIELD }]);
    }
    await this.deliverEvents();
  }

  // --- Forge runtime ------------------------------------------------------------------------------------

  /**
   * Delivers recorded "issue updated" events to the real trigger handler,
   * after the manifest filter: ignoreSelf and `project.key == 'TURN'`.
   */
  async deliverEvents() {
    while (this.jira.events.length > 0) {
      const event = this.jira.events.shift();
      if (this.ignoreSelf && event.actor === APP) continue;
      const issue = this.jira.issue(event.key);
      this.triggerRuns += 1;
      await app.workItemUpdated.handler({
        eventType: 'avi:jira:updated:issue',
        atlassianId: event.actor,
        selfGenerated: event.actor === APP,
        issue: { id: issue.id, key: issue.key, fields: { project: { key: 'TURN' }, issuetype: { name: issue.type }, updated: jiraTime(event.at) } },
        changelog: { items: event.items },
      });
    }
  }

  /**
   * Runs queued evaluations in due order, moving the clock to each one.
   * Without `until`, everything due within QUEUE_HORIZON_MS of the (moving)
   * clock runs: the trigger's 3-second coalescing delay, and any cascade of
   * events an evaluation causes, drain completely. With `until`, only what
   * is due by then. Forge's retry is honoured: an InvocationError re-queues
   * the event after `retryAfter` seconds.
   *
   * @param {{ until?: number, limit?: number }} [options] limit guards a runaway loop (L9).
   */
  async runQueue({ until, limit = 40 } = {}) {
    await this.deliverEvents();
    const first = this.evaluations.length;
    for (;;) {
      const horizon = until ?? Date.now() + QUEUE_HORIZON_MS;
      const due = forge.queue.filter((entry) => entry.dueAt <= horizon).sort((a, b) => a.dueAt - b.dueAt)[0];
      if (!due) return;
      forge.queue.splice(forge.queue.indexOf(due), 1);
      this.setTime(due.dueAt);
      if (this.evaluations.length - first >= limit) throw new Error(`Runaway: more than ${limit} evaluations in one queue run`);
      const result = await app.evaluateConsumer.handler({
        body: due.body,
        ...(due.retryCount > 0 ? { retryContext: { retryCount: due.retryCount, retryReason: 'FUNCTION_RETRY_REQUEST' } } : {}),
      });
      const line = [...this.logs].reverse().find((entry) => entry.text.startsWith(`Evaluated ${due.body.turnaroundKey}`))?.text ?? null;
      this.evaluations.push({ ...due.body, at: Date.now(), retried: result !== undefined, line });
      if (result && result.retryAfter !== undefined) {
        forge.queue.push({ ...due, dueAt: Date.now() + result.retryAfter * 1000, retryCount: due.retryCount + 1 });
      }
      await this.deliverEvents();
    }
  }

  /** The 5-minute scheduled trigger (real handler), then whatever it queued. */
  async sweep() {
    await app.heartbeat.handler();
    await this.runQueue();
  }

  /**
   * Lets time pass: the queue runs as events fall due, and the sweep fires on
   * every 5-minute boundary, as on the site.
   */
  async advance(minutes) {
    const end = Date.now() + minutes * MINUTE;
    for (;;) {
      const nextSweep = Math.floor(Date.now() / (5 * MINUTE)) * 5 * MINUTE + 5 * MINUTE;
      if (nextSweep > end) break;
      await this.runQueue({ until: nextSweep });
      this.setTime(nextSweep);
      await this.sweep();
    }
    await this.runQueue({ until: end });
    this.setTime(end);
  }

  /** What the AveoOps page loads (real service, as the signed-in user). */
  page() {
    return app.service.getTurnaround(this.turnaroundKey);
  }

  revision() {
    return app.service.getTurnaroundRevision(this.turnaroundKey);
  }

  /** The escalation state AveoOps keeps in KVS (`esc:`). */
  state() {
    return clone(forge.kv.get(`esc:${this.turnaroundKey}`)?.value ?? null);
  }

  // --- Counting Jira writes -----------------------------------------------------------------------------

  /** Write requests made as the app since `from` (index into forge.requests). */
  appWrites(from = 0) {
    return forge.requests.slice(from).filter((request) => request.identity === 'app' && request.method !== 'GET' && !request.path.endsWith('/search/jql'));
  }

  mark() {
    return { requests: forge.requests.length, kvWrites: forge.kvWrites.length, pushed: forge.pushed.length, evaluations: this.evaluations.length };
  }
}
