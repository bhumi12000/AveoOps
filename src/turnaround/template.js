/**
 * Turnaround task templates.
 *
 * A template is the standard list of ground tasks for one family of aircraft:
 * each task's name, responsible team, planned duration in minutes, and the
 * tasks that must finish before it can start (its predecessors). When a
 * turnaround is created, every template task becomes a "Turnaround Task" work
 * item and every predecessor becomes a Jira "Blocks" link.
 *
 * The durations below are ILLUSTRATIVE, built to fit a typical 40-minute
 * A320-family turnaround. Real ground handlers use their own standard ground
 * times; changing them here (or, later, in Forge storage) is all it takes.
 *
 * Pure module (no Forge imports) so it can be unit tested.
 */
import { topologicalOrder, computeSchedule } from '../engine/schedule.js';

/** Narrowbody (A319/A320/A321, B737 family) turnaround, about 12 tasks. */
export const NARROWBODY_TEMPLATE = {
  id: 'narrowbody-v1',
  name: 'Narrowbody turnaround (A320 / B737 family)',
  /** Scheduled on-block to off-block, used to suggest the off-block time. */
  standardTurnaroundMin: 40,
  /** Aircraft type text that selects this template (checked case-insensitively). */
  appliesTo: [/a3(19|20|21)/i, /a32n/i, /b?737/i, /narrow/i],
  tasks: [
    { code: 'CHK', name: 'Chocks on and ground power connected', team: 'Ramp', durationMin: 2, predecessors: [] },
    { code: 'BRG', name: 'Passenger bridge or stairs positioned', team: 'Ramp', durationMin: 2, predecessors: ['CHK'] },
    { code: 'DEB', name: 'Deboarding', team: 'Passenger services', durationMin: 6, predecessors: ['BRG'] },
    { code: 'UNL', name: 'Baggage and cargo unloading', team: 'Baggage', durationMin: 9, predecessors: ['CHK'] },
    { code: 'WAT', name: 'Potable water and lavatory service', team: 'Ramp services', durationMin: 8, predecessors: ['CHK'] },
    { code: 'FUE', name: 'Refuelling', team: 'Fuel', durationMin: 10, predecessors: ['DEB'] },
    { code: 'CAT', name: 'Catering', team: 'Catering', durationMin: 9, predecessors: ['DEB'] },
    { code: 'CLN', name: 'Cabin cleaning', team: 'Cleaning', durationMin: 9, predecessors: ['DEB'] },
    { code: 'LOD', name: 'Baggage and cargo loading', team: 'Baggage', durationMin: 11, predecessors: ['UNL'] },
    { code: 'BOA', name: 'Boarding', team: 'Passenger services', durationMin: 12, predecessors: ['FUE', 'CAT', 'CLN'] },
    { code: 'DOC', name: 'Load sheet and final paperwork', team: 'Load control', durationMin: 3, predecessors: ['LOD', 'BOA'] },
    { code: 'PSH', name: 'Doors closed and pushback', team: 'Ramp', durationMin: 3, predecessors: ['DOC', 'WAT'] },
  ],
};

/** Every template AveoOps knows, most specific first. */
export const TEMPLATES = [NARROWBODY_TEMPLATE];

/**
 * Picks the template for an aircraft type such as "A320neo" or "B737-800".
 *
 * Phase 1 ships one template, so an unknown type still gets it; `matched`
 * tells the UI whether the choice was made by type or by default.
 *
 * @param {string|null|undefined} aircraftType
 * @returns {{ template: typeof NARROWBODY_TEMPLATE, matched: boolean }}
 */
export function selectTemplate(aircraftType) {
  const text = aircraftType ?? '';
  const match = TEMPLATES.find((template) => template.appliesTo.some((pattern) => pattern.test(text)));
  return { template: match ?? NARROWBODY_TEMPLATE, matched: Boolean(match) };
}

/**
 * Checks a template for mistakes: duplicate codes, unknown predecessors,
 * dependency loops or a plan that cannot finish within the standard time.
 *
 * @param {typeof NARROWBODY_TEMPLATE} template
 * @returns {string[]} Problems found; empty when the template is valid.
 */
export function validateTemplate(template) {
  const problems = [];
  const codes = template.tasks.map((task) => task.code);
  const duplicates = codes.filter((code, index) => codes.indexOf(code) !== index);
  if (duplicates.length > 0) problems.push(`Duplicate task codes: ${[...new Set(duplicates)].join(', ')}`);

  for (const task of template.tasks) {
    if (!(task.durationMin > 0)) problems.push(`${task.code}: duration must be positive`);
    for (const predecessor of task.predecessors) {
      if (!codes.includes(predecessor)) problems.push(`${task.code}: unknown predecessor ${predecessor}`);
    }
  }
  if (problems.length > 0) return problems;

  try {
    topologicalOrder(template.tasks.map((task) => ({ id: task.code, predecessors: task.predecessors })));
  } catch (error) {
    return [error.message];
  }

  // The plan itself must fit in the standard turnaround time.
  const plan = computeSchedule({
    startAt: 0,
    deadline: template.standardTurnaroundMin * 60 * 1000,
    tasks: template.tasks.map((task) => ({ id: task.code, durationMin: task.durationMin, predecessors: task.predecessors })),
  });
  if (plan.delayMin > 0) problems.push(`Planned tasks need ${plan.delayMin} min more than the standard ${template.standardTurnaroundMin} min`);

  return problems;
}
