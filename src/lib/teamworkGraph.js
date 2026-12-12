/**
 * Teamwork Graph queries: people, their teams and their assigned Jira work.
 *
 * The Teamwork Graph is Atlassian's shared map of people, teams and work. It is
 * read with GraphQL: one endpoint, and each query names exactly the fields it
 * wants back. Used by the readiness check (src/checks/teamworkGraphCheck.js) and
 * by "Who can help?" (src/help/whoCanHelp.js).
 *
 * Things to know:
 * - Forge offers it only as a signed-in user, never as the app, so background
 *   functions cannot use it. A person only gets back what they may see.
 * - If an organization admin has not approved one of the read:graph:* scopes,
 *   the answer is a *successful but empty* one, not an error.
 */
import api from '@forge/api';

/** Longest response excerpt kept (the same limit as productRequest.js). */
const MAX_EXCERPT_LENGTH = 400;

/** The most rows one page may hold; asking for more is an error. */
const PAGE_SIZE = 25;

/** The Teamwork Graph identifies a person by an ARI: this prefix plus the Jira account id. */
export const userAri = (accountId) => `ari:cloud:identity::user/${accountId}`;

/**
 * The three questions AveoOps asks. `field` is the query's top-level field,
 * which holds the rows. `... on X` means "if this row is an X, also give me
 * these fields". `$after` is the cursor of the next page (left out for the first).
 */
export const GRAPH_QUERIES = Object.freeze({
  /** Variables: { userId: ARI }. Rows: { id, displayName }. */
  userTeams: {
    field: 'atlassianUserInTeams',
    query: `
query aveoops_userTeams($userId: ID!, $after: String) {
  atlassianUserInTeams(userId: $userId, first: ${PAGE_SIZE}, after: $after) {
    edges { node { __typename ... on AtlassianTeam { id displayName } } }
    pageInfo { hasNextPage endCursor }
  }
}`,
  },
  /** Variables: { teamAri: ARI }. Rows: { id, accountId, name }. */
  teamMembers: {
    field: 'atlassianTeamMembers',
    query: `
query aveoops_teamMembers($teamAri: ID!, $after: String) {
  atlassianTeamMembers(teamAri: $teamAri, first: ${PAGE_SIZE}, after: $after) {
    edges { node { __typename ... on AtlassianUser { id accountId name } } }
    pageInfo { hasNextPage endCursor }
  }
}`,
  },
  /** Variables: { userId: ARI }. Rows: { id, key, issueType: { name }, status: { name, statusCategory: { key } } }. */
  assignedWork: {
    field: 'atlassianUserAssignedJiraWorkItems',
    query: `
query aveoops_assignedWork($userId: ID!, $after: String) {
  atlassianUserAssignedJiraWorkItems(userId: $userId, first: ${PAGE_SIZE}, after: $after) {
    edges { node { __typename ... on JiraWorkItem { id key issueType { name } status { name statusCategory { key } } } } }
    pageInfo { hasNextPage endCursor }
  }
}`,
  },
});

/**
 * Reads one page as the current user. Never throws: a failure is reported in
 * the answer, so a caller can show it or turn it into an error.
 *
 * @param {{ field: string, query: string }} graphQuery One of GRAPH_QUERIES.
 * @param {object} variables Values for the query's $variables.
 * @returns {Promise<{ ok: boolean, status: number|null, durationMs: number, excerpt: string,
 *   nodes: object[], hasMore: boolean, endCursor: string|null }>}
 */
export async function queryTeamworkGraph({ field, query }, variables) {
  const startedAt = Date.now();
  try {
    const response = await api.asUser().requestTeamworkGraph(query, variables);
    // Read as text first: an error page is not always valid JSON.
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }

    // GraphQL reports most problems in an `errors` list, with HTTP status 200.
    const errors = body?.errors ?? [];
    const connection = body?.data?.[field];
    return {
      ok: response.ok && errors.length === 0 && Boolean(connection),
      status: response.status,
      durationMs: Date.now() - startedAt,
      excerpt: (errors.length > 0 ? errors.map((error) => error.message).join(' | ') : text).slice(0, MAX_EXCERPT_LENGTH),
      nodes: (connection?.edges ?? []).map((edge) => edge?.node).filter(Boolean),
      hasMore: Boolean(connection?.pageInfo?.hasNextPage),
      endCursor: connection?.pageInfo?.endCursor ?? null,
    };
  } catch (error) {
    return {
      ok: false,
      status: null,
      durationMs: Date.now() - startedAt,
      excerpt: `${error.name}: ${error.message}`.slice(0, MAX_EXCERPT_LENGTH),
      nodes: [],
      hasMore: false,
      endCursor: null,
    };
  }
}

/**
 * Reads several pages, one after another.
 *
 * @param {{ field: string, query: string }} graphQuery
 * @param {object} variables
 * @param {number} maxPages Stop after this many pages (25 rows each).
 * @returns {Promise<{ ok: boolean, excerpt: string, nodes: object[], hasMore: boolean }>}
 *   `hasMore` is true when rows were left unread. One failed page fails the whole read.
 */
export async function queryAllPages(graphQuery, variables, maxPages) {
  const nodes = [];
  let after = null;
  for (let page = 1; ; page += 1) {
    const answer = await queryTeamworkGraph(graphQuery, after ? { ...variables, after } : variables);
    if (!answer.ok) return { ok: false, excerpt: answer.excerpt, nodes: [], hasMore: false };
    nodes.push(...answer.nodes);
    after = answer.endCursor;
    if (!answer.hasMore || !after || page >= maxPages) return { ok: true, excerpt: '', nodes, hasMore: answer.hasMore };
  }
}
