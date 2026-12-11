/**
 * Live Dependency Map layout (static/.../lib/mapLayout.js), fed with real
 * turnaround views built by the backend's buildTurnaroundView from the
 * narrowbody template. On-block 10:45 UTC, off-block 11:25 UTC.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSchedule } from '../src/engine/schedule.js';
import { NARROWBODY_TEMPLATE } from '../src/turnaround/template.js';
import { buildTurnaroundView, taskProperty } from '../src/turnaround/model.js';
import { computeMapLayout, taskColour, MIN_PX_PER_MIN, ROW_HEIGHT } from '../static/turnaround-control/src/jira-global-page/lib/mapLayout.js';

const ON_BLOCK_MS = Date.parse('2026-12-11T10:45:00Z');
const MIN = 60 * 1000;
const ms = (minutes) => ON_BLOCK_MS + minutes * MIN;
const at = (minutes) => new Date(ms(minutes)).toISOString();

const template = NARROWBODY_TEMPLATE;
const keyByCode = new Map(template.tasks.map((task, index) => [task.code, `TURN-${index + 3}`]));
const plan = computeSchedule({
  startAt: at(0), deadline: at(40),
  tasks: template.tasks.map((task) => ({ id: task.code, durationMin: task.durationMin, predecessors: task.predecessors })),
});
const data = {
  flightNumber: 'AI504', stand: '12', aircraft: {}, scheduledOnBlock: at(0), scheduledOffBlock: at(40),
  plannedOffBlock: plan.predictedEnd, setupComplete: true,
  tasks: template.tasks.map((task, index) => ({ code: task.code, key: keyByCode.get(task.code), id: String(index) })),
};
const CATEGORY = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };

function view(nowMin, statuses = {}) {
  const taskIssues = template.tasks.map((task) => {
    const { category = 'new', changedAtMin = -60, ops } = statuses[task.code] ?? {};
    return {
      key: keyByCode.get(task.code),
      fields: {
        summary: task.name,
        status: { name: CATEGORY[category], statusCategory: { key: category } },
        issuelinks: task.predecessors.map((code) => ({ type: { name: 'Blocks' }, inwardIssue: { key: keyByCode.get(code) } })),
        statuscategorychangedate: at(changedAtMin),
      },
      properties: { 'aveoops-task': taskProperty({ task, plan, turnaroundKey: 'TURN-2' }), ...(ops ? { 'aveoops-task-ops': ops } : {}) },
    };
  });
  return buildTurnaroundView({ key: 'TURN-2', parentIssue: { fields: {} }, data, taskIssues, now: ms(nowMin) });
}

const AT_TEN = {
  CHK: { category: 'done', changedAtMin: 2 },
  BRG: { category: 'done', changedAtMin: 4 },
  DEB: { category: 'done', changedAtMin: 10 },
  UNL: { category: 'indeterminate', changedAtMin: 2 },
  WAT: { category: 'indeterminate', changedAtMin: 2 },
};
const CATERING_DELAY = { ops: { delays: [{ requestId: 'r', phase: 'start', reasonCode: 'EQUIPMENT', minutes: 12, reportedAt: at(10) }] } };

const bar = (layout, code) => layout.bars.find((candidate) => candidate.code === code);
const edge = (layout, from, to) => layout.edges.find((candidate) => candidate.id === `${keyByCode.get(from)}->${keyByCode.get(to)}`);

test('rows keep the baseline order, whatever the forecast does', () => {
  const before = computeMapLayout({ view: view(-5), width: 1100, nowMs: ms(-5) });
  const after = computeMapLayout({ view: view(10, { ...AT_TEN, CAT: CATERING_DELAY }), width: 1100, nowMs: ms(10) });
  assert.deepEqual(after.rows.map((row) => row.code), before.rows.map((row) => row.code));
  assert.equal(before.rows[0].code, 'CHK');
  assert.equal(before.rows.length, 12);
  assert.equal(before.height, 34 + 12 * ROW_HEIGHT + 10);
});

test('the time axis covers on-block to the forecast, plus now when it is near', () => {
  const layout = computeMapLayout({ view: view(10, { ...AT_TEN, CAT: CATERING_DELAY }), width: 1100, nowMs: ms(10) });
  assert.ok(layout.domain.startMs <= ms(0) - 5 * MIN);
  assert.ok(layout.domain.endMs >= ms(49) + 5 * MIN);
  assert.ok(layout.markers.now);
  assert.equal(layout.markers.nowOutside, null);

  const early = computeMapLayout({ view: view(-30), width: 1100, nowMs: ms(-30) });
  assert.ok(early.domain.startMs <= ms(-35), 'now 30 minutes before on-block stretches the axis');

  // Looking at it hours later: the axis is not stretched to now.
  const later = computeMapLayout({ view: view(10, AT_TEN), width: 1100, nowMs: ms(600) });
  assert.equal(later.markers.now, null);
  assert.equal(later.markers.nowOutside, 'after');
  assert.ok(later.domain.endMs < ms(120));
});

test('wide screens fit the plot; narrow ones scroll at a readable scale', () => {
  const wide = computeMapLayout({ view: view(-5), width: 1100, nowMs: ms(-5) });
  assert.equal(wide.scrollable, false);
  assert.ok(wide.width <= 1100);
  assert.ok(wide.pxPerMin > MIN_PX_PER_MIN);

  const phone = computeMapLayout({ view: view(-5), width: 375, nowMs: ms(-5) });
  assert.equal(phone.scrollable, true);
  assert.equal(phone.pxPerMin, MIN_PX_PER_MIN);
  assert.ok(phone.width > 375);
  assert.equal(phone.labelWidth, 112);
  assert.ok(phone.ticks.every((tick, index) => index === 0 || tick.x - phone.ticks[index - 1].x >= 56));
});

test('bars: done is solid, running splits at now, waiting is all forecast; ghost shows the plan', () => {
  const layout = computeMapLayout({ view: view(10, { ...AT_TEN, CAT: CATERING_DELAY }), width: 1100, nowMs: ms(10) });
  const chk = bar(layout, 'CHK');
  assert.ok(chk.actual && !chk.forecast);
  assert.equal(chk.colour, 'done');

  const unl = bar(layout, 'UNL'); // running 2-11, now 10
  const nowX = layout.markers.now.x;
  assert.ok(Math.abs(unl.actual.x + unl.actual.width - nowX) < 0.2);
  assert.ok(unl.forecast.width > 0);
  assert.equal(unl.colour, 'running');

  const cat = bar(layout, 'CAT'); // delayed to 22-31, planned 10-19
  assert.equal(cat.actual, null);
  assert.equal(cat.colour, 'late');
  assert.ok(cat.startX > cat.ghost.x, 'the forecast bar sits right of its planned position');
});

test('arrows: one per dependency; the critical chain is highlighted and moves with a delay', () => {
  const baseline = computeMapLayout({ view: view(-5), width: 1100, nowMs: ms(-5) });
  assert.equal(baseline.edges.length, 15);
  const criticalIds = baseline.edges.filter((candidate) => candidate.critical).map((candidate) => candidate.id).sort();
  const expected = [['CHK', 'BRG'], ['BRG', 'DEB'], ['DEB', 'FUE'], ['FUE', 'BOA'], ['BOA', 'DOC'], ['DOC', 'PSH']]
    .map(([from, to]) => `${keyByCode.get(from)}->${keyByCode.get(to)}`).sort();
  assert.deepEqual(criticalIds, expected);
  assert.equal(edge(baseline, 'DEB', 'CAT').driving, true, 'catering can start right after deboarding');
  assert.equal(edge(baseline, 'CAT', 'BOA').driving, false, 'catering has a minute of slack before boarding');

  const delayed = computeMapLayout({ view: view(10, { ...AT_TEN, CAT: CATERING_DELAY }), width: 1100, nowMs: ms(10) });
  assert.equal(edge(delayed, 'CAT', 'BOA').critical, true);
  assert.equal(edge(delayed, 'FUE', 'BOA').driving, false);
  assert.equal(delayed.edges.at(-1).critical, true, 'critical arrows are drawn last, on top');
});

test('arrows end at the successor bar, also when tasks overlap', () => {
  const layout = computeMapLayout({ view: view(-5), width: 1100, nowMs: ms(-5) });
  for (const candidate of layout.edges) {
    const to = layout.bars.find((item) => item.key === candidate.toKey);
    const from = layout.bars.find((item) => item.key === candidate.fromKey);
    assert.ok(candidate.path.startsWith(`M ${from.endX} ${from.centerY}`));
    assert.ok(candidate.path.endsWith(`H ${to.startX}`));
  }
  // Cleaning started early (out of sequence) overlaps deboarding: the arrow loops around.
  const overlap = computeMapLayout({
    view: view(6, { CHK: { category: 'done', changedAtMin: 2 }, BRG: { category: 'done', changedAtMin: 4 }, DEB: { category: 'indeterminate', changedAtMin: 4 }, CLN: { category: 'indeterminate', changedAtMin: 5 } }),
    width: 1100,
    nowMs: ms(6),
  });
  const loop = edge(overlap, 'DEB', 'CLN');
  assert.equal(loop.path.split(' V ').length, 3, 'two vertical segments: around, not through');
});

test('markers: scheduled and predicted off-block, with a delay band only when late', () => {
  const onTime = computeMapLayout({ view: view(-5), width: 1100, nowMs: ms(-5) });
  assert.equal(onTime.markers.predictedOffBlock.tone, 'ok');
  assert.equal(onTime.markers.delayBand, null);
  assert.ok(onTime.markers.predictedOffBlock.x < onTime.markers.scheduledOffBlock.x);

  const late = computeMapLayout({ view: view(10, { ...AT_TEN, CAT: CATERING_DELAY }), width: 1100, nowMs: ms(10) });
  assert.equal(late.markers.predictedOffBlock.tone, 'late');
  assert.deepEqual(
    { minutes: late.markers.delayBand.minutes, x1: late.markers.delayBand.x1, x2: late.markers.delayBand.x2 },
    { minutes: 9, x1: late.markers.scheduledOffBlock.x, x2: late.markers.predictedOffBlock.x },
  );
});

test('colours follow state and flags', () => {
  assert.equal(taskColour({ state: 'done', flags: ['behindPlan'] }), 'done');
  assert.equal(taskColour({ state: 'inProgress', flags: ['overrunning', 'behindPlan'] }), 'overrun');
  assert.equal(taskColour({ state: 'inProgress', flags: ['delayReported'] }), 'late');
  assert.equal(taskColour({ state: 'inProgress', flags: [] }), 'running');
  assert.equal(taskColour({ state: 'notStarted', flags: ['lateStart'] }), 'late');
  assert.equal(taskColour({ state: 'notStarted' }), 'pending');
});

test('an empty or broken view still lays out without throwing', () => {
  const layout = computeMapLayout({ view: { tasks: [] }, width: 0, nowMs: ms(0) });
  assert.equal(layout.bars.length, 0);
  assert.ok(layout.width >= 320);
});
