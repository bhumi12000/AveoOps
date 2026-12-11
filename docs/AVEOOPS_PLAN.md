# AveoOps: Codegeist 2026 project plan

As of 2026-12-11 · Phases 0, 1 and 2 complete · Phase 3 deployed, L1 passed live, L1 to L12 automated · Phase 4 complete

## Summary

Build AveoOps as a **turnaround schedule engine with Jira as the system of record**: every turnaround is a Jira work item, every ground task is a linked child, and a dependency-aware engine recomputes the predicted off-block time whenever a team updates a task. The Live Dependency Map and a Rovo agent sit on top of that engine. The engine is what separates AveoOps from a dashboard, so it is the one thing that must be real.

The timeline is the main constraint. Aggregator sites list the Codegeist 2026 submission deadline as **22 Dec 2026, 12:00 PT**, which is **12 days from 10 Dec**. The plan below is sized for that: a 9-day build, a 2-day polish and video window, and a half-day buffer.

### Decisions needed before Phase 0 ends

1. **UI technology.** `AGENTS.md` says UI Kit only and vanilla JavaScript; the brief asks for Custom UI and TypeScript; the repo is already a Custom UI scaffold. Recommendation: Custom UI for the dependency map (UI Kit cannot draw a free-form graph), plain JavaScript to match `AGENTS.md` and save setup time, and update `AGENTS.md` to allow Custom UI.
2. **Assets availability.** The development site must have Jira Service Management with Assets enabled. If it does not, the fallback is an aircraft registry held in Forge storage, which weakens the FleetOps-style story.
3. **Team size and hours.** The roadmap assumes one developer working full days with Claude Code. A second person changes what fits.
4. **Codegeist rules.** Open the official Devpost rules page and confirm the deadline, judging criteria and video limit; automated reads of Devpost were blocked.

### What was verified and what was not

| Claim | Status |
| --- | --- |
| Codegeist 2026 deadline, categories, prizes | Aggregator sites and search results only; Devpost blocked automated reads |
| FleetOps details | Search result summary only; Devpost page blocked |
| Forge access to the Assets REST API | Read from Atlassian docs, community threads and ticket ECO-1808 |
| Rovo action runtime limit (55 s) | Search result citing Atlassian's invocation limits page |
| Runs on Atlassian criteria | Search results citing Atlassian docs |
| Turnaround industry figures | From general knowledge, labelled approximate; verify before the pitch |

## A. Product analysis

Turnaround coordination is a real, costly problem: a turnaround is a small project with a hard deadline, about ten parallel tasks, several companies and a critical path nobody can see. The large hubs solve it with A-CDM platforms and camera systems; most regional airports and ground handlers coordinate by radio, phone and spreadsheet.

### Why the problem matters

- **Short, tight windows.** A narrowbody (A320 or B737) turnaround is scheduled at roughly 25 to 45 minutes, so a 5-minute slip in one task is a large share of the slack (approximate; check against the Airbus A320 Airport Planning manual before the pitch).
- **Delays propagate.** Late catering holds cleaning, cleaning holds boarding, boarding holds pushback. Eurocontrol's annual delay reports attribute a large share of European delay minutes to reactionary (knock-on) delay (approximate; cite the latest CODA report in the pitch).
- **Visibility is fragmented.** Each team knows its own task; the turnaround coordinator pieces the whole picture together by radio.

### Where AveoOps adds value

AveoOps turns a turnaround into a dependency graph with a live forecast. When any team records a start, finish or delay, the engine recalculates every downstream task and the predicted off-block time, then shows who is now on the critical path. The coordinator stops asking "what's the status?" and starts asking "what do we do about the 7 minutes we just lost?"

### Core differentiator

**Predict and explain the knock-on effect, then act on it inside Jira.**

1. **Delay propagation engine.** A critical-path calculation over the task graph, rerun on every update, gives predicted off-block time and per-task slack. Deterministic code, not an LLM guess.
2. **Live Dependency Map.** The graph drawn on a time axis: done, running, late and at-risk tasks, the critical path highlighted, and the gap between scheduled and predicted departure.
3. **Rovo agent that reasons over the engine.** It answers "why will VT-ABC leave late?" and "what if fuelling slips 10 minutes?" by calling actions that run the engine, then raises the escalation in Jira.

### Standout features, ranked

| Feature | Why it stands out | Tier |
| --- | --- | --- |
| Delay propagation with predicted off-block time | The technical core; judges can see it react live | MVP |
| Live Dependency Map with critical path | The visual centrepiece of the demo | MVP |
| Turnaround generated from an Assets aircraft record | Ties real-world resources to work, as FleetOps did | MVP |
| Rovo "Ramp Controller" agent with what-if and escalation actions | Action-oriented AI, a bonus prize area | MVP |
| Automatic escalation when predicted delay passes a threshold | Shows Jira workflows doing operational work | MVP |
| One-tap task updates for ramp teams | Makes the data real-time without integrations | MVP |
| Operations overview of all turnarounds today | Manager view across stands | Stretch |
| Ground equipment conflicts (one fuel truck, two aircraft) from Assets | Strong industry depth | Stretch |
| Post-turnaround report to Confluence with delay reasons | Learning loop | Later |
| Learned task durations from history | Better forecasts over time | Later |

## B. Competitive analysis

AveoOps should not compete with camera systems or rostering suites. Its position is the coordination and forecasting layer for organisations that already run on Atlassian and cannot justify an A-CDM or computer-vision rollout.

### What FleetOps did well

From the [FleetOps Devpost summary](https://devpost.com/software/fleetops-smart-incident-reporting-for-fleet-operations) (search result only; the page blocked automated reading): when an incident is reported in any Jira Service Management project, the app analyses the work item and a Rovo agent supports deeper analysis. It was built on Forge in TypeScript, used OpenAI GPT-4o Vision alongside Rovo, and stored data in Forge storage, Jira Assets and entity properties. The team listed automating Assets schemas and sample data, and linking Assets to work items, as their hardest problems.

Lessons to apply, not copy:

- **Real-world resources in Assets.** Vehicles were objects, not text fields. For AveoOps: aircraft, aircraft types, stands and ground equipment.
- **A complete workflow, not a dashboard.** Report, analyse, act, all inside Jira.
- **AI that does things.** The agent was tied to the product's data and actions.
- **Product discipline.** They chose the idea with Jira Product Discovery and RICE scoring.

Where AveoOps can go further: FleetOps relied on an external AI service, so it cannot carry the Runs on Atlassian badge. AveoOps can stay fully on Forge and Rovo, and its core value is a time-critical forecast, a different kind of intelligence from incident triage.

### Existing turnaround products

| Product | Approach | Buyer | Gap AveoOps can use |
| --- | --- | --- | --- |
| [Assaia](https://www.airport-technology.com/contractors/airfield-safety/assaia/) | Computer vision on apron cameras; predicts off-block time minute by minute | Large hub airports, airlines | Needs cameras and integration; not a workflow tool |
| [INFORM GroundStar Turnaround](https://www.inform-software.com/en/solutions/aviation-ground-operations/aircraft-turnaround-management) | Turnaround management with live activity status and predictive AI, within a resource-planning suite | Large ground handlers and airports | Enterprise suite with long rollouts |
| A-CDM platforms (e.g. Amadeus, SITA) | Shared milestones and target off-block times between airport, airlines and ATC | Major airports under A-CDM programmes | Built for hubs; little for regional or handler-level coordination |
| Radio, phone, spreadsheets | Manual coordination | Regional airports, small handlers, business aviation | No forecast, no record, no escalation |

No Atlassian Marketplace app for aircraft turnaround was found (a single search; not exhaustive).

### Differentiation

1. **Workflow-native.** Jira holds the work, Assets holds the fleet and equipment, Rovo holds the conversation.
2. **Forecast without sensors.** Team taps on a phone drive the critical-path forecast; camera feeds or ACARS times could be inputs later.
3. **Explainable.** Every predicted delay traces to a task and a dependency.
4. **Target segment.** Regional airports, ground handlers, business-aviation operators and line-maintenance teams, where the incumbents are too heavy.

**Credibility risks with aviation judges:** no live flight-data feed, manual updates on the ramp, and safety expectations. Position AveoOps as a coordination layer that informs people, never as a control or safety system.

## C. Product architecture

One Forge app, no external services: Jira holds the work, Assets holds the physical resources, a backend schedule engine computes the forecast, Custom UI draws it, and Rovo actions expose the same engine to the agent. Everything runs on Atlassian-hosted compute and storage, which keeps the Runs on Atlassian path open.

```mermaid
flowchart TB
  subgraph Users
    M[Duty manager]
    R[Ramp teams]
    C[Rovo chat]
  end
  subgraph Forge["Forge app (Atlassian-hosted)"]
    P["Turnaround Control page<br/>Custom UI, dependency map"]
    T["Task panel<br/>UI Kit: start, complete, delay"]
    A["Ramp Controller agent<br/>Rovo agent and actions"]
    E["Schedule engine and resolvers<br/>critical path, slack, predicted off-block"]
    G["Triggers<br/>work item updated, timer"]
  end
  subgraph Site["Jira Cloud site"]
    K["Forge storage (KVS)<br/>templates, forecasts, event log"]
    S["Jira Assets<br/>aircraft, types, stands, GSE"]
    J["Jira work items<br/>turnarounds, tasks, escalations"]
  end
  M --> P
  R --> T
  C --> A
  P --> E
  T --> E
  A --> E
  G --> E
  E --> K
  E -- read as user --> S
  E --> J
  J -- events --> G
```

All three surfaces call the same engine; only the engine writes to Jira, and Assets is always read in a user's context.

### Components

| Component | Forge piece | Responsibility |
| --- | --- | --- |
| Turnaround Control page | `jira:globalPage` with Custom UI (React) | Create turnarounds, Live Dependency Map, today's overview |
| Task panel for ramp teams | `jira:issuePanel` (UI Kit is enough here) | Start, Complete, Report delay with a reason code |
| Schedule engine | Plain JavaScript module in the backend | Critical-path forecast, slack, predicted off-block time |
| Resolvers | `@forge/resolver` functions | Create turnarounds, run the engine, read and write Forge storage |
| Update listener | Product trigger on work item updated | Recompute the forecast, escalate when a threshold is crossed |
| Timer | Scheduled trigger | Flag tasks that have not started on time (interval to confirm in Phase 0) |
| Rovo agent "Ramp Controller" | `rovo:agent` + `action` modules | Status, explain delay, what-if, list at-risk departures, escalate |
| Data | Jira work items, Assets objects, Forge KVS | See the data model below |

### Data model

**Jira project "TURN"**

- **Turnaround** (parent work item): flight number, aircraft (Assets object field), stand, scheduled on-block and off-block times, predicted off-block time, status.
- **Turnaround Task** (child work item): task type, team, planned start and duration, actual start and finish, delay reason. Dependencies are Jira issue links of type "blocks", visible in standard Jira too.
- **Delay Escalation** (work item, or a JSM request if available): created by the app, linked to the turnaround, assigned to the duty manager.

**Assets schema "AveoOps Airport"** (created by hand once; see limitations)

- **Aircraft**: registration, aircraft type, operator.
- **Aircraft Type**: minimum turnaround time, the task template to use.
- **Stand**: stand number, contact or remote (remote adds bus boarding).
- **Ground Equipment**: fuel truck, belt loader, catering truck, with current stand.

**Forge KVS (key-value storage)**

- Task templates per aircraft type: tasks, standard durations, dependencies.
- Latest computed forecast per turnaround, so the map loads instantly.
- An event log per turnaround for the agent and the post-turnaround report.

### How a change flows through the system

1. A fueller taps **Complete** on the task panel; the work item updates.
2. The engine recomputes all tasks for that turnaround and stores the forecast (directly in the resolver; the product trigger is a safety net).
3. If predicted off-block time moves past the threshold (for example +5 minutes), the app creates a Delay Escalation, comments on the turnaround and updates its fields.
4. The map polls the forecast every few seconds and redraws; the critical path shifts on screen.
5. The manager asks the Rovo agent why; the agent calls the explain action, which reads the same forecast.

### System boundaries

- **Inside AveoOps:** turnaround structure, forecast, escalation rules, agent actions.
- **Inside Jira and Assets:** people, permissions, notifications, workflows, the aircraft register.
- **Outside, by design:** flight schedules (AODB), ACARS times, camera feeds. Manual entry stands in for them in the hackathon; an import action is the integration point later.

### Verified platform limitations

| Limitation | Impact | Design response |
| --- | --- | --- |
| Assets API calls with `asApp()` fail in contexts without a user (401), per [community thread](https://community.developer.atlassian.com/t/forge-apps-cannot-authenticate-to-the-assets-rest-api-cmdb-scopes-return-401-even-after-forge-install-upgrade/100939), May to Sep 2026 | Triggers cannot read Assets reliably | Read Assets with `asUser()` from the UI and resolvers; copy the fields the engine needs onto the turnaround at creation |
| Creating Assets schemas, object types and attributes via the API is rejected for apps ([ECO-1808](https://jira.atlassian.com/browse/ECO-1808), unresolved) | No automated schema setup | Create the schema by hand once and document it; seed objects with an admin action run as the user |
| AQL search returns 25 results unless paging is sent in the request body ([thread](https://community.developer.atlassian.com/t/using-a-forge-app-to-query-assets-via-aql/98401)) | Silent truncation | Put `startAt` and `maxResults` in the POST body |
| Rovo action runtime is capped at 55 s ([invocation limits](https://developer.atlassian.com/platform/forge/limits-invocation/)) | Long actions time out | Keep actions to a single engine call over stored data |
| UI Kit has no free-form drawing | The map cannot be built in UI Kit | Custom UI for the map page only, SVG drawn by our own code, no external CDN |
| Forge Realtime status not checked | No push updates assumed | Poll the stored forecast every 3 to 5 seconds |

## D. Development roadmap

Six phases from 10 to 22 December, each ending in something demonstrable, so an incomplete later phase still leaves a working product. Phase 0 is a hard gate: if Assets or Rovo fail on the site, the plan changes on day 2, not day 10.

```mermaid
gantt
  title AveoOps build, December 2026
  dateFormat YYYY-MM-DD
  axisFormat %d %b
  section Build
  Phase 0 Spikes and setup        :p0, 2026-12-10, 2d
  Phase 1 Creation and engine     :p1, 2026-12-11, 3d
  Phase 2 Map and team updates    :p2, 2026-12-13, 4d
  Phase 3 Escalation              :p3, 2026-12-16, 3d
  Phase 4 Rovo agent              :p4, 2026-12-17, 3d
  Phase 5 Polish and submit       :p5, 2026-12-19, 4d
  Deadline 12:00 PT               :milestone, 2026-12-22, 0d
```

Phases 3 and 4 overlap by a day because both depend only on the Phase 1 engine; Phase 5 starts once the MVP features are in.

### Phase 0: Foundations and spikes (10 to 11 Dec)

- **Objective:** prove the risky platform pieces before building on them.
- **Work:** confirm the site has JSM with Assets and Rovo; create the TURN project, work item types and the Assets schema by hand; spike 1, read an Aircraft object with AQL via `asUser()`; spike 2, a hello-world Rovo agent with one action; spike 3, a product trigger firing on a work item update; settle the UI and language decision.
- **Outcome and gate:** all three spikes work on the site. If Assets fails, switch to the Forge storage registry fallback.

### Phase 1: Turnaround creation and engine (11 to 13 Dec)

Status (11 Dec): **complete.** Deployed to `development` and verified live: TURN-15 was created with 12 tasks and 15 verified Blocks links; the live forecast, ≈ actual times, the read-only what-if simulation and the list all pass; Phase 0 readiness still passes. All 41 automated tests pass. Actual times are approximated from Jira status changes until Phase 2 records real ones. See [PHASE1_JIRA_FOUNDATION.md](PHASE1_JIRA_FOUNDATION.md).

- **Objective:** a turnaround exists as real Jira data with a correct forecast.
- **Work:** the A320 task template (about 12 tasks with durations and dependencies); a create form that picks the aircraft from Assets and generates the parent, children and "blocks" links; the schedule engine with unit tests for critical path and slack.
- **Outcome:** one click creates a full turnaround in Jira; the engine returns predicted off-block time.
- **Depends on:** Phase 0.

### Phase 2: Live Dependency Map and team updates (13 to 16 Dec)

Status (11 Dec): **complete.** Deployed to `development` and passed live testing. Built: the SVG Live Dependency Map, the task action drawer (Start with backdating, Complete, Report delay), recorded actual times, automatic refresh, and the ramp-team `jira:issueContext` panel. No new Forge scopes were needed. Live test 6 (duplicate delay protection) failed first; it passed after the fix (content-based duplicate detection) was redeployed. All 120 automated tests pass. Decisions:
- crews can backdate Start by 2, 5 or 10 min, computed on the server;
- starting before blockers finish needs confirmation, and the override is recorded;
- one Jira comment per delay report;
- the ramp-team panel is `jira:issueContext`.

See [PHASE2_ARCHITECTURE.md](PHASE2_ARCHITECTURE.md) (design) and [PHASE2_LIVE_MAP.md](PHASE2_LIVE_MAP.md) (implementation report).

- **Objective:** the demo centrepiece.
- **Work:** the map as SVG on a time axis, tasks coloured by state, critical path highlighted, scheduled vs predicted off-block markers, a "now" line; the task panel with Start, Complete and Report delay; polling refresh.
- **Outcome:** tapping Complete or Report delay on one screen visibly moves the forecast on another.
- **Depends on:** Phase 1.

### Phase 3: Delay propagation and escalation (16 to 18 Dec)

Status (11 Dec): **deployed to `development`; L1 passed live (TURN-28 / TURN-41); L1 to L12 automated offline** (`npm run test:phase3`). Two changes made after that deploy are committed (2d7d647) and need a redeploy if not done since: stale turnarounds get no more "delay growing" comments (a bug the automated L9 found), and at most one "delay growing" comment per 15 min (option C). Remaining live checks are read-only. See [PHASE3_ARCHITECTURE.md](PHASE3_ARCHITECTURE.md), section 11, [PHASE3_LIVE_TESTS.md](PHASE3_LIVE_TESTS.md) and [PHASE3_TEST_AUTOMATION.md](PHASE3_TEST_AUTOMATION.md).

- **Objective:** the system acts without being asked.
- **Work:** recompute on every task update; threshold rules create a Delay Escalation, comment and flag; the scheduled check flags tasks not started on time; delay reason codes.
- **Outcome:** a late task produces an escalation in Jira within seconds.
- **Depends on:** Phase 1; runs in parallel with the end of Phase 2.

### Phase 4: Rovo Ramp Controller (17 to 19 Dec)

Status (11 Dec): **complete.** Deployed to `development`; all seven live checks passed (P4-01 to P4-07). Five actions on the existing Ramp Controller agent: turnaround status, explain delay, what-if (one task slips N more minutes), at-risk departures, and create escalation. Reads run as the signed-in user; create escalation reuses the Phase 3 engine as the app and refuses below the 5-minute threshold. No new scopes. 296 tests pass. See [PHASE4_ARCHITECTURE.md](PHASE4_ARCHITECTURE.md).

- **Objective:** an agent that investigates and acts.
- **Work:** actions for turnaround status, explain delay, what-if (delay task X by N minutes), at-risk departures and create escalation; agent instructions and conversation starters.
- **Outcome:** the agent answers "why is VT-ABC late?" with the specific task and dependency, and can raise the escalation.
- **Depends on:** Phase 1 engine; Phase 3 for the escalation action.

### Phase 5: Polish, demo data and submission (19 to 22 Dec)

- **Objective:** a judge can install, understand and be impressed in 5 minutes.
- **Work:** operations overview of today's turnarounds (stretch); seeded demo data for 4 to 6 flights; empty states and errors; `forge eligibility` check for Runs on Atlassian; demo video; Devpost write-up; install link and judge access.
- **Outcome:** submitted by 21 Dec, leaving 22 Dec morning as buffer before the 12:00 PT deadline.

### MVP and later

| Scope | Items |
| --- | --- |
| MVP (must ship) | Assets-backed turnaround creation, schedule engine, Live Dependency Map, task panel, automatic escalation, Rovo agent with 4 to 5 actions |
| Stretch (if Phase 2 ends on time) | Today's overview across stands, ground equipment conflicts, what-if drawn on the map |
| After the hackathon | Confluence post-turnaround report, learned durations, flight schedule import, Forge SQL analytics, push updates |

## E. Winning strategy

AveoOps is strongest on innovation and impact and most at risk on implementation depth, because the timeline is short. Judges see a short video and write-up, so what is visible matters more than what exists. The official 2026 judging wording is not confirmed; these are the dimensions from the brief.

| Dimension | Current strength | How to make it exceptional |
| --- | --- | --- |
| Technological implementation | Medium; depends on delivery | A real critical-path engine with unit tests; Jira, Assets, triggers, Custom UI and Rovo all doing real work; no mock data paths; Runs on Atlassian eligibility shown with `forge eligibility` |
| Design | Medium | One unmistakable visual (the map), Atlassian design tokens so it looks native in light and dark mode, a ramp-friendly task panel with three big buttons, clear empty and error states |
| Potential impact | High | Quote one cost-of-delay figure and one reactionary-delay figure with sources; name the target segment; show minutes saved in the demo |
| Innovation | High | Forecast plus explanation plus action in one loop; an agent that runs what-if scenarios on a live schedule rather than summarising tickets |
| Presentation | Depends on the video | A story with one aircraft and one problem, a visible before-and-after, the agent's answer on screen, a 15-second architecture slide |

### Bonus prize targets

Aggregator sites list $1,500 bonus prizes in several areas, including Rovo agents and Marketplace-published apps (unconfirmed). The Rovo agent is in the MVP. Marketplace publishing is possible but adds listing work; decide after Phase 4.

### What to avoid

- Fake live data in the map. If something is seeded, say so in the video.
- An agent that only summarises. Every agent answer in the demo should cite a task and a time, or take an action.
- Claiming safety or regulatory compliance.

## F. Final demonstration

The demo follows one flight through one disrupted turnaround in under 5 minutes: AI 504, an A320 registered VT-ABC, scheduled 40 minutes on stand 12 (illustrative names and times).

### Scenario

1. **The problem (0:00 to 0:30).** A coordinator on a radio, five teams, one departure slot. One sentence on reactionary delay cost.
2. **Create the turnaround (0:30 to 1:00).** The duty manager picks VT-ABC from Assets; AveoOps reads its aircraft type and generates 12 linked tasks in Jira. Show the work items in a normal Jira list to prove they are real.
3. **Normal flow (1:00 to 1:45).** On a phone-sized task panel, the baggage team starts unloading and deboarding completes. The map turns tasks green and the predicted off-block time stays on schedule.
4. **The disruption (1:45 to 2:30).** Catering reports a 12-minute delay (truck at another stand). The map redraws: cleaning and boarding shift right, the critical path moves to catering, predicted off-block is now 9 minutes late. An escalation appears in Jira, assigned to the duty manager, without anyone creating it.
5. **Investigate with Rovo (2:30 to 3:30).** The manager asks the Ramp Controller agent: "Why will AI 504 leave late, and what can we do?" The agent names catering as the cause, shows the chain to boarding, and runs a what-if: start cleaning in parallel with catering in the rear galley. Predicted delay drops to 4 minutes.
6. **Act (3:30 to 4:15).** The manager accepts; the agent updates the plan and notes the decision on the escalation. The map reflects the new forecast.
7. **Close (4:15 to 5:00).** Today's overview across stands, a 15-second architecture slide (Forge, Jira, Assets, Rovo, no external services, Runs on Atlassian), and the target users.

### What must be real on screen

- Work items, links and escalations visible in standard Jira screens.
- The forecast changing because of a recorded update, not a scripted animation.
- The agent's answer naming a specific task, time and dependency.

## G. Risks and feasibility

The project is feasible in 12 days if scope stays at the MVP and the Phase 0 spikes pass. The two risks that could change the design are Assets access and time; both are tested on day 1 or 2.

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Deadline: 12 days to submit | Certain | High | Strict phase gates; MVP first; video recorded from 20 Dec |
| Assets not available on the site's plan | Unknown; check day 1 | High | Confirm the plan in Phase 0; fallback is an aircraft registry in Forge storage |
| Assets API rejects app calls without a user (401) | High for triggers | Medium | Read Assets as the user; copy needed fields onto the turnaround at creation; never read Assets in triggers |
| Assets schema cannot be created by the app | Confirmed ([ECO-1808](https://jira.atlassian.com/browse/ECO-1808)) | Low | Create the schema by hand; document it in the setup guide for judges |
| Judges cannot reproduce the Assets setup | Medium | Medium | Setup guide with screenshots; the app checks for the schema and explains what is missing |
| Rovo not enabled or out of credits on the dev site | Unknown; check day 1 | High | Spike in Phase 0; keep every agent action also reachable from the UI |
| Rovo action timeouts (55 s cap) or inconsistent agent answers | Medium | Medium | Actions read stored forecasts and return short structured text; test the demo prompts repeatedly |
| Product trigger delay makes the map lag | Low to medium | Medium | Recompute directly in the resolver that records the update; the trigger is a safety net |
| Custom UI conflicts with `AGENTS.md` (UI Kit only) | Certain | Low | Decide in Phase 0; update `AGENTS.md` |
| Forge free-tier usage | Low at demo scale (not checked against current pricing) | Low | Poll every 3 to 5 s only while the map is open |
| Aviation credibility | Medium | Medium | Realistic task sequences; position as coordination support, not a safety system |

### Questions to answer in Phase 0

- [x] Does the development site include Jira Service Management with Assets? Yes (confirmed live 2026-12-10)
- [x] Is Rovo enabled, and can a Forge agent be invoked there? Yes: Ramp Controller called its Forge action
- [x] Minimum scheduled trigger interval: five minutes (Forge CLI 16.1.0 manifest schema). Forge Realtime still not checked
- [x] UI and language decision: Custom UI for the Turnaround Control page, vanilla JavaScript (recorded in `AGENTS.md`)
- Live platform results: see [PHASE0_READINESS.md](PHASE0_READINESS.md)
- [ ] Official Codegeist 2026 rules: deadline, judging criteria, video limit, judge access requirements
- [ ] Team size and available hours

## Sources

Pages opened and read:

- [Forge apps cannot authenticate to the Assets REST API](https://community.developer.atlassian.com/t/forge-apps-cannot-authenticate-to-the-assets-rest-api-cmdb-scopes-return-401-even-after-forge-install-upgrade/100939), Atlassian Developer Community, May to Sep 2026
- [ECO-1808: Assets administrative APIs reject Forge asApp context](https://jira.atlassian.com/browse/ECO-1808), created 22 Sep 2026
- [Assets scopes for OAuth 2.0 (3LO) and Forge apps](https://developer.atlassian.com/cloud/assets/assets-rest-api-guide/scopes-for-oauth-2-3LO-and-forge-apps/), Atlassian docs
- [Using a Forge app to query Assets via AQL](https://community.developer.atlassian.com/t/using-a-forge-app-to-query-assets-via-aql/98401), Atlassian Developer Community, Jan to Feb 2026

Search results only (page not opened; facts to confirm):

- [FleetOps on Devpost](https://devpost.com/software/fleetops-smart-incident-reporting-for-fleet-operations) (blocked automated reads)
- Codegeist 2026 dates and prizes: [dapp.ing](https://dapp.ing/hackathons/codegeist-2026), [devgrantsdaily.com](https://devgrantsdaily.com/items/2026-10-28-codegeist-2026/), [Youth Works Hub](https://youthworkshub.org/34789); the official Devpost site blocked automated reads
- [Forge invocation limits](https://developer.atlassian.com/platform/forge/limits-invocation/)
- [Runs on Atlassian](https://developer.atlassian.com/platform/forge/runs-on-atlassian/) and [forge eligibility command](https://developer.atlassian.com/platform/forge/cli-reference/eligibility/)
- [INFORM aircraft turnaround management](https://www.inform-software.com/en/solutions/aviation-ground-operations/aircraft-turnaround-management)
- [Assaia on Airport Technology](https://www.airport-technology.com/contractors/airfield-safety/assaia/)
