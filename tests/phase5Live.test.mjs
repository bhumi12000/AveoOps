/**
 * Phase 5: the operations overview end to end, on the same in-memory site as
 * tests/phase3Live.test.mjs and tests/phase4Live.test.mjs (TURN-28, AI505).
 * The point: the page's overview and the Rovo agent's at-risk answer come
 * from one rule, so they can never disagree about the same turnarounds.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { app } from './helpers/forgeRuntime.mjs';
import { FakeSite, MINUTE, TURNAROUND } from './helpers/fakeJiraSite.mjs';

const ON_BLOCK = Date.parse('2026-12-11T10:00:00Z');

function newSite(t) {
  t.mock.timers.enable({ apis: ['Date'], now: ON_BLOCK - 5 * MINUTE });
  const site = new FakeSite({ timers: t.mock.timers, now: ON_BLOCK - 5 * MINUTE });
  t.after(() => site.dispose());
  site.seedTurnaround({ onBlockMs: ON_BLOCK });
  return site;
}

const at = (site, minutes) => site.setTime(ON_BLOCK + minutes * MINUTE);

async function onTimeToTen(site, turnaround) {
  at(site, 0);
  await site.start('CHK', undefined, turnaround);
  at(site, 2);
  await site.complete('CHK', turnaround);
  for (const code of ['BRG', 'UNL', 'WAT']) await site.start(code, undefined, turnaround);
  at(site, 4);
  await site.complete('BRG', turnaround);
  await site.start('DEB', undefined, turnaround);
  at(site, 10);
  await site.complete('DEB', turnaround);
  await site.start('FUE', undefined, turnaround);
  await site.start('CLN', undefined, turnaround);
  await site.runQueue();
}

test('overview: the list carries per-turnaround groups and counts, and the agent names exactly the same at-risk turnarounds', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  await site.reportDelay('CAT', 12); // TURN-28: +9, escalated
  await site.runQueue();

  const trending = site.seedAdditionalTurnaround({ onBlockMs: ON_BLOCK, flightNumber: 'AI602', registration: 'VT-DEF', stand: '9' });
  await onTimeToTen(site, trending);
  await site.reportDelay('CAT', 7, 'EQUIPMENT', null, trending); // +4: trending late
  await site.runQueue();

  const onTime = site.seedAdditionalTurnaround({ onBlockMs: ON_BLOCK, flightNumber: 'AI700', registration: 'VT-GHI', stand: '4' });
  await onTimeToTen(site, onTime); // on plan

  const { items, overview } = await app.service.listTurnarounds();
  const groupOf = Object.fromEntries(items.map((item) => [item.key, item.overviewGroup]));
  assert.equal(groupOf[TURNAROUND], 'escalated');
  assert.equal(groupOf[trending.key], 'trendingLate');
  assert.equal(groupOf[onTime.key], 'onTime');
  assert.deepEqual(overview, { active: 3, escalated: 1, trendingLate: 1, onTime: 1, noForecast: 0 });

  const answer = await app.rovoAtRisk.handler();
  assert.match(answer, new RegExp(TURNAROUND));
  assert.match(answer, new RegExp(trending.key));
  assert.doesNotMatch(answer, new RegExp(onTime.key), 'on time is not at risk, on the page or in the agent');
});

test('overview: hours after the turnarounds, nothing is active, and the agent says nothing is at risk', async (t) => {
  const site = newSite(t);
  await onTimeToTen(site);
  await site.reportDelay('CAT', 12);
  await site.runQueue();
  at(site, 40 + 3 * 60 + 1); // past the active window
  const { overview } = await app.service.listTurnarounds();
  assert.equal(overview.active, 0);
  assert.match(await app.rovoAtRisk.handler(), /nothing at risk/i);
});
