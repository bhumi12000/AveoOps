/**
 * Phase 0 check: can AveoOps work with Jira on this site?
 *
 * It answers four questions, all as the current user (asUser), because that is
 * how the real features will create and update turnarounds:
 *   1. Who am I, and does the Jira REST API answer at all?
 *   2. Does the TURN project exist, with the three AveoOps work item types?
 *   3. Does the "Blocks" link type exist, so tasks can depend on each other?
 *   4. Does the current user have the permissions the app will need in TURN?
 */
import { route } from '@forge/api';
import { checkedRequest, withoutData } from '../lib/productRequest';
import { TURN_PROJECT_KEY, REQUIRED_WORK_ITEM_TYPES, DEPENDENCY_LINK_TYPE } from '../config';

/** Jira permission keys the turnaround features rely on. */
const REQUIRED_PERMISSIONS = ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'LINK_ISSUES', 'ADD_COMMENTS'];

/**
 * Runs the Jira checks and returns a list of results for the UI.
 * Each result has `ok` plus a plain-language `finding`.
 */
export async function runJiraCheck() {
  const results = [];

  // 1. Basic connectivity and identity.
  const myself = await checkedRequest({
    label: 'Jira REST API reachable (current user)',
    identity: 'user',
    path: route`/rest/api/3/myself`,
  });
  results.push({
    ...withoutData(myself),
    finding: myself.ok ? `Signed in as ${myself.data?.displayName}` : 'Jira REST API did not answer as the current user',
  });

  // 2. TURN project and its work item types. GET /project/{key} lists the types by default.
  const project = await checkedRequest({
    label: `Project ${TURN_PROJECT_KEY} exists`,
    identity: 'user',
    path: route`/rest/api/3/project/${TURN_PROJECT_KEY}`,
  });
  const typeNames = (project.data?.issueTypes ?? []).map((type) => type.name);
  const missingTypes = REQUIRED_WORK_ITEM_TYPES.filter((name) => !typeNames.includes(name));
  results.push({
    ...withoutData(project),
    finding: project.ok
      ? `Found "${project.data?.name}" (${project.data?.projectTypeKey} project)`
      : `Create a Jira project with key ${TURN_PROJECT_KEY} (manual setup step)`,
  });
  results.push({
    label: 'AveoOps work item types in TURN',
    identity: 'user',
    ok: project.ok && missingTypes.length === 0,
    status: project.status,
    durationMs: 0,
    excerpt: `Types in project: ${typeNames.join(', ') || 'none'}`,
    finding:
      missingTypes.length === 0
        ? 'All required work item types are present'
        : `Missing: ${missingTypes.join(', ')}`,
  });

  // 3. Dependency link type.
  const linkTypes = await checkedRequest({
    label: `"${DEPENDENCY_LINK_TYPE}" link type exists`,
    identity: 'user',
    path: route`/rest/api/3/issueLinkType`,
  });
  const blocks = (linkTypes.data?.issueLinkTypes ?? []).find((type) => type.name === DEPENDENCY_LINK_TYPE);
  results.push({
    ...withoutData(linkTypes),
    ok: linkTypes.ok && Boolean(blocks),
    finding: blocks
      ? `Found: "${blocks.outward}" / "${blocks.inward}"`
      : `Link type "${DEPENDENCY_LINK_TYPE}" not found; issue linking may be disabled`,
  });

  // 4. Permissions of the current user in TURN (only meaningful if the project exists).
  if (project.ok) {
    const permissions = await checkedRequest({
      label: `Current user's permissions in ${TURN_PROJECT_KEY}`,
      identity: 'user',
      path: route`/rest/api/3/mypermissions?projectKey=${TURN_PROJECT_KEY}&permissions=${REQUIRED_PERMISSIONS.join(',')}`,
    });
    const granted = permissions.data?.permissions ?? {};
    const missing = REQUIRED_PERMISSIONS.filter((key) => !granted[key]?.havePermission);
    results.push({
      ...withoutData(permissions),
      ok: permissions.ok && missing.length === 0,
      finding: missing.length === 0 ? 'All required permissions granted' : `Missing: ${missing.join(', ')}`,
    });
  }

  return results;
}
