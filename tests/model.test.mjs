/**
 * Unit tests for the turnaround data model (src/turnaround/model.js), the task
 * template (src/turnaround/template.js) and the Assets schema matcher.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateCreateInput,
  mapAircraft,
  blockingKeys,
  compareDependencies,
  engineTasksFromIssues,
  taskStateFromStatusCategory,
  turnaroundState,
  turnaroundSummary,
  formatUtc,
} from '../src/turnaround/model.js';
import { NARROWBODY_TEMPLATE, selectTemplate, validateTemplate } from '../src/turnaround/template.js';
import { isAveoOpsSchema } from '../src/lib/assetsSchema.js';

const validInput = {
  aircraftObjectId: '101',
  flightNumber: ' ai 504 ',
  stand: 'b4',
  scheduledOnBlock: '2026-12-11T10:00:00Z',
  scheduledOffBlock: '2026-12-11T10:40:00Z',
};

test('create input: normalises flight number and stand, keeps ISO times', () => {
  const { errors, value } = validateCreateInput(validInput);
  assert.deepEqual(errors, {});
  assert.equal(value.flightNumber, 'AI504');
  assert.equal(value.stand, 'B4');
  assert.equal(value.scheduledOnBlock, '2026-12-11T10:00:00.000Z');
});

test('create input: reports each invalid field', () => {
  const { errors } = validateCreateInput({
    aircraftObjectId: '',
    flightNumber: 'X',
    stand: '!!',
    scheduledOnBlock: '2026-12-11T10:00:00Z',
    scheduledOffBlock: '2026-12-11T10:05:00Z',
  });
  assert.deepEqual(Object.keys(errors).sort(), ['aircraftObjectId', 'flightNumber', 'scheduledOffBlock', 'stand']);
  assert.match(validateCreateInput({ ...validInput, scheduledOffBlock: '2026-12-12T10:00:00Z' }).errors.scheduledOffBlock, /within 12 hours/);
  assert.ok(validateCreateInput({ ...validInput, scheduledOnBlock: 'soon' }).errors.scheduledOnBlock);
});

test('aircraft: maps AQL results using the separate attribute definitions', () => {
  const object = {
    id: '101', objectKey: 'AVEO-1', label: 'VT-ABC', workspaceId: 'ws', globalId: 'ws:101',
    objectType: { name: 'Aircraft', objectSchemaId: '16' },
    attributes: [
      { objectTypeAttributeId: '1', objectAttributeValues: [{ value: 'VT-ABC', displayValue: 'VT-ABC' }] },
      { objectTypeAttributeId: '2', objectAttributeValues: [{ value: 'A320neo', displayValue: 'A320neo' }] },
      { objectTypeAttributeId: '3', objectAttributeValues: [{ displayValue: 'Air India', referencedObject: { label: 'Air India' } }] },
    ],
  };
  const aircraft = mapAircraft(object, [
    { id: '1', name: 'Registration' },
    { id: '2', name: 'aircraft type' },
    { id: '3', name: 'Operator' },
  ]);
  assert.equal(aircraft.registration, 'VT-ABC');
  assert.equal(aircraft.aircraftType, 'A320neo');
  assert.equal(aircraft.operator, 'Air India');
  assert.equal(aircraft.objectSchemaId, '16');
});

test('aircraft: maps GET /object results with embedded attribute names, falls back to the label', () => {
  const aircraft = mapAircraft({
    id: 7, label: 'VT-XYZ', objectType: { name: 'Aircraft' },
    attributes: [{ objectTypeAttribute: { name: 'Model' }, objectAttributeValues: [{ value: 'B737-800' }] }],
  });
  assert.equal(aircraft.objectId, '7');
  assert.equal(aircraft.registration, 'VT-XYZ');
  assert.equal(aircraft.aircraftType, 'B737-800');
  assert.equal(aircraft.operator, null);
});

test('links: only "is blocked by" entries of the Blocks type are predecessors', () => {
  const issue = {
    key: 'TURN-5',
    fields: {
      issuelinks: [
        { type: { name: 'Blocks' }, inwardIssue: { key: 'TURN-3' } }, // TURN-5 is blocked by TURN-3
        { type: { name: 'blocks' }, inwardIssue: { key: 'TURN-4' } }, // name matched case-insensitively
        { type: { name: 'Blocks' }, outwardIssue: { key: 'TURN-9' } }, // TURN-5 blocks TURN-9: a successor
        { type: { name: 'Relates' }, inwardIssue: { key: 'TURN-1' } }, // not a dependency
        { type: { name: 'Blocks' }, inwardIssue: { key: 'OTHER-1' } }, // outside this turnaround
      ],
    },
  };
  assert.deepEqual(blockingKeys(issue, 'Blocks'), ['TURN-3', 'TURN-4', 'OTHER-1']);
  assert.deepEqual(blockingKeys(issue, 'Blocks', new Set(['TURN-3', 'TURN-4', 'TURN-5'])), ['TURN-3', 'TURN-4']);
});

test('dependency check: detects reversed or missing links', () => {
  const template = { tasks: [{ code: 'A', predecessors: [] }, { code: 'B', predecessors: ['A'] }] };
  const created = [{ code: 'A', key: 'T-1' }, { code: 'B', key: 'T-2' }];

  assert.equal(compareDependencies(created, new Map([['T-2', ['T-1']]]), template).ok, true);

  const reversed = compareDependencies(created, new Map([['T-1', ['T-2']]]), template);
  assert.equal(reversed.ok, false);
  assert.equal(reversed.mismatches.length, 2);
});

test('engine input: built from issues, skipping work items without AveoOps data', () => {
  const issues = [
    { key: 'T-1', fields: { status: { statusCategory: { key: 'done' } }, issuelinks: [] }, properties: { 'aveoops-task': { plannedDurationMin: 2 } } },
    { key: 'T-2', fields: { status: { statusCategory: { key: 'indeterminate' } }, issuelinks: [{ type: { name: 'Blocks' }, inwardIssue: { key: 'T-1' } }] }, properties: { 'aveoops-task': { plannedDurationMin: 5, actualStart: '2026-12-11T10:03:00Z' } } },
    { key: 'T-3', fields: { status: {} }, properties: {} },
  ];
  const { engineTasks, skipped } = engineTasksFromIssues(issues, 'aveoops-task', 'Blocks');
  assert.deepEqual(skipped, ['T-3']);
  assert.deepEqual(engineTasks.map((task) => [task.id, task.state, task.predecessors.join()]), [
    ['T-1', 'done', ''],
    ['T-2', 'inProgress', 'T-1'],
  ]);
});

test('statuses: Jira status categories map to task and turnaround states', () => {
  assert.equal(taskStateFromStatusCategory('new'), 'notStarted');
  assert.equal(taskStateFromStatusCategory('indeterminate'), 'inProgress');
  assert.equal(taskStateFromStatusCategory('done'), 'done');
  assert.equal(taskStateFromStatusCategory(undefined), 'notStarted');
  assert.equal(turnaroundState(['notStarted', 'notStarted']), 'planned');
  assert.equal(turnaroundState(['done', 'notStarted']), 'inProgress');
  assert.equal(turnaroundState(['done', 'done']), 'completed');
  assert.equal(turnaroundState([]), 'planned');
});

test('summaries and times are written in UTC', () => {
  assert.equal(formatUtc('2026-12-11T14:20:00Z'), '14:20 UTC, 11 Dec');
  assert.equal(
    turnaroundSummary({ flightNumber: 'AI504', aircraft: { registration: 'VT-ABC' }, stand: '12', scheduledOnBlock: '2026-12-11T14:20:00Z' }),
    'AI504 · VT-ABC · Stand 12 · 14:20 UTC, 11 Dec',
  );
});

test('template: the narrowbody template is valid and selected by aircraft type', () => {
  assert.deepEqual(validateTemplate(NARROWBODY_TEMPLATE), []);
  assert.equal(NARROWBODY_TEMPLATE.tasks.length, 12);
  assert.equal(selectTemplate('A320neo').matched, true);
  assert.equal(selectTemplate('B737-800').matched, true);
  assert.equal(selectTemplate('ATR 72').matched, false);
  assert.equal(selectTemplate(null).template.id, NARROWBODY_TEMPLATE.id);
});

test('template: validation catches loops and unknown predecessors', () => {
  const broken = {
    ...NARROWBODY_TEMPLATE,
    tasks: [
      { code: 'A', durationMin: 1, predecessors: ['B'] },
      { code: 'B', durationMin: 1, predecessors: ['A'] },
    ],
  };
  assert.match(validateTemplate(broken)[0], /loop/);
  assert.match(validateTemplate({ ...broken, tasks: [{ code: 'A', durationMin: 1, predecessors: ['Z'] }] })[0], /unknown predecessor/);
});

test('assets schema: matched by display name, key or name, ignoring case', () => {
  assert.equal(isAveoOpsSchema({ name: 'aveoops_airport', displayName: 'AveoOps Airport', objectSchemaKey: 'AVEO' }), true);
  assert.equal(isAveoOpsSchema({ name: 'x', displayName: ' aveoops airport ' }), true);
  assert.equal(isAveoOpsSchema({ name: 'a_people', displayName: 'People', objectSchemaKey: 'A_P' }), false);
});

test('view: forecast, flags and state come from the Jira work items', async () => {
  const { buildTurnaroundView } = await import('../src/turnaround/model.js');
  const onBlock = Date.parse('2026-12-11T10:00:00Z');
  const at = (minutes) => new Date(onBlock + minutes * 60000).toISOString();
  const taskIssue = (key, code, duration, plannedStart, category, blockedBy = []) => ({
    key,
    fields: {
      summary: code,
      status: { name: category, statusCategory: { key: category } },
      issuelinks: blockedBy.map((blocker) => ({ type: { name: 'Blocks' }, inwardIssue: { key: blocker } })),
    },
    properties: {
      'aveoops-task': {
        code, name: code, team: 'Ramp', plannedDurationMin: duration,
        plannedStart: at(plannedStart), plannedFinish: at(plannedStart + duration),
      },
    },
  });
  const data = {
    flightNumber: 'AI504', stand: '12', aircraft: { registration: 'VT-ABC' },
    scheduledOnBlock: at(0), scheduledOffBlock: at(20), setupComplete: true,
    tasks: [{ code: 'A', key: 'T-1' }, { code: 'B', key: 'T-2' }, { code: 'C', key: 'T-9' }],
  };

  // 12 minutes in: A (planned 0-5) is done, B (planned 5-15) has not started.
  const view = buildTurnaroundView({
    key: 'T-0',
    parentIssue: { fields: { summary: 'AI504', status: { name: 'To Do', statusCategory: { key: 'new' } } } },
    data,
    taskIssues: [taskIssue('T-1', 'A', 5, 0, 'done'), taskIssue('T-2', 'B', 10, 5, 'new', ['T-1'])],
    now: Date.parse(at(12)),
  });

  assert.equal(view.state, 'inProgress');
  assert.equal(view.forecast.predictedOffBlock, at(22)); // B can only start now (12) and takes 10
  assert.equal(view.forecast.delayMin, 2);
  assert.deepEqual(view.forecast.criticalPath, ['B']);
  const b = view.tasks.find((row) => row.code === 'B');
  assert.deepEqual(b.blockedBy, [{ key: 'T-1', code: 'A' }]);
  assert.deepEqual(b.flags, ['lateStart', 'behindPlan']);
  assert.match(view.warnings.join(' '), /T-9/); // a task that is no longer in Jira is reported
});
