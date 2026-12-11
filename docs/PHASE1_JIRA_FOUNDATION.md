# AveoOps Phase 1: Jira operations foundation

As of 2026-12-11 · Status: **Phase 1 complete.** Deployed to `development` (site `one-atlas-mmmb.atlassian.net`), with all automated checks passing and all live checks passing on the site (section 4). Open items are listed in sections 5 and 7.

Phase 1 turns a turnaround into real Jira data. One click on an aircraft from Assets creates a Turnaround work item, its 12 ground tasks and their Blocks dependencies in project TURN. A critical-path engine then forecasts the off-block time from those work items. There is no mock data: every value on the Turnarounds tab is read from Jira and Assets when it is shown.

## 1. What was built

| Area | What it does | Code |
| --- | --- | --- |
| Schedule engine | Forward and backward pass over the dependency graph. Gives start, finish, slack, critical path, predicted off-block and delay. Handles finished, running and not-started tasks against "now"; rejects dependency loops | `src/engine/schedule.js` |
| Task template | Narrowbody (A320 / B737 family) turnaround: 12 tasks with teams, durations and dependencies, 38 of 40 minutes planned. Picked by aircraft type; durations are illustrative | `src/turnaround/template.js` |
| Data model | Input validation, aircraft mapping from Assets, Jira payloads (summaries, ADF descriptions, issue properties), Blocks link creation and reading, status mapping, actual-time approximation, detail view and flags | `src/turnaround/model.js` |
| Forecast read path | Normal refresh (forecast now, then cache it) and the read-only what-if simulation. Pure; Jira reads and the cache are passed in | `src/turnaround/turnaroundReader.js` |
| Jira setup detection | Reads TURN's work item types, hierarchy levels, create screens and link types, then decides how tasks attach to the turnaround and lists any blocking problem | `src/turnaround/jiraSetup.js` |
| Aircraft from Assets | Lists aircraft in the AveoOps Airport schema with registration, type and operator; checks a chosen aircraft really is one | `src/turnaround/assetsAircraft.js` |
| Turnaround service | Create (with dependency verification and rollback), list and read turnarounds, what-if simulation. Gives the read path a read-only Jira reader and the KVS forecast cache | `src/turnaround/service.js` |
| Resolvers | `getTurnaroundSetup`, `listAircraft`, `listTurnarounds`, `getTurnaround`, `simulateTurnaround`, `createTurnaround`, returning `{ ok, data \| error }` so the UI shows real reasons | `src/resolvers/turnaroundResolvers.js` |
| UI | Turnarounds tab: setup notice, list, create form, detail with forecast tiles, critical path, task table and the what-if card. The Phase 0 page is now the Platform readiness tab, unchanged | `static/turnaround-control/src/jira-global-page/` |
| Tests | 41 unit tests for the engine, template, data model, link direction, live-forecast scenarios, simulation isolation and the Assets schema matcher (`npm test`) | `tests/` |

## 2. The data model in Jira

| Concept | Stored as | Details |
| --- | --- | --- |
| Turnaround | "Turnaround" work item in TURN | Summary `AI504 · VT-ABC · Stand 12 · 14:20 UTC, 11 Dec`; description with flight, aircraft and times |
| Turnaround data | Issue property `aveoops-turnaround` | Flight number, stand, scheduled on- and off-block, planned off-block, aircraft (Assets object id, key, global id, workspace id, registration, type, operator), template id, how tasks are attached, task list (code, key, id), `setupComplete`, creator, schema version |
| Ground task | "Turnaround Task" work item | Summary `Refuelling · AI504 VT-ABC`; description with team, planned times and what it waits for |
| Task data | Issue property `aveoops-task` | Code (e.g. FUE), name, team, planned duration, planned start and finish (the baseline), template predecessors, `actualStart` / `actualFinish` (empty until Phase 2) |
| Task belongs to turnaround | Jira `parent` field, or a "Relates" link | `parent` when "Turnaround Task" sits one level below "Turnaround" (or is a subtask type); otherwise a Relates link. The setup notice says which one the site uses |
| Dependency | Jira "Blocks" link | "FUE blocks BOA": boarding cannot start until refuelling is done. Read back from Jira for every forecast, so a link added or removed by hand is respected |
| Aircraft | Assets object (AveoOps Airport → Aircraft) | The turnaround stores the object's id and key; the aircraft itself stays in Assets |
| Forecast cache | Forge KVS `forecast:<key>` | Predicted off-block, delay, critical path, state, computed time. Used by the list now, and by triggers and Rovo later |

Why issue properties instead of custom fields: they need no Jira admin setup, travel with the work item, can be written in the same call that creates it, and keep Jira the system of record.

### Statuses

AveoOps works with any workflow, because it reads the status **category**, not the status name:

| Jira status category | Task state | Shown as |
| --- | --- | --- |
| To Do (`new`) | `notStarted` | Not started |
| In Progress (`indeterminate`) | `inProgress` | In progress |
| Done (`done`) | `done` | Done |

The turnaround's state comes from its tasks: **Planned** (none started), **In progress**, **Completed** (all done). Each task can also be flagged **Late start** (not started after its planned start), **Overrunning** (still running after its planned finish), **Behind plan** (forecast finish after the planned finish) and **Critical** (on the critical path).

### Link direction (verified live)

Creating and reading a link use **opposite** field names, and the API reference is misleading here:

| Operation | Shape | Meaning |
| --- | --- | --- |
| Create: `POST /rest/api/3/issueLink` | `{ type: Blocks, inwardIssue: FUE, outwardIssue: BOA }` | "FUE blocks BOA". The request's `inwardIssue` gets the outward description ("blocks") |
| Read on BOA: `fields.issuelinks` | `{ type: Blocks, inwardIssue: FUE }` | "BOA **is blocked by** FUE": a predecessor |
| Read on FUE: `fields.issuelinks` | `{ type: Blocks, outwardIssue: BOA }` | "FUE blocks BOA": a successor, not counted |

The API reference calls `outwardIssue` the "from" issue. The first live create followed that wording and Jira recorded every edge backwards: CHK showed BRG, UNL and WAT as blockers. The read-back check caught it and rolled the attempt back, as designed. The request body is now built in one place, `blocksLinkRequest` in `src/turnaround/model.js`, and `tests/links.test.mjs` pins down both directions (section 4).

Because a reversed graph would still look valid, every create reads the links back and compares them with the template. If any differ, the turnaround is rolled back.

## 3. How creating a turnaround works

All calls run as the signed-in user (`asUser`), so Jira permissions apply and work items show the real reporter.

1. Validate the form (flight number, stand, times between 10 minutes and 12 hours apart).
2. Check the TURN setup and load the aircraft from Assets, in parallel.
3. Compute the baseline plan with the engine.
4. Create the Turnaround work item, with its property.
5. Create the 12 tasks in one bulk call, each with its property, and the parent field if allowed.
6. Read the tasks back with read-after-write consistency (`reconcileIssues`), and match them to template codes by their properties.
7. Create the 15 Blocks links (plus 12 Relates links if the hierarchy needs them), 4 at a time.
8. Read the links back and verify every dependency.
9. Save the task list on the turnaround, and cache the forecast.

If step 5 or anything after it fails, every work item created by the attempt is deleted, and the error says what failed and what was removed. Deletion needs the "Delete work items" permission; anything that could not be deleted is listed.

## 4. Verification

Phase 1 was verified in two separate ways, reported separately below:

- **Automated (4.1):** unit tests, builds and lint, run locally on the code. They prove the logic, but they never touch a real Jira site.
- **Manual live (4.2):** checks done by hand on the deployed app on the `development` site. They prove Jira, Assets and Forge really behave as the code expects.

### 4.1 Automated checks (local, final run 2026-12-11)

| Check | Command | Result |
| --- | --- | --- |
| Unit tests | `npm test` | **41 / 41 pass**, 0 fail |
| Custom UI build | `npm run build:ui` | **OK**, 159 modules |
| Backend bundle | webpack from the Forge CLI (scratch script, the same bundler `forge deploy` uses) | **0 errors, 0 warnings**; all 5 manifest handlers exported (`controlPageResolver`, `queueConsumer`, `workItemUpdated`, `scheduledHeartbeat`, `rovoReadiness`) |
| Manifest and code lint | `forge lint` | **No issues found** |

What the 41 unit tests cover:

| File | Tests | Covers |
| --- | --- | --- |
| `tests/schedule.test.mjs` | 9 | Engine: plan, slack, critical path, delay propagation, running and finished tasks, loops, bad input, empty turnaround |
| `tests/model.test.mjs` | 13 | Input validation, aircraft mapping (both Assets response shapes), Blocks read-back, dependency check, status mapping, UTC summaries, template validity and selection, Assets schema matching, detail view |
| `tests/links.test.mjs` | 5 | Link creation direction, read-back meaning, round trips (1 link and all 15), regression against the live failure (below) |
| `tests/forecast.test.mjs` | 14 | `statuscategorychangedate` parsing and approximation, early In Progress, late start, overrun, delay propagation, critical-path change, simulation isolation and time window (section 8.4) |

Engine results on the template (40-minute slot): plan off-block +38 min (2 min spare), critical path CHK → BRG → DEB → FUE → BOA → DOC → PSH. If catering starts 22 min after on-block: +49 min (9 min late), and the critical path moves to CAT → BOA → DOC → PSH.

API shapes were checked against Atlassian's published OpenAPI definitions for Jira v3 and Assets: bulk create response, `search/jql` with `properties` and `reconcileIssues`, createmeta, and AQL `objectTypeAttributes`. Two things could only be settled live:
- **Issue link direction.** The API reference wording is misleading (section 2).
- **`statuscategorychangedate`.** It is not described in the API definition. The live ≈ start on TURN-21 confirms the site returns it.

#### Link direction tests (`tests/links.test.mjs`)

A small fake of Jira's links copies the behaviour seen live: a create request's `inwardIssue` blocks its `outwardIssue`.

| Test | Proves |
| --- | --- |
| Link creation | `blocksLinkRequest('Blocks', blocker, blocked)` puts the blocker in `inwardIssue` |
| Read-back | On a work item, `inwardIssue` entries are predecessors; `outwardIssue` entries are ignored |
| Round trip, one link | One created link reads back correctly on both work items |
| Round trip, full template | All 15 dependencies pass the strict check (`compareDependencies`): CHK has no blockers; BOA is blocked by FUE, CAT and CLN |
| Regression | The old payload gives the same first three mismatches the live site showed. This proves the fake matches real Jira |

### 4.2 Manual checks on the deployed `development` site (2026-12-11)

Done by hand in Jira on `one-atlas-mmmb.atlassian.net`, Apps → AveoOps. These are observations, not automated tests.

**Deployment history**

| Step | Command | Result |
| --- | --- | --- |
| First deploy | `forge deploy --non-interactive -e development` | Stopped at the lint approval for the new scope (`MAJOR_VERSION_RULE`). Nothing deployed |
| Deploy | `forge deploy --non-interactive -e development --approve MAJOR_VERSION_RULE` | OK |
| Upgrade installation | `forge install --non-interactive --upgrade --site one-atlas-mmmb.atlassian.net --product jira --environment development` | OK; `write:jira-work` granted |
| Deploy the link-direction fix | `forge deploy --non-interactive -e development` | First try: `read ECONNRESET` during lint (a network drop; nothing deployed). Retry: OK |
| Deploy the forecasting improvements (section 8) | `npm run build:ui`, `forge deploy --non-interactive -e development` | OK |

**Results**

| # | Live check | Expected | Result |
| --- | --- | --- | --- |
| 1 | Create turnaround, attempt 1 (before the link fix) | 1 + 12 work items, 15 Blocks links, dependency check 15/15 | **Failed, safely.** Jira recorded every Blocks link reversed (CHK showed blockers BRG, UNL and WAT). The dependency check caught it and rolled back all 13 work items. Fixed in `blocksLinkRequest` (section 2) |
| 2 | Create turnaround (after the fix) | As above | **Pass.** AI504 · VT-ABC · Stand 12 created as **TURN-15** with 12 task work items, **15 Blocks links verified**, and **12 Relates links** attaching the tasks to the turnaround |
| 3 | Setup detection | No problems; attach mode reported | **Pass**, shown by check 2. TURN's hierarchy does not allow a parent here, so tasks attach with Relates links (`taskLinkMode: link`) |
| 4 | Aircraft from Assets | Aircraft listed with registration and operator | **Pass** for VT-ABC (IndiGo), picked from the Assets list in the form. The other aircraft in the list were not checked one by one |
| 5 | Live forecast after a status change | Forecast recalculates on Refresh | **Pass** |
| 6 | Early In Progress (section 8) | Refuelling **TURN-21** keeps its start across refreshes, marked ≈ | **Pass**. The ≈ indicator is shown |
| 7 | Task flags | Overrunning, Behind plan and Started before blockers finished shown when they apply | **Pass**, all three shown correctly |
| 8 | What-if simulation | Separate, clearly labelled forecast; live view unaffected | **Pass.** +10 min gave a separate forecast; the what-if banner identified it; Back to live restored the original live forecast; no simulated result appeared in the live view |
| 9 | Turnaround list | AI504 listed with its cached forecast | **Pass.** Correct aircraft, stand, scheduled times, forecast and delay |
| 10 | Phase 0 platform readiness still passes | All checks pass | **Pass.** Jira 5/5, Jira Assets 6/6, Forge storage 1/1. Background queue consumer, Jira product trigger, scheduled trigger and Rovo agent action all ran. Assets from a background function: 3/3 |

Not verified live:
- what-if refusing a past time (covered by unit tests only);
- the rollback after a *partial* failure, such as a link or bulk-create error (only the verification-failure rollback in check 1 happened live);
- the behaviour when a task work item has been deleted by hand (section 5).

## 5. Known limitations and decisions

- **One template.** All aircraft get the narrowbody template for now. An unrecognised aircraft type is flagged in the form ("default template"). Its durations are illustrative, not an operator's ground times.
- **Actual times are approximations from Jira status changes, not operational timestamps.** Nothing records real start and finish times yet; Phase 2's task panel will write `actualStart` / `actualFinish`. Until then, AveoOps uses Jira's `statuscategorychangedate` (section 8.1), marked ≈ on the page. Its limits:
  - It is when someone changed the status in Jira. That can be minutes after the work really started or finished, so a ≈ time is usually late. Overrun and slack figures inherit that error.
  - It is the *last* category change. Reopening a task, or moving it back to To Do and forward again, replaces the earlier time.
  - A Done task's start is not known. The engine assumes "finish minus planned duration".
  - Bulk edits or automation rules that change many statuses at once give them all the same time.
  - If the field is missing, the earlier assumptions apply: a running task started when it became possible (or now), and a Done task finished on plan (or now, if earlier).
- **Forecast refresh is on demand.** The detail view recomputes on load and on Refresh. Automatic recompute on work item updates is Phase 3, and live polling is Phase 2.
- **In Progress without an actual start (found live, fixed).** A task moved to In Progress early used to restart at "now" on every Refresh, could never show as overrunning, and nothing flagged the out-of-order start. Fixed in section 8.
- **What-if looks forward only.** A simulation keeps every task in its current Jira status and moves the clock forward, from now up to 24 hours ahead. It cannot answer "what if Catering had started 5 minutes later" or replay the past; that needs task-level assumptions or status history (later phases).
- **Product trigger noise.** Creating a turnaround fires many `avi:jira:updated:issue` events (links count as updates). The Phase 0 trigger only records a marker, so this is harmless. Phase 3 should add a filter for TURN tasks.
- **Task deleted by hand (open risk, not verified).** The detail view reads tasks with JQL `key in (…)`. Jira often rejects such a query when one of the keys no longer exists or is not visible to the user. The detail view might then show an error instead of the "Tasks no longer in Jira" warning. Checking this needs a task to be deleted on the site, so it was not done in Phase 1. A fix to consider later: read tasks by their link to the turnaround or by property, rather than by a list of keys.
- **"Started before blockers finished" trusts Jira.** The forecast follows the Jira status even when a task moves on early. The flag warns about it, but AveoOps does not block the transition (that would need a workflow validator).
- **Rollback needs delete permission.** Without it, a failed create leaves its work items behind and the error lists them.
- **Up to 50 turnarounds listed** and 100 aircraft in the form. Search and paging come later.
- **Times** are stored in UTC, written into Jira text as UTC, and shown in the viewer's time zone on the page.
- **Test data on the development site.** The turnarounds created during live testing (including TURN-15 and its tasks) remain in TURN on `development`. They are real Jira data and were left in place on purpose.
- **Status changes are not tracked automatically.** The Phase 0 product trigger only records a marker; recomputing on each work item update is Phase 3.

## 6. Validation log

In order. **Auto** = automated, run locally. **Live** = done by hand on the deployed `development` site.

| # | Type | Step | Command | Result |
| --- | --- | --- | --- | --- |
| 1 | Auto | Unit tests (initial build) | `npm test` | 22 pass, 0 fail |
| 2 | Auto | UI build (initial) | `npm run build:ui` | OK |
| 3 | Auto | Backend bundle (initial) | webpack from the Forge CLI | 0 errors |
| 4 | Auto | Lint (initial) | `forge lint` | 0 errors, 0 warnings, 1 approval: "This deployment triggers a major version upgrade … Change due to scope modification" (`MAJOR_VERSION_RULE`). Expected for the new `write:jira-work` scope |
| 5 | Live | Deploy and upgrade the installation | `forge deploy … --approve MAJOR_VERSION_RULE`, `forge install … --upgrade` | OK |
| 6 | Live | First create | Turnarounds tab | Link direction bug found; rolled back safely (section 4.2, check 1) |
| 7 | Auto | Unit tests after the link fix | `npm test` | 27 pass, 0 fail |
| 8 | Auto | Builds and lint after the link fix | `npm run build:ui`, webpack, `forge lint` | OK; 0 errors; no lint issues (the approval is gone because the deployed version already has the scope) |
| 9 | Live | Create and forecast after the link fix | Turnarounds tab | Pass; finding: an early In Progress start reset on each Refresh (led to section 8) |
| 10 | Auto | Unit tests after the forecasting improvements | `npm test` | 41 pass, 0 fail |
| 11 | Auto | Builds and lint after the forecasting improvements | `npm run build:ui`, webpack, `forge lint` | OK; 0 errors; no lint issues |
| 12 | Live | Final live checks | Turnarounds and Platform readiness tabs | All pass (section 4.2, checks 2 to 10) |
| 13 | Auto | Final run before commit | `npm test`, `npm run build:ui`, webpack, `forge lint` | 41 / 41 pass; UI OK (159 modules); bundle 0 errors, 0 warnings, 5 handlers; lint: no issues found |

## 7. Phase 1 sign-off

- [x] Turnaround creation in Jira, with dependencies verified and rollback on failure (live).
- [x] Live forecast, flags and approximate actual times (live).
- [x] Read-only what-if simulation (live and unit tested).
- [x] Turnaround list with cached forecast (live).
- [x] Phase 0 platform readiness still passes (live).
- [x] Final automated run: tests, UI build, backend bundle, lint.
- [ ] Commit Phase 1 (done by the project owner).

Carried forward, not blocking Phase 1:
- The "task deleted by hand" risk (section 5).
- Recorded actual times, which replace the ≈ approximation (Phase 2 task panel).
- Automatic recompute on status changes (Phase 3).

Phase 2 (Live Dependency Map and task panel) builds on `getTurnaround`, `simulateTurnaround` and the `actualStart` / `actualFinish` fields.

## 8. Forecasting improvements (from the live review)

The live test showed that a task moved to In Progress early was forecast as starting "now", and that start moved forward on every Refresh (section 4). This section covers the fix, the new what-if simulation, and their tests. The creation flow, dependency verification, rollback, manifest and scopes are unchanged.

### 8.1 Actual times approximated from `statuscategorychangedate`

Jira sets the system field `statuscategorychangedate` on every work item. It holds the time the item last moved between status **categories** (To Do, In Progress, Done). Moving between two statuses in the same category does not change it. AveoOps now reads it with each task (one more field in the existing `search/jql` call; no new scope, no writes) and uses it like this (`observedActualTimes` in `model.js`):

| Task state | Recorded time in the task property (Phase 2) | Otherwise, from `statuscategorychangedate` |
| --- | --- | --- |
| In Progress | `actualStart` wins | Used as the actual start |
| Done | `actualFinish` wins | Used as the actual finish; the start stays unknown (engine assumes finish minus duration) |
| To Do | not used | Ignored |

- **It is an approximation, not an operational timestamp.** It records when someone changed the status in Jira, which can be minutes after the work really started or finished. Reopening a task moves it again. The page marks these times with ≈, explains them on hover, and adds a note under the task table. Each row also reports `timeSource`: `recorded`, `statusChange` or none.
- Jira returns the field with a colon-less offset (`+0530`). `parseJiraDateTime` adds the colon before parsing, because JavaScript only guarantees to understand `+05:30`.
- A time later than the moment of reading (from clock skew) is clamped to that moment.
- If the field is missing, the forecast falls back to the earlier assumptions, unchanged.

Effect on the live case: Refuelling moved to In Progress at 10:41 now forecasts 10:41–10:51 on every Refresh, with slack 16 min. It shows as overrunning from 10:52 if it is still In Progress.

### 8.2 Clearer task flags

| Flag | Rule |
| --- | --- |
| Late start | Not started, and more than 1 min past its planned start (unchanged) |
| Overrunning | In Progress for longer than its duration, **measured from its actual (or ≈) start** when known, otherwise from the plan. A task started early or late is judged on its own run time |
| Behind plan | Forecast finish more than 1 min after its planned finish (unchanged) |
| Started before blockers finished | **New.** In Progress or Done while a task that blocks it is not Done. Jira allows this; the forecast trusts the Jira status, and the flag tells the crew lead |

### 8.3 What-if delay simulation (read-only)

The detail view has a **What-if delay simulation** card. Pick a time (or +10, +20 or +30 min) to see the forecast at that time **if no task changes status in Jira until then**. Tasks not started become late starts, running tasks may overrun, and the delay flows through the Blocks links to the predicted off-block time and the critical path.

- **Resolver:** `simulateTurnaround` with payload `{ key, simulateAt }` → `getTurnaroundWhatIf` in `service.js` → `simulateTurnaround` in `turnaroundReader.js`.
- **Allowed times:** from now (2 min tolerance for a value just picked) up to 24 hours ahead. Past times are rejected, because without status history a past forecast would be wrong.
- **Labelling:** a "What-if" pill on the title, a purple dashed banner ("What-if simulation, not live", with the simulated time, minutes ahead and the time Jira was read), dashed tiles, and "(what-if)" on the headings. The response carries `simulation: { simulatedAt, observedAt, aheadMin, saved: false }`. Refresh and "Back to live" return to the live forecast.
- **Isolation, by design:**
  - `simulateTurnaround` only receives a reader (two read functions: read the turnaround, search its tasks) and a clock. It has no parameter for the forecast cache.
  - The reader in `service.js` is frozen and has no write methods.
  - Only the normal refresh (`refreshTurnaround`) gets the KVS forecast store.
  - So a simulation cannot write to Jira, Forge storage or the cached forecast that the turnaround list shows.

### 8.4 Tests (`tests/forecast.test.mjs`, 14 tests)

The fixtures are the real narrowbody template. Task properties come from the same `taskProperty` function the create flow uses, and the work items are shaped like Jira's responses, including `statuscategorychangedate` with a `+0530` offset. On-block is 10:45, off-block 11:25.

| Area | Test | Proves |
| --- | --- | --- |
| Approximation | `parseJiraDateTime` | Reads `+0530`, `+0000`, `-05:00` and `Z`; rejects junk |
| Approximation | Actual times | Recorded times win; In Progress → start, Done → finish; To Do ignored; missing field → unknown; future times clamped |
| Baseline | Before on-block | The forecast equals the plan: +38 min, critical path CHK BRG DEB FUE BOA DOC PSH |
| **Early transition to In Progress** | Refuelling In Progress at −4 min | Start and finish (−4 to +6) and slack (16) are identical at two refreshes 9 min apart; flagged "started before blockers finished". Without the field, the old clock-following start is shown, as a contrast |
| **Late task start** | Nothing started at +5 | Chocks flagged late start and behind plan; off-block +43, 3 min late |
| **Task overrun** | Deboarding (4–10) still running at +15 | Flagged overrunning; finish moves to now; Loading, within its own duration, is not flagged |
| Overrun from the actual start | Deboarding started 3 min late | Not overrunning within its 6 min; still behind plan |
| **Delay propagation** | Same 5-min Deboarding overrun | Refuelling, Catering, Cleaning, Boarding, Load sheet and Pushback all start exactly 5 min late; off-block +43; Loading's branch is unaffected |
| **Critical-path change** | Catering not started at +16 | Critical path becomes CAT BOA DOC PSH; Refuelling is no longer critical |
| **Simulation isolation** | Simulate +15 min ahead | Labelled `saved: false`; forecast at the simulated time (3 min late); 0 writes to the store, even when one is passed in; exactly two read calls; a Proxy fails the test if any other reader member is touched; frozen Jira data proves nothing is changed |
| **Simulation isolation** | Simulate, then refresh | The cache receives only the live forecast (−2), never the simulated one |
| Simulation | Running tasks | Keep their ≈ start; overrun shown at the simulated time |
| Simulation | Time window | Now to 24 hours only; "a moment ago" counts as now; bad input rejected |
| Simulation | Bad time | Rejected before any Jira read |

### 8.5 Live checks after deploying

All verified by hand on `development` (section 4.2):

1. **Pass.** Refuelling (TURN-21), In Progress, shows its ≈ start, which stays the same after Refresh. "Started before blockers finished" is shown.
2. **Pass.** What-if +10 min gives a separate forecast with the what-if banner.
3. **Pass.** Back to live restores the live forecast, and the list shows the live cached forecast.
4. Not done live: refusing a past time. Covered by the unit tests in 8.4.
