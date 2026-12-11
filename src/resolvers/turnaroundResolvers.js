/**
 * Resolvers for the Turnarounds tab (Phase 1).
 *
 * Each resolver returns `{ ok: true, data }` or `{ ok: false, error, details }`
 * instead of throwing. When a resolver throws, the browser only receives a
 * generic "There was an error invoking the function", so expected problems
 * (a missing setup step, a field Jira rejected) would be hidden from the user.
 */
import { createTurnaround, getSetup, getTurnaround, getTurnaroundWhatIf, listTurnarounds } from '../turnaround/service';
import { listAircraft } from '../turnaround/assetsAircraft';
import { selectTemplate } from '../turnaround/template';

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
      // Unexpected: log it (visible with `forge logs`) and still give the UI something readable.
      console.error('Unexpected resolver error', error);
      return { ok: false, error: `Unexpected error: ${error.message}`, details: {} };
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
}
