/**
 * Aircraft records from Jira Assets.
 *
 * Aircraft are Assets objects of type "Aircraft" in the "AveoOps Airport"
 * schema (created by hand; see docs/PHASE0_READINESS.md, setup step 5). A
 * turnaround stores the chosen object's id, key and registration, so the Jira
 * work item always points back at the real Assets record.
 *
 * Calls run as the current user: Assets then applies that person's Assets
 * permissions, and AQL needs no extra role grant for the app.
 */
import { route } from '@forge/api';
import { jiraRequest } from './jiraClient';
import { mapAircraft, UserFacingError } from './model';
import { isAveoOpsSchema, normalise } from '../lib/assetsSchema';
import { AIRCRAFT_OBJECT_TYPE, ASSETS_SCHEMA_NAME } from '../config';

/** Most aircraft shown in the create form. A fleet larger than this needs a search box (later phase). */
const MAX_AIRCRAFT = 100;

/** The site's Assets workspace id (needed in every Assets URL). */
async function getWorkspaceId() {
  const data = await jiraRequest({ label: 'Find the Assets workspace', path: route`/rest/servicedeskapi/assets/workspace` });
  const workspaceId = data?.values?.[0]?.workspaceId;
  if (!workspaceId) throw new UserFacingError('Jira Assets is not enabled on this site, so aircraft cannot be loaded.');
  return workspaceId;
}

/**
 * Id of the AveoOps schema, or null if it cannot be found (then aircraft from
 * any schema are accepted, and the UI says so).
 * @param {string} workspaceId
 */
async function findSchemaId(workspaceId) {
  const data = await jiraRequest({
    label: 'List Assets schemas',
    path: route`/jsm/assets/workspace/${workspaceId}/v1/objectschema/list`,
  });
  return (data?.values ?? []).find(isAveoOpsSchema)?.id ?? null;
}

/**
 * Lists the aircraft the current user can see, sorted by registration.
 *
 * @returns {Promise<{ aircraft: ReturnType<typeof mapAircraft>[], schemaFound: boolean, truncated: boolean }>}
 */
export async function listAircraft() {
  const workspaceId = await getWorkspaceId();
  const schemaId = await findSchemaId(workspaceId);

  // Paging is sent both as query parameters (as the API reference documents)
  // and in the body (community reports say only the body is honoured).
  const data = await jiraRequest({
    label: 'Search aircraft in Assets',
    method: 'POST',
    path: route`/jsm/assets/workspace/${workspaceId}/v1/object/aql?startAt=${'0'}&maxResults=${String(MAX_AIRCRAFT)}&includeAttributes=${'true'}`,
    body: { qlQuery: `objectType = "${AIRCRAFT_OBJECT_TYPE}"`, startAt: 0, maxResults: MAX_AIRCRAFT },
  });

  const objects = (data?.values ?? []).filter(
    (object) => schemaId === null || String(object.objectType?.objectSchemaId) === String(schemaId),
  );
  const aircraft = objects
    .map((object) => mapAircraft(object, data?.objectTypeAttributes ?? []))
    .sort((a, b) => (a.registration ?? '').localeCompare(b.registration ?? ''));

  return { aircraft, schemaFound: schemaId !== null, truncated: (data?.total ?? 0) > MAX_AIRCRAFT };
}

/**
 * Loads one aircraft by Assets object id and checks it really is an aircraft
 * in the AveoOps schema (the id comes from the browser, so never trust it).
 *
 * @param {string} objectId
 */
export async function getAircraft(objectId) {
  const workspaceId = await getWorkspaceId();
  const [object, schemaId] = await Promise.all([
    jiraRequest({ label: 'Read the aircraft from Assets', path: route`/jsm/assets/workspace/${workspaceId}/v1/object/${objectId}` }),
    findSchemaId(workspaceId),
  ]);

  if (normalise(object?.objectType?.name) !== normalise(AIRCRAFT_OBJECT_TYPE)) {
    throw new UserFacingError(`Assets object ${objectId} is not an ${AIRCRAFT_OBJECT_TYPE}.`);
  }
  if (schemaId !== null && String(object.objectType.objectSchemaId) !== String(schemaId)) {
    throw new UserFacingError(`Aircraft ${object.label} is not in the "${ASSETS_SCHEMA_NAME}" schema.`);
  }
  return mapAircraft(object);
}
