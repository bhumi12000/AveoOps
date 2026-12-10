/**
 * Phase 0 check: can AveoOps read Jira Assets on this site, and as whom?
 *
 * Background (see docs/PHASE0_READINESS.md):
 * - Assets REST calls go through `requestJira` with a relative path such as
 *   /jsm/assets/workspace/{workspaceId}/v1/... (no cloud ID prefix in Forge).
 * - The workspace ID comes from GET /rest/servicedeskapi/assets/workspace.
 * - Calls made as the app (asApp) only work if an Assets admin has granted the
 *   app a role on the schema; scopes alone are not enough.
 * - Community reports disagree on whether asUser or asApp works, so this check
 *   tries both identities and records what this particular site does.
 *
 * The same function runs in two places:
 * - from the readiness page resolver, where a user is present (both identities);
 * - from the queue consumer, where there is no user (app identity only). That
 *   second run tells us whether triggers and Rovo-less background work can read
 *   Assets at all.
 */
import { route } from '@forge/api';
import { checkedRequest, withoutData } from '../lib/productRequest';
import { ASSETS_SCHEMA_NAME, ASSETS_SCHEMA_KEY, AIRCRAFT_OBJECT_TYPE } from '../config';

/** Lower-cases and trims a value so comparisons ignore case and stray spaces. */
const normalise = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

/** The values that identify the AveoOps schema, already normalised. */
const SCHEMA_IDENTIFIERS = new Set([normalise(ASSETS_SCHEMA_NAME), normalise(ASSETS_SCHEMA_KEY)]);

/**
 * True when a schema from the list API is the AveoOps schema.
 *
 * The API returns three text fields per schema: `displayName` (what admins see,
 * e.g. "AveoOps Airport"), `objectSchemaKey` and `name` (which on this site holds
 * the key, e.g. "aveoops_airport"). Any of them may match either identifier.
 *
 * @param {object} schema One entry from `values` in the schema list response.
 */
function isAveoOpsSchema(schema) {
  return [schema.displayName, schema.objectSchemaKey, schema.name].some((field) =>
    SCHEMA_IDENTIFIERS.has(normalise(field)),
  );
}

/** A short "Display name (key)" label for a schema, used in findings. */
const describeSchema = (schema) =>
  `${schema.displayName ?? schema.name}${schema.objectSchemaKey ? ` (${schema.objectSchemaKey})` : ''}`;

/**
 * Looks up the site's Assets workspace ID.
 *
 * @param {'user'|'app'} identity
 */
async function lookUpWorkspace(identity) {
  const result = await checkedRequest({
    label: 'Assets workspace lookup',
    identity,
    path: route`/rest/servicedeskapi/assets/workspace`,
  });
  const workspaceId = result.data?.values?.[0]?.workspaceId ?? null;
  return {
    result: {
      ...withoutData(result),
      ok: result.ok && Boolean(workspaceId),
      finding: workspaceId
        ? `Workspace ${workspaceId}`
        : result.ok
          ? 'No Assets workspace: Assets may not be enabled on this site'
          : 'Workspace lookup failed (is Jira Service Management installed?)',
    },
    workspaceId,
  };
}

/**
 * Lists object schemas and looks for the AveoOps schema.
 *
 * @param {'user'|'app'} identity
 * @param {string} workspaceId
 */
async function findSchema(identity, workspaceId) {
  const result = await checkedRequest({
    label: `Assets schema "${ASSETS_SCHEMA_NAME}"`,
    identity,
    path: route`/jsm/assets/workspace/${workspaceId}/v1/objectschema/list`,
  });
  const schemas = result.data?.values ?? [];
  const match = schemas.find(isAveoOpsSchema);
  return {
    ...withoutData(result),
    ok: result.ok && Boolean(match),
    finding: match
      ? `Found ${describeSchema(match)}: id ${match.id}, ${match.objectCount ?? '?'} objects`
      : result.ok
        ? `Schema not visible. Visible schemas: ${schemas.map(describeSchema).join(', ') || 'none'}`
        : 'Schema list call was rejected',
  };
}

/**
 * Runs an AQL search for aircraft records.
 *
 * Paging values go in the POST body: community reports say query-string paging
 * is ignored and results silently stop at 25.
 *
 * @param {'user'|'app'} identity
 * @param {string} workspaceId
 */
async function searchAircraft(identity, workspaceId) {
  const result = await checkedRequest({
    label: `AQL search: objectType = "${AIRCRAFT_OBJECT_TYPE}"`,
    identity,
    path: route`/jsm/assets/workspace/${workspaceId}/v1/object/aql`,
    options: {
      method: 'POST',
      body: JSON.stringify({ qlQuery: `objectType = "${AIRCRAFT_OBJECT_TYPE}"`, startAt: 0, maxResults: 5 }),
    },
  });
  const objects = result.data?.values ?? [];
  return {
    ...withoutData(result),
    finding: result.ok
      ? objects.length > 0
        ? `${result.data?.total ?? objects.length} aircraft found, e.g. ${objects.map((object) => object.label).join(', ')}`
        : 'Query works but returned no aircraft (add sample objects)'
      : 'AQL search was rejected',
  };
}

/**
 * Runs the full Assets check for each requested identity.
 *
 * @param {Array<'user'|'app'>} identities Which identities to test, in order.
 * @returns {Promise<Array<object>>} One result per call made.
 */
export async function runAssetsCheck(identities) {
  const results = [];

  for (const identity of identities) {
    const { result: workspaceResult, workspaceId } = await lookUpWorkspace(identity);
    results.push(workspaceResult);

    // Without a workspace ID there is nothing more to call for this identity.
    if (!workspaceId) continue;

    results.push(await findSchema(identity, workspaceId));
    results.push(await searchAircraft(identity, workspaceId));
  }

  return results;
}
