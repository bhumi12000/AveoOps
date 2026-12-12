/**
 * Phase 5: the operations overview rule (src/turnaround/overview.js), shared
 * by the Turnarounds list and the Rovo "At-risk departures" action.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overviewGroup, summarizeOverview, TRENDING_LATE_MIN } from '../src/turnaround/overview.js';

const NOW = Date.parse('2026-12-11T10:20:00Z');
const MIN = 60 * 1000;
const iso = (minutes) => new Date(NOW + minutes * MIN).toISOString();

/** Active now: on-block 20 min ago, off-block in 20 min. */
const item = (extra = {}) => ({ scheduledOnBlock: iso(-20), scheduledOffBlock: iso(20), forecast: null, escalation: null, ...extra });
const forecast = (delayMin, state = 'inProgress') => ({ delayMin, state, predictedOffBlock: iso(20 + delayMin), criticalPath: [] });

test('escalated wins over the delay; at 3 min or more is trending late; under 3 is on time', () => {
  assert.equal(TRENDING_LATE_MIN, 3);
  assert.equal(overviewGroup(item({ forecast: forecast(1), escalation: { escalated: true } }), NOW), 'escalated', 'back within but still open counts');
  assert.equal(overviewGroup(item({ forecast: forecast(3) }), NOW), 'trendingLate');
  assert.equal(overviewGroup(item({ forecast: forecast(4.9) }), NOW), 'trendingLate');
  assert.equal(overviewGroup(item({ forecast: forecast(2.9) }), NOW), 'onTime');
  assert.equal(overviewGroup(item({ forecast: forecast(-4) }), NOW), 'onTime', 'early is on time');
});

test('no cached forecast yet is its own group, not "on time"', () => {
  assert.equal(overviewGroup(item(), NOW), 'noForecast');
});

test('outside the sweep window, or completed, is inactive, however late or escalated it looks', () => {
  const old = item({ scheduledOnBlock: iso(-300), scheduledOffBlock: iso(-260), forecast: forecast(90), escalation: { escalated: true } });
  assert.equal(overviewGroup(old, NOW), 'inactive', 'more than 3 h past off-block');
  const future = item({ scheduledOnBlock: iso(45), scheduledOffBlock: iso(85) });
  assert.equal(overviewGroup(future, NOW), 'inactive', 'more than 30 min before on-block');
  assert.equal(overviewGroup(item({ forecast: forecast(12, 'completed') }), NOW), 'inactive', 'completed');
  assert.equal(overviewGroup(item({ scheduledOnBlock: iso(30), scheduledOffBlock: iso(70) }), NOW), 'noForecast', '30 min before on-block is already active');
});

test('summarizeOverview counts only active turnarounds, each in exactly one group', () => {
  const items = [
    item({ forecast: forecast(9), escalation: { escalated: true } }),
    item({ forecast: forecast(4) }),
    item({ forecast: forecast(0) }),
    item({ forecast: forecast(-2) }),
    item(),
    item({ scheduledOnBlock: iso(-300), scheduledOffBlock: iso(-260), forecast: forecast(50) }),
  ];
  assert.deepEqual(summarizeOverview(items, NOW), { active: 5, escalated: 1, trendingLate: 1, onTime: 2, noForecast: 1 });
  assert.deepEqual(summarizeOverview([], NOW), { active: 0, escalated: 0, trendingLate: 0, onTime: 0, noForecast: 0 });
});
