# AveoOps Phase 2: Live Dependency Map and team updates

As of 2026-12-11 · Status: **in live testing on `development`.** Live test 6 (duplicate delay protection) failed; the fix is in section 6, implemented locally and not yet redeployed. Nothing has been committed or pushed.

Design and decisions: [PHASE2_ARCHITECTURE.md](PHASE2_ARCHITECTURE.md). Section 12 of that document lists where the code differs from the design.

## 1. What was built

| Milestone | What | Main files |
| --- | --- | --- |
| M1 | Engine constraints `notBefore` (a not-started task cannot start earlier) and `finishNotBefore` (a running task cannot finish earlier). The crew record `aveoops-task-ops` and its merge into the view, plus the pure rules for every action. | `src/engine/schedule.js`, `src/turnaround/taskOps.js`, `model.js`, `errors.js`, `jiraTime.js`, `src/config.js` |
| M2 | The task-action flow and its Forge wiring: resolvers `startTask`, `completeTask`, `reportDelay`, `getTaskActionOptions`, `getTurnaroundRevision` and `getTaskContext`. | `src/turnaround/taskActionFlow.js`, `taskActions.js`, `service.js`, `src/resolvers/turnaroundResolvers.js` |
| M3 | Map layout: time axis, rows, bars, elbow arrows, markers. Pure and unit tested. | `static/turnaround-control/src/jira-global-page/lib/mapLayout.js` |
| M4 | SVG map. Bars are coloured by state (done, running, waiting, late, overrunning) and show the plan, actual and forecast parts. The critical path is outlined. Driving and critical arrows are marked. Lines mark scheduled on-block, scheduled off-block and predicted off-block, with a red "+N min" band when late and a "Now" line. Task names stay pinned while the plot scrolls. | `turnarounds/map/*.jsx`, `styles.css` |
| M5 | The task action drawer, opened from a bar or the table's "Actions" link. Start (now, 2, 5 or 10 min ago, with a preview of the recorded time), Complete, and Report delay (reason, minutes, note). "Start anyway" when blockers are open. "Try again" re-sends the same request id. | `turnarounds/TaskActionDrawer.jsx` |
| M6 | Automatic refresh: a KVS change-token check every 5 s and a full Jira read every 30 s or when the token changes. It pauses while the tab is hidden, during a what-if and while an action runs. It backs off on errors (5, 15, 30, 60, 120 s) and shows "Live · updated hh:mm" or a retry notice. Late answers are dropped. | `lib/pollingScheduler.js`, `lib/usePolling.js`, `turnarounds/TurnaroundDetail.jsx` |
| M7 | Ramp-team panel (`jira:issueContext`, UI Kit) on each Turnaround Task in TURN. It offers the same three actions through the same resolver function. | `src/frontend/taskContext.jsx`, `manifest.yml`, `package.json` |
| M8 | Deleted-task fallback: when the task search returns 400, each task is read on its own and missing ones are skipped. Docs and the review below. | `src/turnaround/service.js`, docs |

### How one action works (server side)

`runTaskAction` in `taskActionFlow.js` runs these steps:

1. Validate the input.
2. Read the turnaround and its tasks as the user. Check the user's Jira permissions on the task: Transition, Edit and Add comments.
3. Plan the action from the task's current state. A repeated request id, or a state that already matches, returns "already recorded" and writes nothing.
4. Transition the work item if its status category must change, using the transition that leads to the right category.
5. Re-read the task and merge the change into `aveoops-task-ops`. The first writer wins; a clash returns `CONFLICT`.
6. For a delay, add one Jira comment carrying the `aveoops-delay` comment property. A retry looks for that property before posting again.
7. Bump the turnaround's change token, then return the refreshed view.

Timestamps always come from the server clock. Who did it comes from the Forge context, never from the browser.

## 2. Forge platform changes

| Change | Notes |
| --- | --- |
| New module `jira:issueContext` `aveoops-task-context` | UI Kit (`render: native`), resource `task-context`. It reuses `control-page-resolver`. Display conditions: `projectKey: TURN`, `issueType: Turnaround Task`. |
| New root dependencies | `@forge/react` ^12.6, `react` ^18.3, `@forge/bridge` (for the UI Kit panel) |
| Scopes | **None added.** Everything uses `read:jira-work`, `write:jira-work`, `read:jira-user` and `storage:app`. |
| New storage | Issue property `aveoops-task-ops`; comment property `aveoops-delay`; KVS keys `rev:<turnaroundKey>` |

Because no scopes changed, a deploy is enough; `forge install --upgrade` is not needed. The new panel appears after the deploy.

## 3. Verification

### 3.1 Automated checks (local, final run 2026-12-11)

| Check | Result |
| --- | --- |
| `npm test` | **120 / 120 pass** (41 from Phase 0/1 unchanged + 79 new, including 6 for the live test 6 fix) |
| `npm run build:ui` | Pass (CSS 16.4 kB, JS 257 kB) |
| Backend bundle with the Forge CLI's webpack config | 0 errors, 0 warnings. Exports `controlPageResolver`, `queueConsumer`, `rovoReadiness`, `scheduledHeartbeat` and `workItemUpdated`. |
| UI Kit panel bundle (`src/frontend/taskContext.jsx`) | 0 errors, 0 warnings |
| `forge lint` | No issues found |

| Test file | Tests | Covers |
| --- | --- | --- |
| `schedule.test.mjs`, `model.test.mjs`, `forecast.test.mjs`, `links.test.mjs` | 9 + 13 + 14 + 5 | Phase 1 (unchanged, all pass) |
| `phase2Forecast.test.mjs` | 8 | `notBefore` / `finishNotBefore`, recorded times beat ≈, critical path moves, no constraint = Phase 1 result |
| `delays.test.mjs` | 5 | Active delay ("latest wins"), phase, constraints |
| `taskOps.test.mjs` | 27 | Validation, offsets, state × action table, out-of-sequence, merge and first writer wins, caps, transition choice, comment ADF, dedup candidates |
| `taskActionFlow.test.mjs` | 22 | Full flow on a fake Jira: permissions, transitions, idempotent retry, partial failures, `CONFLICT`, comment dedup, revision bump, and live test 6 (duplicate delay reports) |
| `mapLayout.test.mjs` | 9 | Range, row order, bars, edges, markers, narrow mode |
| `polling.test.mjs` | 8 | No overlapping requests, change-token logic, backoff and recovery, pauses, completed mode |

### 3.2 Live checks on `development` (pending approval)

Checks L1 to L13 in [PHASE2_ARCHITECTURE.md §11.2](PHASE2_ARCHITECTURE.md) need a deploy. Most of them also need a fresh turnaround created through the app (blocker B3), which writes Jira data. Both need approval first.

## 4. Final architecture and regression review

| Area | Finding |
| --- | --- |
| Phase 1 behaviour | The create, list, forecast and what-if paths are unchanged. Without an `aveoops-task-ops` record, every view is identical to Phase 1, and the 41 Phase 1 tests pass unchanged. The what-if is still read-only and now also switches off actions and polling. |
| Pure / Forge split | All rules are in pure modules with `.js` imports and no Forge imports. `taskActions.js` is the only Forge-facing file for actions. AGENTS.md lists the new pure modules. |
| Security | All Jira calls are `asUser()`, so Jira enforces project permissions. A missing-permission pre-check fails before any write. Identity and time come from the server. Input is checked against fixed lists and bounds: offsets {0, 2, 5, 10}, delay 1 to 120 min, note at most 500 characters, request id UUID. The revision resolver returns only an opaque token. |
| Duplicate and retry safety | Request ids, state-based no-ops, re-read before merge, and the comment property make every step safe to repeat. A partial failure returns a warning, not an error, so the crew does not repeat a transition. |
| Load | A page check is one KVS read every 5 s. A full Jira read is two calls every 30 s per open page, or when something changed. Hidden tabs make no calls. Forecast cache writes happen only when the forecast changes. |
| UI Kit rule | `taskContext.jsx` imports only `@forge/react` components. The global page stays Custom UI, as AGENTS.md requires. |

### Known limitations

- Status changes made directly in Jira (the board) do not bump the change token, so they appear on the 30 s full refresh rather than within 5 s. The Phase 3 trigger will bump it.
- The `jira:issueContext` display condition matches the work type by name. Renaming "Turnaround Task" hides the panel.
- The panel refreshes on open and after its own actions, not by polling (it is a side panel in the work item view).
- Jira mobile support for `jira:issueContext` is unverified (B4). Demo on a narrow browser window.
- Viewer-role refusal (L7) needs a second account without Edit (B2).

## 6. Live test 6 failure: duplicate delay report (fixed locally)

### What happened

On `development`, the tester opened BOA (TURN-25) and submitted a delay report: *Staff not available*, 10 minutes. Then they submitted the exact same report again. AveoOps showed **Delay reports (2)**, and TURN-25 had **two** AveoOps delay comments. Expected: the repeat is recognised, and no second report or comment is created.

### Root cause

Duplicate protection for Report delay was keyed **only on the request id**:
- the planner (`planTaskAction`) and the merge (`mergeTaskOps`) looked for a stored delay with the same `requestId`;
- the comment step looked for a comment whose `aveoops-delay` property had the same `requestId`.

The request id is created **per confirmed click**: `TaskActionDrawer.jsx` and the ramp-team panel call `newRequestId()` on every submit. It is reused only for "Try again" after a network failure. So the design protected against retries and double-sends of *one* click, but the second submission was a new click with a new id. To the server it looked like a different report, so a second delay entry and a second comment were created. The tests covered only same-id retries, so they missed it.

The same gap also let two people (or two screens) report the identical delay at about the same time.

### Fix

`findDuplicateDelay` in `src/turnaround/taskOps.js` adds a **content check** next to the request-id check. A new report is a duplicate when it repeats the task's **active delay**:

| Condition | Why |
| --- | --- |
| Same phase and run (the active delay for the task's current state, reported since it entered that state) | A finish delay after the task started is a new fact |
| Same reason, same minutes | A revised estimate or a different cause is a new report |
| Same note, ignoring surrounding and repeated spaces and case | "Gate agent missing" vs " gate agent  missing" is the same report; a different note is new information |
| Submitted before the active delay's expected time (reported at + minutes) | Once it has run out, reporting it again means "still delayed" |

The reporter is not compared: the same delay reported by a second person is the same operational fact. Only the active (latest) delay is compared. Repeating an older report after a different one makes it the latest again, which changes the forecast, so it is a new report.

The check runs twice:
1. **In the planner**, before any write. The action returns `alreadyApplied` with a message such as "This delay is already reported on BOA: Staff not available, 10 min, at 10:10 UTC by Alex Kim. Nothing was added and no comment was posted. To report a new delay, change the reason, the minutes or the note." Nothing is written, no comment is posted, and the change token is not bumped. The drawer and the panel show it as an information message.
2. **In the merge**, on the record re-read just before writing. This catches an identical report saved from another screen while this request was in flight.

The request-id path is unchanged: a retry of the same click still finds its own stored delay and completes a missing comment.

### Regression tests

| Test | Proves |
| --- | --- |
| `taskActionFlow` · the same delay submitted twice (new request id) | The exact TURN-25 scenario: second result `alreadyApplied`, 1 delay, 1 comment, no extra write, no revision bump |
| `taskActionFlow` · spaces/case in the note, second person | Still one report and one comment |
| `taskActionFlow` · stored from another screen while in flight | The merge-time check: no write, no comment |
| `taskActionFlow` · legitimate separate reports | Revised minutes, another reason, a repeat after expiry, and a start → finish delay are all recorded, each with its own comment |
| `taskActionFlow` · retry of the same click | Not mistaken for a duplicate of itself; the missing comment is added once |
| `taskOps` · duplicate delay | The rule table above at unit level, including "only the active delay counts" and the merge check |

With the fix disabled, the four duplicate tests fail (reproducing the live failure). The legitimate-report and retry tests pass either way.

### Residual risk

Jira properties have no conditional update (architecture §5.2 item 5). If two identical reports are written within the few milliseconds between one request's re-read and its PUT, the later PUT can overwrite the earlier entry, although each has posted its comment. This needs near-simultaneous submissions from two devices. A possible follow-up is read-after-write verification: re-read after the PUT and re-merge if the other entry is missing.

### Re-test after redeploy

1. On a waiting task, report *Staff not available*, 10 min, and submit the same report again. The second shows "already reported", Delay reports stays at (1), and Jira has one comment.
2. Report *Staff not available*, 15 min. It is accepted as a new report with a second comment.
3. TURN-25 already holds the duplicate from the failed run; the fix does not remove it. Leave it as evidence, or delete the extra comment by hand if wanted.

## 7. Next steps (need approval)

1. Deploy to `development`: run `npm run build:ui`, then `forge deploy --non-interactive -e development`.
2. Create a fresh turnaround through the app for a "now" schedule. This writes Jira data.
3. Run L1 to L13 and record the results here.
4. Commit the Phase 2 work.
