/**
 * Phase 4: `matchTurnaround` (src/rovo/lookup.js), which every Rovo action
 * uses to find the turnaround a user meant, from `listTurnarounds()`'s
 * output and a free-text query.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchTurnaround, describeTurnaround } from '../src/rovo/lookup.js';

const items = [
  { key: 'TURN-28', flightNumber: 'AI505', registration: 'VT-ABC', stand: '12' },
  { key: 'TURN-50', flightNumber: 'AI550', registration: 'VT-XYZ', stand: '7' },
];

test('an exact key matches, any case, with or without the dash', () => {
  for (const query of ['TURN-28', 'turn-28', 'turn28', 'Turn28', '  TURN-28  ']) {
    assert.deepEqual(matchTurnaround(items, query), { outcome: 'found', item: items[0] }, query);
  }
});

test('an exact flight number or registration matches outright, even when it is also a substring of another', () => {
  assert.deepEqual(matchTurnaround(items, 'AI505'), { outcome: 'found', item: items[0] });
  assert.deepEqual(matchTurnaround(items, 'ai505'), { outcome: 'found', item: items[0] });
  assert.deepEqual(matchTurnaround(items, 'vt-abc'), { outcome: 'found', item: items[0] });
  // "AI50" is a substring of both AI505 and AI550, but "AI505" itself is an
  // exact match for the first and must never be called ambiguous.
  assert.deepEqual(matchTurnaround(items, 'AI505'), { outcome: 'found', item: items[0] });
});

test('a substring with one match is found; a substring matching several is ambiguous', () => {
  assert.deepEqual(matchTurnaround(items, 'ABC'), { outcome: 'found', item: items[0] });
  assert.deepEqual(matchTurnaround(items, 'AI5'), { outcome: 'ambiguous', candidates: items });
});

test('nothing matches, or the query is empty, or there are no turnarounds at all', () => {
  assert.deepEqual(matchTurnaround(items, 'BA999'), { outcome: 'notFound' });
  assert.deepEqual(matchTurnaround(items, ''), { outcome: 'notFound' });
  assert.deepEqual(matchTurnaround(items, '   '), { outcome: 'notFound' });
  assert.deepEqual(matchTurnaround([], 'AI505'), { outcome: 'empty' });
});

test('a turnaround with no flight number or registration (not fully set up) is never matched by a substring, and never crashes', () => {
  const partial = [...items, { key: 'TURN-61', flightNumber: null, registration: null }];
  assert.deepEqual(matchTurnaround(partial, 'AI505'), { outcome: 'found', item: items[0] });
  assert.deepEqual(matchTurnaround(partial, 'TURN-61'), { outcome: 'found', item: partial[2] });
});

test('describeTurnaround: a short one-line label with whatever fields are known', () => {
  assert.equal(describeTurnaround(items[0]), 'TURN-28 · AI505 · VT-ABC · stand 12');
  assert.equal(describeTurnaround({ key: 'TURN-61' }), 'TURN-61');
});
