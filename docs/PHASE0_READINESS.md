# AveoOps Phase 0: Foundations and feasibility

As of 2026-12-10 · Status: **complete. All live checks pass on `development` (one-atlas-mmmb.atlassian.net); Phase 1 can start** (see section 8)

Phase 0 has one job: prove on the real Jira site that every platform piece AveoOps depends on works, before Phase 1 builds on it. This document records the project fixes, what the documentation and CLI confirm, the manual site setup, how to run the live checks, and the gate for Phase 1.

## 1. Project inspection and fixes

| Area | Found | Action taken |
| --- | --- | --- |
| UI architecture | Custom UI scaffold (React 18 + Vite 8) on a `jira:globalPage`; conflicts with `AGENTS.md` "UI Kit only" | Kept Custom UI for the Turnaround Control page; recorded the decision at the top of `AGENTS.md` |
| React entry | `ReactDOM.render` (legacy API, removed in React 19) | Switched to `createRoot`; added `view.theme.enable()` for light and dark mode |
| Unused stub | `static/main-custom-ui/src/common.jsx` did nothing | Deleted |
| Folder names | `static/main-custom-ui`, `src/jira-global-page.js` | Renamed to `static/turnaround-control` and `src/index.js` |
| Build output in git | `static/*/build` was committed | Untracked and added to `.gitignore`; build with `npm run build:ui` |
| Backend SDKs | Only `@forge/resolver` installed | Added `@forge/api` 8.6.0, `@forge/kvs` 2.1.4, `@forge/events` 3.0.12 |
| Scopes | None declared | Added the 6 scopes listed in section 3 |
| Resource reference | After the rename, the global page pointed at `turnaround-control` instead of `turnaround-control/entry`, so `forge lint` looked for a missing `index.html` | Fixed to `turnaround-control/entry` (named entry point, as in the original scaffold) |
| Root `package.json` | No name or scripts | Added name and `build:ui` / `install:ui` scripts |
| Forge CLI | 16.1.0 installed, **not logged in** | Blocks lint, deploy and install; see section 5 |
| Local Node | v22.23.4; app runtime is `nodejs24.x` | No change needed: the runtime is Atlassian's. Local Node only runs the CLI and Vite |

Local verification done: `manifest.yml` validates against the Forge CLI's own manifest JSON schema; the backend bundles with webpack (the bundler Forge uses) with 0 errors and exports all 5 handlers; the Custom UI builds.

## 2. Platform facts confirmed before testing

From the Forge CLI 16.1.0 manifest schema and the installed SDK type definitions:

| Question | Answer |
| --- | --- |
| Shortest scheduled trigger interval | `fiveMinute` (allowed: fiveMinute, hour, day, week) |
| Rovo action declaration | `actionVerb` (GET, CREATE, UPDATE, DELETE, TRIGGER) with up to 10 `inputs`, or the newer `actionType` for standard Atlassian action types |
| Queue API | `new Queue({ key }).push({ body, delayInSeconds?, concurrency? })` returns `{ jobId }`. With `@forge/events` v2+, the consumer is declared with `consumer.function` and is a plain `async (event) => {}` that reads `event.body`. The `consumer.resolver` form is v1 only; using it with v3 made every push fail with an unexplained "400 Bad Request" (found in the first live run) |
| Product trigger filtering | `filter.ignoreSelf` skips events caused by the app; `filter.expression` is available |
| Storage API | `@forge/kvs`: get, set, delete, batchGet, batchSet, query, transactions, secrets, custom entities |

From Atlassian documentation (read 2026-12-10):

- **Assets workspace ID:** `GET /rest/servicedeskapi/assets/workspace`, scope `read:servicedesk-request` ([API reference](https://developer.atlassian.com/cloud/jira/service-desk/rest/api-group-assets/)).
- **Assets routes in Forge:** `/jsm/assets/workspace/{workspaceId}/v1/...` through `requestJira`, without the `/ex/jira/{cloudId}` prefix ([scopes guide](https://developer.atlassian.com/cloud/assets/assets-rest-api-guide/scopes-for-oauth-2-3LO-and-forge-apps/)).
- **Assets calls as the app need a role:** "The app account has no access to Assets data by default." An Assets admin must grant the app a role per schema or object type. Scopes and roles are separate, and both are required ([grant roles to Forge apps](https://developer.atlassian.com/cloud/assets/assets-rest-api-guide/grant-roles-to-forge-apps-using-2lo/), updated 5 Aug 2026). This likely explains the community 401 reports.
- **Assets schema creation by apps** is still rejected ([ECO-1808](https://jira.atlassian.com/browse/ECO-1808), unresolved), so the schema is created by hand.

## 3. What Phase 0 added

A **Platform Readiness** page (the AveoOps global page, for now) and the background functions it tests. None of it creates or changes Jira or Assets data.

| Integration | How it is tested | Code |
| --- | --- | --- |
| Jira | As the user: `/myself`, project `TURN` and its work item types, `Blocks` link type, user permissions in TURN | `src/checks/jiraCheck.js` |
| Jira Assets | Workspace lookup, schema list, AQL aircraft search, each **as the user and as the app** | `src/checks/assetsCheck.js` |
| Assets from background work | The same Assets check **as the app with no user**, run inside the queue consumer | `src/handlers/queueConsumer.js` |
| Forge storage | KVS write, read, compare, delete | `src/checks/storageCheck.js` |
| Async events | Page pushes an event; the consumer records a marker; the page measures the delay | `src/resolvers/readinessResolvers.js` |
| Product trigger | `avi:jira:updated:issue` records the work item key and delivery delay | `src/handlers/workItemUpdated.js` |
| Scheduled trigger | Every 5 minutes; records run count and the real gap between runs | `src/handlers/scheduledHeartbeat.js` |
| Rovo | Agent "Ramp Controller" with one action, `check-readiness`, which records a marker and reports the others | `src/handlers/rovoReadiness.js` |

Scopes (minimum for these checks): `read:jira-work`, `read:jira-user`, `storage:app`, `read:servicedesk-request`, `read:cmdb-object:jira`, `read:cmdb-schema:jira`.

## 4. Manual site setup (do once, before the live test)

1. **Confirm products.** The site needs Jira Service Management with **Assets**, and **Rovo** enabled (Admin → Rovo / Atlassian Intelligence).
2. **Create the Jira project** with key `TURN` (a team-managed Jira project is fine).
3. **Add work item types** to TURN: `Turnaround`, `Turnaround Task`, `Delay Escalation`.
4. **Check the link type** `Blocks` exists (Jira settings → Work items → Issue linking).
5. **Create the Assets schema** named `AveoOps Airport` with object type `Aircraft` (attributes: Registration, Aircraft Type, Operator). Add 2 or 3 sample aircraft, e.g. VT-ABC.
6. **Grant the app an Assets role** (needed for any call as the app): Assets → Schemas → AveoOps Airport → Schema configuration → Roles → in the **Users** row, field **Apps**, find AveoOps, press Enter. This is possible only after the app is installed.

## Target environment verification (2026-12-10)

| Check | Result |
| --- | --- |
| Forge account | Bhumi Sahani (`712020:37a2501b-…`), verified with `forge whoami` |
| App environments | development, staging, production; all last deployed 2026-12-10 05:28 UTC (initial scaffold) |
| Existing installations | None (`forge install list`) |
| Target | `development` environment on `one-atlas-mmmb.atlassian.net`, Jira |
| Site purpose | Development site: it already hosts the user's other Dev-environment apps and has no spaces yet |
| Deploy | `forge deploy -e development` succeeded (lint clean, version 2.0.0, eligible for Runs on Atlassian) |
| Install | First attempt failed because the site name was mistyped (`one-atlassian-mmbb`, which returns 404). Installed on `one-atlas-mmmb.atlassian.net`; the readiness page renders in Jira with the correct site and environment |

Forge CLI commands are run by the user in PowerShell: Claude's sandboxed shells cannot read the CLI's credential file (`%LOCALAPPDATA%\Atlassian\Forge\credentials.json`), and in Git Bash `whoami.exe` resolves to Git's GNU whoami, which breaks the CLI's credential check.

## 5. How to run the live test

1. Log in to the Forge CLI (you, in a terminal): `forge login` with your Atlassian email and an [API token](https://id.atlassian.com/manage-profile/security/api-tokens).
2. Build and deploy: `npm run build:ui`, then `forge deploy --non-interactive -e development`.
3. Install, or upgrade because scopes were added: `forge install --non-interactive --upgrade --site <your-site>.atlassian.net --product jira --environment development`.
4. In Jira, open Apps → **AveoOps** and select **Run all checks**, then **Send test event**.
5. Edit any work item, wait 5 minutes, and ask the **Ramp Controller** agent in Rovo chat "Is AveoOps ready on this site?". Then select **Refresh**.
6. Grant the Assets role (setup step 6) and rerun the Assets check, to compare app results before and after the grant.

## 6. Results

| Integration | Expected | Result on site |
| --- | --- | --- |
| Jira REST as user | Pass | **Pass** (200, signed in as Bhumi Sahani) |
| `Blocks` link type | Pass | **Pass** ("blocks" / "is blocked by") |
| TURN project and work item types | Pass after setup steps 2 and 3 | **Pass** after setup (user-reported, 2026-12-10: Jira 4/4) |
| Jira permissions in TURN | Pass | **Pass** (user-reported) |
| Assets workspace lookup | Pass if JSM Assets is enabled | **Pass** as user and as app (workspace `0d4cc6b5-…`) |
| Assets schema list | Pass | **Pass** (200) as user and app. The schema exists (`aveoops_airport` / "AveoOps Airport"), but the check first missed it because it compared only the `name` field, exactly, with the display name. It now matches `displayName`, `objectSchemaKey` or `name` against either identifier, case-insensitively. **Pass** after the fix (user-reported: Assets 6/6) |
| Assets AQL as user | Unknown: community reports conflict | **Pass** (200; 3 aircraft: VT-ABC, VT-PQR, VT-XYZ) |
| Assets AQL as app, with a user present | Fail before the role grant, pass after | **Pass before any role grant** (200). The app already sees every schema on this site |
| Assets AQL as app, no user (queue consumer) | Pass after the role grant, if the docs are right | **Pass before any role grant** (200) |
| Forge storage | Pass | Works (value read back, delete confirmed). The check first reported a false failure because KVS does not keep object key order. **Pass** after the fix (user-reported) |
| Async events delivery | Pass; delay of a few seconds | **Pass**: consumer ran 4.3 s, then 2.9 s, after the push (after the consumer manifest fix) |
| Assets from the queue consumer (app, no user) | Pass | **Pass**: workspace, schema "AveoOps Airport" (key `AVEO`, `name` `aveoops_airport`, id 16, 3 objects), AQL 3 aircraft |
| Product trigger delivery and delay | Pass; delay of a few seconds | **Pass**: `avi:jira:updated:issue` for TURN-1, delivered 1.7 s after the edit |
| Scheduled trigger | Runs every ~300 s | **Pass**: 31 runs, 299–300 s apart |
| Rovo agent calls Forge action | Pass if Rovo is enabled | **Pass**: Ramp Controller called `check-readiness` with the user's question and account ID |

**Assets role note:** the documented role grant was not needed on this site. A likely explanation, not verified, is that the site's schemas give broad access, for example through a role that includes all Atlassian accounts or apps. Do not assume this on a judge's site: keep setup step 6 in the install guide.

## 7. Known limitations

- Assets schemas, object types and attributes cannot be created by the app (ECO-1808); setup is manual and must be documented for judges.
- Atlassian documents that Assets calls as the app need a manual role grant per schema. This site worked without one, but other sites may not, so the grant stays in the judges' setup guide.
- AQL paging values are sent in the request body; query-string paging is reported to stop at 25 results.
- The scheduled trigger cannot run more often than every 5 minutes, so "task not started on time" checks will lag by up to 5 minutes. The live map computes lateness from the clock in the browser instead.
- Rovo action runtime is capped at 55 seconds ([invocation limits](https://developer.atlassian.com/platform/forge/limits-invocation/)); actions must read stored forecasts, not recompute large data sets.
- Forge Realtime was not tested; the map will poll.

## 8. Phase 1 readiness gate

Phase 1 can start when:

- [x] Jira checks all pass (project, types, link type, permissions).
- [x] Forge storage passes.
- [x] Assets workspace and AQL pass as the user. If they fail, switch to the Forge storage aircraft registry fallback.
- [x] We know whether Assets works as the app with no user. **It does**, so triggers and queue consumers may read Assets directly.
- [x] Queue consumer and product trigger both deliver.
- [x] The Rovo agent reaches the action. If Rovo is unavailable, Phase 4 changes, but Phase 1 can still start.

**Gate decision (2026-12-10): Phase 1 can start.** Every integration AveoOps depends on works on the development site, with no fallbacks needed.

Carry into Phase 1:
- Background functions (triggers, queue consumers, Rovo actions) may read Assets directly as the app.
- Identify the schema by `displayName`, `objectSchemaKey` or `name`, case-insensitively, never by one exact field (see `src/checks/assetsCheck.js`).
- Queue consumers use the `@forge/events` v2+ form: `consumer.function` and a plain `async (event)` handler.
- KVS does not keep object key order; compare stored objects field by field.
- Keep the Assets role grant (setup step 6) in the judges' install guide, even though this site did not need it.
