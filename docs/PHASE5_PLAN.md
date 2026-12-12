# AveoOps Phase 5: polish, demo data and submission

As of 2026-12-11 · Status: **code done (5.1, 5.2) and documents drafted (5.3, 5.4, 5.6); 302 tests pass; not deployed.** 5.5, 5.7 and 5.8 are yours. Roadmap: [AVEOOPS_PLAN.md](AVEOOPS_PLAN.md), section D.

Objective (from the plan): a judge can install, understand and be impressed in 5 minutes.

## 1. Decisions (approved 2026-12-11)

| # | Decision | Why |
| --- | --- | --- |
| P1 | **Demo data comes from a runbook**, created through the real AveoOps create form and crew actions, not from a seed function. | No new code that writes Jira data in bulk, nothing a judge could trigger by accident, and every demo record is produced by the product itself. |
| P2 | **The demo script is rewritten to match what is built.** The agent explains the delay, runs a what-if, lists at-risk departures and confirms the escalation. It does not change the plan. | Section F's steps 5 and 6 had the agent rewiring dependencies and commenting on the escalation. That is a new write capability, too risky this close to the deadline, and nothing on screen should be scripted beyond what the product does. |
| P3 | **A small operations overview** on the existing Turnarounds list: counts of today's active turnarounds that are on time, trending late and escalated, each clickable to filter the list. | It is the demo's closing shot. It reuses the cached forecast and escalation summary the list already loads, so it adds no Jira call. |

## 2. Work items

| # | Item | Who | Notes |
| --- | --- | --- | --- |
| 5.1 | Empty states and error messages | Claude | **Done** (section 3) |
| 5.2 | Operations overview (P3) | Claude | **Done** (section 4) |
| 5.3 | Demo-data runbook (P1) | Claude writes, you run | **Written:** [PHASE5_DEMO_RUNBOOK.md](PHASE5_DEMO_RUNBOOK.md). 4 flights; the timings were checked against the real engine |
| 5.4 | Rewritten demo script (P2) | Claude | **Done:** runbook section 4; plan section F now summarises it |
| 5.5 | `forge eligibility` (Runs on Atlassian) | You run, Claude records | Not run (the CLI is not logged in from Claude's side) |
| 5.6 | Devpost write-up draft | Claude drafts, you edit | **Drafted:** [DEVPOST_DRAFT.md](DEVPOST_DRAFT.md); fill in the bracketed items |
| 5.7 | Demo video | You | Follows 5.4 |
| 5.8 | Install link and judge access | You | Developer console distribution; judges need a site with JSM, Assets and Rovo |

## 3. UI audit and fixes (5.1)

A read-only audit of every screen's empty, loading and error states found 11 gaps. Fixed:

| # | Gap | Fix |
| --- | --- | --- |
| 1 | No error boundary: one render bug left a blank page | `components/ErrorBoundary.jsx` around each tab: a plain message and "Try again"; switching tabs resets it |
| 2 | An unexpected server error showed raw internal text ("Cannot read properties of undefined…") | `turnaroundResolvers.js`: a plain sentence with a time reference; the full error goes to `forge logs` |
| 3 | If the delay reasons failed to load, "Report delay" could never be used, with no explanation | The drawer says why and offers "Try again" (the old comment claimed a fallback that did not exist) |
| 4 | The readiness tab ignored a failed read and kept showing "Not yet" | It shows that the read failed and that the statuses may be out of date |
| 5 | Polling only ever said "Retrying…" | After two failures it shows the reason (for example a removed permission). `pollingScheduler` keeps `lastError`; covered by `tests/polling.test.mjs` |
| 6 | A turnaround with no tasks showed empty table headers and an empty map | A message explains; the map is hidden |
| 7 | Ramp panel: one failed refresh replaced the whole panel and hid the action's result | The panel keeps what it showed and adds a warning with "Try again" |
| 8 | Ramp panel: endless spinner without a work item key | A sentence saying where the panel works |
| 9 | A cut-off aircraft list looked complete | A notice says only the first N aircraft are listed |
| 10 | The empty list said "Create one" while creating was blocked | The text depends on whether setup passed |
| – | Ramp panel field errors were plain text | UI Kit `ErrorMessage` |

Not changed: a failed "Open in Jira" link still does nothing visible (`TurnaroundDetail.jsx`, `openInJira`). It is rare and low impact.

## 4. Operations overview (5.2)

- `src/turnaround/overview.js` (new, pure) decides each turnaround's group:
  - inactive (outside the sweep's window, or completed);
  - escalated;
  - trending late (3 min or more);
  - on time;
  - no forecast yet.
- `listTurnarounds()` adds `overviewGroup` to each item and returns the counts. The Rovo at-risk action now uses the same groups, so the page and the agent cannot disagree.
- The Turnarounds list shows four tiles (Active now, Escalated, Trending late, On time). Each tile filters the list; a "Show all" link clears the filter.
- It adds no Jira call: it uses the cached forecasts the list already reads.

## 5. Tests

302 pass (+6):
- `tests/overview.test.mjs` (4): the group boundaries, early counting as on time, no forecast, the active window and completed, and the counts.
- `tests/phase5Live.test.mjs` (2): the page's groups and the agent's at-risk answer agree on the same three turnarounds, and nothing is active hours later.
- `tests/polling.test.mjs`: `lastError` is kept and cleared.

Also checked:
- `npm run build:ui` builds.
- The backend and UI Kit bundle check reports 0 errors and 0 warnings.
- `forge lint` was not run from Claude's side, because the CLI is not logged in.

## 6. Before deploying

1. `npm run build:ui`
2. `forge lint`
3. `forge deploy --non-interactive -e development` (no new scopes, so no reinstall)
4. Check on the site:
   - the overview strip and its filter on the Turnarounds list;
   - the Rovo at-risk answer still names the same turnarounds as the strip.
