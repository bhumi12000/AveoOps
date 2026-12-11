/**
 * Unit tests for the direction of "Blocks" dependency links.
 *
 * Jira's POST /rest/api/3/issueLink is the mirror image of how links are read
 * back on a work item, and Phase 1's first live test created every dependency
 * backwards. These tests pin down both halves:
 *
 *  1. Creation: `blocksLinkRequest` puts the blocker in `inwardIssue`.
 *  2. Read-back: `blockingKeys` treats an `inwardIssue` entry on a work item
 *     as "this work item is blocked by inwardIssue".
 *
 * `FakeJiraLinks` copies the behaviour seen on the live site: a create request
 * gives its `inwardIssue` the outward description ("blocks"). Running the old
 * payload through it reproduces the exact live error, so the regression test
 * proves the fake matches reality, not just our assumptions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blocksLinkRequest, blockingKeys, compareDependencies } from '../src/turnaround/model.js';
import { NARROWBODY_TEMPLATE } from '../src/turnaround/template.js';

const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };

/** A tiny in-memory stand-in for Jira issue links. */
class FakeJiraLinks {
  constructor() {
    this.links = []; // each: { blocker, blocked, typeName }
  }

  /** Mimics POST /issueLink: the request's inwardIssue "blocks" its outwardIssue. */
  create(body) {
    this.links.push({ typeName: body.type.name, blocker: body.inwardIssue.key, blocked: body.outwardIssue.key });
  }

  /** Mimics GET /issue/{key}?fields=issuelinks for one work item. */
  issue(key) {
    const issuelinks = [];
    for (const link of this.links) {
      const type = { ...BLOCKS, name: link.typeName };
      // On the blocked work item: "is blocked by <blocker>", shown via inwardIssue.
      if (link.blocked === key) issuelinks.push({ type, inwardIssue: { key: link.blocker } });
      // On the blocker work item: "blocks <blocked>", shown via outwardIssue.
      if (link.blocker === key) issuelinks.push({ type, outwardIssue: { key: link.blocked } });
    }
    return { key, fields: { issuelinks } };
  }
}

// The template's 12 tasks as created in Jira: CHK -> TURN-3 ... PSH -> TURN-14,
// matching the keys from the failed live attempt.
const createdTasks = NARROWBODY_TEMPLATE.tasks.map((task, index) => ({ code: task.code, key: `TURN-${index + 3}` }));
const keyByCode = new Map(createdTasks.map((task) => [task.code, task.key]));

/** Creates every template dependency with the given body builder, then reads it back. */
function createAndVerify(buildBody) {
  const jira = new FakeJiraLinks();
  for (const task of NARROWBODY_TEMPLATE.tasks) {
    for (const predecessor of task.predecessors) {
      jira.create(buildBody(keyByCode.get(predecessor), keyByCode.get(task.code)));
    }
  }
  const memberKeys = new Set(createdTasks.map((task) => task.key));
  const predecessorKeysByKey = new Map(createdTasks.map((task) => [task.key, blockingKeys(jira.issue(task.key), 'Blocks', memberKeys)]));
  return { jira, check: compareDependencies(createdTasks, predecessorKeysByKey, NARROWBODY_TEMPLATE) };
}

test('link creation: the blocker goes in inwardIssue, the blocked work item in outwardIssue', () => {
  assert.deepEqual(blocksLinkRequest('Blocks', 'TURN-3', 'TURN-4'), {
    type: { name: 'Blocks' },
    inwardIssue: { key: 'TURN-3' },
    outwardIssue: { key: 'TURN-4' },
  });
});

test('read-back: "is blocked by" (inwardIssue) entries are predecessors, "blocks" (outwardIssue) entries are not', () => {
  // BRG as Jira returns it: blocked by CHK, and it blocks DEB.
  const brg = {
    key: 'TURN-4',
    fields: {
      issuelinks: [
        { type: BLOCKS, inwardIssue: { key: 'TURN-3' } },
        { type: BLOCKS, outwardIssue: { key: 'TURN-5' } },
      ],
    },
  };
  assert.deepEqual(blockingKeys(brg, 'Blocks'), ['TURN-3']);

  // CHK as Jira returns it: it only blocks others, so it has no predecessors.
  const chk = {
    key: 'TURN-3',
    fields: { issuelinks: ['TURN-4', 'TURN-6', 'TURN-7'].map((key) => ({ type: BLOCKS, outwardIssue: { key } })) },
  };
  assert.deepEqual(blockingKeys(chk, 'Blocks'), []);
});

test('round trip: one link reads back as "blocker blocks blocked" on both work items', () => {
  const jira = new FakeJiraLinks();
  jira.create(blocksLinkRequest('Blocks', 'TURN-3', 'TURN-4')); // CHK blocks BRG
  assert.deepEqual(blockingKeys(jira.issue('TURN-4'), 'Blocks'), ['TURN-3']);
  assert.deepEqual(blockingKeys(jira.issue('TURN-3'), 'Blocks'), []);
  assert.deepEqual(jira.issue('TURN-3').fields.issuelinks[0].outwardIssue, { key: 'TURN-4' });
});

test('round trip: the full narrowbody template passes the strict dependency check', () => {
  const { jira, check } = createAndVerify((blocker, blocked) => blocksLinkRequest('Blocks', blocker, blocked));
  assert.deepEqual(check.mismatches, []);
  assert.equal(check.ok, true);
  assert.equal(check.expected, 15);
  assert.equal(check.found, 15);

  // Spot checks against the plan: CHK has no blockers; BOA waits for FUE, CAT and CLN.
  assert.deepEqual(blockingKeys(jira.issue(keyByCode.get('CHK')), 'Blocks'), []);
  const boaBlockers = blockingKeys(jira.issue(keyByCode.get('BOA')), 'Blocks').sort();
  assert.deepEqual(boaBlockers, ['FUE', 'CAT', 'CLN'].map((code) => keyByCode.get(code)).sort());
});

test('regression: the old payload reproduces the live failure and is rejected', () => {
  // Phase 1's first build sent { outwardIssue: predecessor, inwardIssue: task }.
  const { check } = createAndVerify((blocker, blocked) => ({
    type: { name: 'Blocks' },
    outwardIssue: { key: blocker },
    inwardIssue: { key: blocked },
  }));
  assert.equal(check.ok, false);
  // The same first three mismatches the live site showed on TURN-3..TURN-5.
  assert.deepEqual(check.mismatches.slice(0, 3), [
    'CHK (TURN-3): expected blocked by [], Jira shows [BRG, UNL, WAT]',
    'BRG (TURN-4): expected blocked by [CHK], Jira shows [DEB]',
    'DEB (TURN-5): expected blocked by [BRG], Jira shows [CAT, CLN, FUE]',
  ]);
});
