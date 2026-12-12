/**
 * Resolvers for the Turnarounds tab (Phase 1).
 *
 * Each resolver returns `{ ok: true, data }` or `{ ok: false, error, details }`
 * instead of throwing. When a resolver throws, the browser only receives a
 * generic "There was an error invoking the function", so expected problems
 * (a missing setup step, a field Jira rejected) would be hidden from the user.
 */
import { createTurnaround, getSetup, getTurnaround, getTurnaroundRevision, getTurnaroundWhatIf, listTurnarounds } from '../turnaround/service';
import { completeTask, getTaskActionOptions, getTaskContext, reportDelay, startTask } from '../turnaround/taskActions';
import { listAircraft } from '../turnaround/assetsAircraft';
import { selectTemplate } from '../turnaround/template';
import { getHelpTeamOptions, setHelpTeam, whoCanHelp } from '../help/whoCanHelp';
import { explainNoHelpers } from '../help/helpText.js';

/**
 * Wraps a resolver function in the `{ ok, data | error }` envelope.
 *
 * @param {(request: {payload: any, context: any}) => Promise<any>} fn
 */
function respond(fn) {
  return async (request) => {
    try {
      return { ok: true, data: await fn(request) };
    } catch (error) {
      if (error.userFacing) return { ok: false, error: error.message, details: error.details ?? {} };
      // Unexpected: a bug, not something the user can fix. Log everything
      // (visible with `forge logs`), but show a plain sentence: internal text
      // such as "Cannot read properties of undefined" means nothing to a crew lead.
      const reference = new Date().toISOString();
      console.error(`Unexpected resolver error (reference ${reference})`, error);
      return {
        ok: false,
        error: `Something went wrong in AveoOps. Try again; if it keeps happening, give your Jira admin this reference: ${reference}.`,
        details: { unexpected: true, reference },
      };
    }
  };
}

/**
 * Adds the turnaround resolvers to the page's resolver.
 *
 * @param {import('@forge/resolver').default} resolver
 */
export function registerTurnaroundResolvers(resolver) {
  /** Is the TURN project ready? Lists problems and how tasks will be attached. */
  resolver.define('getTurnaroundSetup', respond(() => getSetup()));

  /**
   * Aircraft from the AveoOps Airport Assets schema, for the create form. Each
   * one carries the task template it would get, so the form can suggest the
   * off-block time from the template's standard turnaround length.
   */
  resolver.define(
    'listAircraft',
    respond(async () => {
      const result = await listAircraft();
      const aircraft = result.aircraft.map((item) => {
        const { template, matched } = selectTemplate(item.aircraftType);
        return {
          ...item,
          template: {
            id: template.id,
            name: template.name,
            standardTurnaroundMin: template.standardTurnaroundMin,
            taskCount: template.tasks.length,
            matched,
          },
        };
      });
      return { ...result, aircraft };
    }),
  );

  /** Most recent turnarounds with their cached forecasts. */
  resolver.define('listTurnarounds', respond(() => listTurnarounds()));

  /** One turnaround with its tasks and live forecast. Payload: { key }. */
  resolver.define('getTurnaround', respond(({ payload }) => getTurnaround(payload?.key)));

  /**
   * What-if delay simulation for one turnaround. Payload: { key, simulateAt }
   * with simulateAt an ISO 8601 time from now up to 24 hours ahead.
   * Read-only: reads Jira, writes nothing to Jira, KVS or the forecast cache.
   */
  resolver.define('simulateTurnaround', respond(({ payload }) => getTurnaroundWhatIf(payload?.key, payload?.simulateAt)));

  /**
   * Creates a turnaround. Payload: { aircraftObjectId, flightNumber, stand,
   * scheduledOnBlock, scheduledOffBlock } with times as ISO 8601 strings.
   */
  resolver.define('createTurnaround', respond(({ payload, context }) => createTurnaround(payload ?? {}, context)));

  // --- Phase 2: crew task actions and live updates ---------------------------------------
  // The user's identity always comes from `context` (set by Forge), never from the payload.

  /** Payload: { turnaroundKey, taskKey, requestId, startOffsetMin: 0|2|5|10, confirmOutOfSequence? }. */
  resolver.define('startTask', respond(({ payload, context }) => startTask(payload ?? {}, context)));

  /** Payload: { turnaroundKey, taskKey, requestId }. Always recorded at server time. */
  resolver.define('completeTask', respond(({ payload, context }) => completeTask(payload ?? {}, context)));

  /** Payload: { turnaroundKey, taskKey, requestId, reasonCode, minutes, note? }. Adds one Jira comment. */
  resolver.define('reportDelay', respond(({ payload, context }) => reportDelay(payload ?? {}, context)));

  /** The fixed choices for the action forms: start offsets, delay reasons, limits. */
  resolver.define('getTaskActionOptions', respond(() => getTaskActionOptions()));

  /**
   * The turnaround's change token, for polling. Payload: { key }. Reads Forge
   * storage only (no Jira call), so open pages can ask every few seconds.
   */
  resolver.define('getTurnaroundRevision', respond(async ({ payload }) => ({ rev: await getTurnaroundRevision(payload?.key) })));

  // --- Bonus feature: "Who can help?" (Teamwork Graph) --------------------------------------

  /** Payload: { key }. `message` is set when there is nobody to suggest, and says why. */
  resolver.define(
    'whoCanHelp',
    respond(async ({ payload }) => {
      const answer = await whoCanHelp(payload?.key);
      return { ...answer, message: explainNoHelpers(answer) };
    }),
  );

  /** The teams a TURN project admin can choose from. */
  resolver.define('getHelpTeamOptions', respond(({ context }) => getHelpTeamOptions(context.accountId)));

  /** Payload: { teamId }. TURN project admins only; checked on the server. */
  resolver.define('setHelpTeam', respond(({ payload, context }) => setHelpTeam(payload?.teamId, context.accountId)));

  /** The ramp-team panel on a Jira work item. Payload: { taskKey }. */
  // The panel passes the key; the module context (context.extension.issue) is the fallback.
  resolver.define('getTaskContext', respond(({ payload, context }) => getTaskContext(payload?.taskKey ?? context?.extension?.issue?.key)));
}
