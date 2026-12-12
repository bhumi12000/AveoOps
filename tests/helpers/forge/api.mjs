/**
 * Fake `@forge/api`: `route` and `api.asApp()/asUser().requestJira()`.
 *
 * `route` encodes every interpolated value (as the real one does), so a key
 * or JQL fragment can never change the path. `requestJira` hands the request
 * to the fake Jira (state.forge.jira) and returns a fetch-like response.
 */
import { forge } from './state.mjs';

class Route {
  constructor(value) {
    this.value_ = value;
  }
  toString() {
    return this.value_;
  }
}

/** Tagged template: `route\`/rest/api/3/issue/${key}\``. */
export function route(strings, ...values) {
  let path = strings[0];
  values.forEach((value, index) => {
    path += encodeURIComponent(String(value)) + strings[index + 1];
  });
  return new Route(path);
}

function requester(identity) {
  return {
    async requestJira(path, options = {}) {
      if (!(path instanceof Route)) throw new Error('requestJira needs a route`...` path');
      const method = (options.method ?? 'GET').toUpperCase();
      const body = typeof options.body === 'string' && options.body !== '' ? JSON.parse(options.body) : undefined;
      const request = { identity, method, path: path.toString(), body };
      forge.requests.push(request);
      if (!forge.jira) throw new Error('No fake Jira installed');
      const response = await forge.jira(request);
      const text = response.body === undefined ? '' : JSON.stringify(response.body);
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        text: async () => text,
        json: async () => (text ? JSON.parse(text) : null),
      };
    },
  };
}

const api = {
  asApp: () => requester('app'),
  // As in the real SDK, the Teamwork Graph exists for a user only, not for the app.
  asUser: () => ({
    ...requester('user'),
    async requestTeamworkGraph(query, variables) {
      if (!forge.teamworkGraph) throw new Error('No fake Teamwork Graph installed');
      const { status, body } = await forge.teamworkGraph({ query, variables });
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
    },
  }),
};

export default api;
