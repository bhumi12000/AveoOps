# AveoOps bonus features, day 1: agent skill and MCP server

As of 2026-12-12 · Status: **deployed to development, MCP tools enabled, agent skill checked live. Not yet called from an MCP client.** Targets two Codegeist bonus prizes: Best Agents (Rovo) and Best app with Atlassian MCP. The Marketplace prize was dropped on 2026-12-12.

## What was added

| Change | Where | Why |
| --- | --- | --- |
| **Delay triage skill** | `skills/delay-triage/SKILL.md`, `rovo:skill` in `manifest.yml` | A playbook the agent follows when someone asks what to do about a delay: facts, cause, what-if, recommendation, and an escalation only if the person agrees |
| **MCP server** | `rovo:mcp` in `manifest.yml` | Shares four actions with other agents and MCP clients: at-risk departures, status, explain delay, what-if |
| **Permission check on create escalation** | `src/rovo/escalationPermissions.js`, `src/handlers/rovoCreateEscalation.js` | The action writes as the app, so Jira did not check the person asking. They now need the Create, Link, Edit and Add comments permissions |
| **Agent instructions** | `manifest.yml` | Said "five actions" for six, and "exactly one per request", which would have blocked the skill. The example questions now use AI504, the demo flight |

`create-escalation` is **not** on the MCP server: outside tools can read and simulate, but not write. No new scopes.

## Deploy

1. `npm run build:ui`
2. `forge lint`
3. `forge deploy --non-interactive -e development`
4. Turn on MCP: Atlassian Administration > Apps > Sites > your site > Connected apps > AveoOps, then turn on its tools for external clients. This needs a site or organization admin.

## Live checks

| # | Do | Expect |
| --- | --- | --- |
| B1 | Ask Ramp Controller "AI504 is late. What should we do?" (use a flight that is late now) | Situation, cause, what-if and next steps; no escalation created without asking |
| B2 | Ask "Why is AI504 running late?" | A short answer from one action, as before |
| B3 | Ask for an escalation as a user who can view TURN but not create work items | Refused, naming the missing permissions; nothing new in Jira |
| B4 | Connect an MCP client (below) and ask "Which departures are at risk?" | The same flights as the AveoOps overview |
| B5 | In the MCP client, list the tools | Four tools; no create escalation |

Connect Claude Code, then run `/mcp` inside it to sign in:

```
claude mcp add --transport http aveoops https://mcp.atlassian.com/forge/3cf00781-dd63-4b36-a12a-7c60020e83ea
```

B4 also proves something the Forge docs do not spell out: that these actions can read Jira as the signed-in person when called through MCP.

## Live results (reported 2026-12-12)

| Check | Result |
| --- | --- |
| Development deploy | Pass |
| MCP tools enabled for external apps | Pass |
| B1, delay triage skill | Pass with an observation: the expected workflow was followed; the observation itself was not recorded |
| Repeat escalation | Pass: TURN-41 was found and no duplicate was created |
| B3, user without permission | Deferred: everyone on the site currently has access. Covered by automated tests only |
| B4 and B5, MCP client | Deferred: no client connected yet, so the MCP tools are enabled but unproven |

## The `app.rovo` block

`app.rovo` (tag, description, keywords) describes the skill and MCP tools. Forge only warns without it today, but blocks deploys without it from 5 January 2027, so it is already in `manifest.yml`. The schema bundled in `@forge/manifest` 13.10.0 does not know the block, so an editor may mark it as an error; the Forge CLI does not use that schema when linting, and its server-side lint asks for the block.

## Tests

14 new (316 in all):
- `tests/rovoManifest.test.mjs` (8): names match across the manifest and the skill, MCP shares only read actions, the prompt covers every action, and the skill's task codes match the turnaround template.
- `tests/phase4Live.test.mjs` (6): escalation refused for each missing permission, and nothing written if the permission check itself fails.

`forge lint` (run 2026-12-12, before `app.rovo` was added): 0 errors, 1 warning asking for `app.rovo`. Run it again now that the block is in.

Sources: [rovo:mcp](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/), [rovo:skill](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-skill/), [app.rovo](https://developer.atlassian.com/platform/forge/manifest-reference/).
