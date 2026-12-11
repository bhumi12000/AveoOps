/**
 * Phase 3, M1: what AveoOps writes in Jira (src/escalation/text.js).
 * Plain-text ADF (no markup injection, no empty text nodes), UTC times,
 * the 255-character summary limit, and the proof property.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  escalationSummary,
  escalationDescription,
  escalationProperty,
  commentBody,
  commentProperty,
  describeCause,
  formatDelay,
  formatUtc,
} from '../src/escalation/text.js';

const view = {
  key: 'TURN-15',
  flightNumber: 'AI504',
  aircraft: { registration: 'VT-ABC' },
  stand: '12',
  scheduledOffBlock: '2026-12-11T10:40:00.000Z',
  forecast: { predictedOffBlock: '2026-12-11T10:49:00.000Z', delayMin: 9, criticalPath: ['CAT', 'BOA', 'DOC', 'PSH'] },
};
const cause = {
  taskKey: 'TURN-22',
  code: 'CAT',
  name: 'Catering',
  kind: 'delayReported',
  delay: { reasonLabel: 'Equipment not available', minutes: 12, reportedByName: 'Alex Kim', note: 'Truck at stand 9' },
};

/** All text of an ADF document, joined. */
const plain = (adf) => adf.content.map((p) => p.content.map((node) => node.text ?? '').join('')).join('\n');

/** Every node is a paragraph of non-empty text nodes; marks are only "strong". */
function assertPlainAdf(adf) {
  assert.equal(adf.type, 'doc');
  assert.equal(adf.version, 1);
  for (const p of adf.content) {
    assert.equal(p.type, 'paragraph');
    assert.ok(p.content.length > 0, 'no empty paragraphs');
    for (const node of p.content) {
      assert.equal(node.type, 'text');
      assert.ok(node.text.length > 0, 'no empty text nodes');
      for (const mark of node.marks ?? []) assert.equal(mark.type, 'strong');
    }
  }
}

test('formatting: UTC times and delays', () => {
  assert.equal(formatUtc('2026-12-11T10:49:00.000Z'), '10:49 UTC');
  assert.equal(formatUtc(null), 'unknown');
  assert.deepEqual([9, 0, -3, NaN].map(formatDelay), ['+9 min', 'on time', '3 min early', 'unknown']);
});

test('summary: flight, registration, delay and turnaround key; never over 255 characters', () => {
  assert.equal(escalationSummary({ view, delayMin: 9 }), 'Delay: AI504 VT-ABC, predicted off-block +9 min (TURN-15)');
  const long = escalationSummary({ view: { ...view, flightNumber: 'X'.repeat(400) }, delayMin: 9 });
  assert.equal(long.length, 255);
  assert.ok(long.endsWith('…'));
  assert.equal(escalationSummary({ view: { key: 'TURN-15' }, delayMin: 5 }), 'Delay: TURN-15, predicted off-block +5 min (TURN-15)');
});

test('description: times, cause, critical path, the rule, and the unassigned note when given', () => {
  const adf = escalationDescription({ view, delayMin: 9, cause, assigneeNote: 'Not assigned: the turnaround reporter cannot be assigned in TURN.' });
  assertPlainAdf(adf);
  const text = plain(adf);
  for (const expected of ['10:40 UTC', '10:49 UTC', '+9 min', 'stand 12', 'Catering (CAT): delay reported, Equipment not available, 12 min, reported by Alex Kim. Note: Truck at stand 9', 'CAT → BOA → DOC → PSH', 'TURN-15', 'reaches 5 min', 'another 5 min', 'AveoOps never closes it', 'Not assigned']) {
    assert.ok(text.includes(expected), `missing: ${expected}`);
  }
  assert.ok(!plain(escalationDescription({ view, delayMin: 9, cause: null })).includes('Assignee'));
});

test('crew text is never markup: a note with ADF-looking or markdown content stays literal', () => {
  const sneaky = { ...cause, delay: { ...cause.delay, note: '*bold* [link](https://x) {"type":"mention"}' } };
  const adf = escalationDescription({ view, delayMin: 9, cause: sneaky });
  assertPlainAdf(adf);
  assert.ok(plain(adf).includes('*bold* [link](https://x) {"type":"mention"}'));
  assert.ok(!JSON.stringify(adf).includes('"type":"mention","attrs"'));
});

test('cause sentences for each kind, and when there is no single cause', () => {
  assert.equal(describeCause({ code: 'FUE', name: 'Refuelling', kind: 'overrunning' }), 'Refuelling (FUE): running longer than planned');
  assert.equal(
    describeCause({ code: 'BOA', name: 'Boarding', kind: 'lateStart', plannedStart: '2026-12-11T10:30:00Z' }),
    'Boarding (BOA): not started on time (planned 10:30 UTC)',
  );
  assert.match(describeCause(null), /No single task is late/);
  assert.equal(
    describeCause({ code: 'CAT', name: 'Catering', kind: 'delayReported', delay: { minutes: 8 } }),
    'Catering (CAT): delay reported, reason not given, 8 min',
  );
});

test('comments: one body per kind, each plain ADF with its key facts', () => {
  const opened = commentBody({ kind: 'turnaroundComment', view, delayMin: 9, cause, escalationKey: 'TURN-30' });
  const worse = commentBody({ kind: 'worse', view, delayMin: 15, cause, previousLevel: 10 });
  const within = commentBody({ kind: 'within', view, delayMin: 3, cause });
  const again = commentBody({ kind: 'crossedAgain', view, delayMin: 7, cause });
  for (const adf of [opened, worse, within, again]) assertPlainAdf(adf);
  assert.match(plain(opened), /TURN-30 was opened for AI504 VT-ABC/);
  assert.match(plain(worse), /now \+15 min \(last reported at \+10 min\)/);
  assert.match(plain(within), /back within threshold.*\+3 min, under 5 min.*stays open/s);
  assert.doesNotMatch(plain(within), /Cause:/, 'no cause when recovered');
  assert.match(plain(again), /back over the threshold.*\+7 min again/s);
  assert.throws(() => commentBody({ kind: 'bogus', view, delayMin: 1, cause }), /Unknown/);
});

test('properties: the proof carries the effect id and the turnaround key', () => {
  assert.deepEqual(commentProperty({ effectId: 'TURN-15/e1/within/1', turnaroundKey: 'TURN-15' }), { effectId: 'TURN-15/e1/within/1', turnaroundKey: 'TURN-15' });
  assert.deepEqual(
    escalationProperty({ effectId: 'TURN-15/e1/open', view, episode: 1, openedAt: '2026-12-11T10:31:00.000Z', delayMinAtOpen: 9, level: 5, cause }),
    {
      effectId: 'TURN-15/e1/open',
      turnaroundKey: 'TURN-15',
      episode: 1,
      openedAt: '2026-12-11T10:31:00.000Z',
      thresholdMin: 5,
      delayMinAtOpen: 9,
      level: 5,
      cause: { taskKey: 'TURN-22', code: 'CAT', kind: 'delayReported' },
    },
  );
});
