# AveoOps Phase 2: architecture for the Live Dependency Map and team updates

As of 2026-12-11 · Status: **M1 to M8 implemented locally; not yet deployed.** All automated checks pass (120 tests, UI build, bundle, `forge lint`). Deploying to `development` and the live checks in 11.2 wait for approval. Section 12 lists where the code differs from this design. The implementation report is [PHASE2_LIVE_MAP.md](PHASE2_LIVE_MAP.md).

Phase 2 makes a turnaround live. Crews record when tasks really start and finish, and report delays with a reason. The engine recomputes, and an SVG map shows the result on a time axis to everyone who has the turnaround open. This document records the decisions approved on 2026-12-11, the M0 findings from the `development` site, and the design to build against.

## 1. Approved decisions

| # | Decision | Detail |
| --- | --- | --- |
| 1 | **Backdating Start: yes, fixed options** | Start may be recorded as now, 2, 5 or 10 minutes ago. No other values and never in the future. The server computes the timestamp from its own clock. The UI shows the resulting start time before confirming. Complete always uses the server time; no backdating. |
| 2 | **Starting before blockers finish: soft block** | The first request is refused with the list of unfinished blockers. Re-sending with explicit confirmation proceeds. The override is recorded with user and time, and the warning stays on the task view permanently. |
| 3 | **Jira comment on Report delay: yes** | Exactly one human-readable comment per recorded delay: reason, minutes, reporting user, optional note. A retried request never adds a second comment. |
| 4 | **Ramp-team panel: `jira:issueContext`** | Chosen over `jira:issuePanel` because it does not need a per-item "add" click. Not implemented in Phase 2 until M7; live behaviour verified then (section 2.4). |
| 5 | **Architecture and milestones** | As proposed in the assessment: separate ops property, transition-then-record flow, pure planner, SVG layout module, two-tier polling. |

## 2. M0 findings (2026-12-11)

All checks were **read-only** GET requests to `one-atlas-mmmb.atlassian.net`, made from the signed-in browser session of a site administrator. Nothing was created, changed or deleted. Facts from Atlassian's published OpenAPI definition (`swagger-v3.v3.json`) and Forge manifest docs are marked *docs*.

### 2.1 TURN workflow

| Finding | Evidence | Consequence |
| --- | --- | --- |
| TURN is a **team-managed** (next-gen, `simplified: true`) software project | `GET /project/TURN` | One workflow per work item type, edited in project settings |
| Turnaround Task statuses: **To Do** (`new`, id 10000), **In Progress** (`indeterminate`, id 3), **Done** (`done`, id 10002). Turnaround and Delay Escalation use the same three | `GET /project/TURN/statuses` | Status category mapping in `model.js` holds; no change |
| Transitions are **global**: 11 To Do, 21 In Progress, 31 Done, available from every status, **including the current one** | `GET /issue/TURN-27/transitions` (To Do) and `TURN-21` (In Progress), with `expand=transitions.fields&includeUnavailableTransitions=true` | Any status can move to any other (reopen is possible). Posting "In Progress" to an In Progress task is accepted, so **a duplicate click does not produce a 409**: idempotency must come from our own state check and `requestId` (section 5) |
| No transition has a screen, a condition or any field (required or optional) | `hasScreen: false`, `isConditional: false`, `fields: {}` on all three | Start and Complete need no extra input. The service still refuses transitions with required fields, for other sites |
| Validators and post-functions are not visible through this API | – | A site that adds a validator would surface as a 400 from the transition POST; handled as a user-facing error |
| Done does not set a resolution on TURN-21's workflow path (TURN-21 has `resolution: null`; no Done task exists yet to confirm) | `GET /issue/TURN-21` | Not needed by AveoOps; noted only |
| `statuscategorychangedate` is returned in the **requesting user's** time-zone offset (`-0500` today; `+0530` in Phase 1) | `GET /issue/TURN-21` | `parseJiraDateTime` already handles both; recorded times will be stored in UTC |

### 2.2 Permissions for crew actions

TURN uses "TURN: Simplified Permission Scheme". The operation permissions (*docs*) and who holds them (live):

| Crew action | Jira operations | Permissions needed (*docs*) | Holders in TURN (live) |
| --- | --- | --- | --- |
| Start / Complete | `POST /issue/{key}/transitions`, `PUT /issue/{key}/properties/aveoops-task-ops` | Browse projects + **Transition issues**; Browse projects + **Edit issues** | Administrator, Member, `jira-guest-member`, app access role, and **any user with Jira access** (an application-role holder without a group: the project's access is open) |
| Report delay | `PUT …/properties/…`, `POST /issue/{key}/comment` | Edit issues; Browse projects + **Add comments** | As above, plus **Viewer** for comments |
| Read (map, polling) | `GET /issue`, `POST /search/jql`, `GET …/transitions` | Browse projects | All of the above plus Viewer |
| Permission pre-check | `GET /mypermissions?issueKey=…` | None (*docs*) | Everyone |

- **Viewer role:** can browse and comment but cannot transition or edit, so Start, Complete and Report delay must be refused for Viewers with a clear message. The pre-check in section 5 does that before anything is changed.
- **Role members today:** Administrator 1 user, Member 1 user, Viewer 0, guest 0. There is **no account without edit rights** on the site to test the refusal live (section 9, blocker B2).
- **Issue security:** a scheme exists ("TURN: Simplified…") with **0 levels**, and none of the 14 TURN work items has a security level. No issue-level security applies.
- **The test account** (the project owner) has every relevant permission, including Administer.

### 2.3 Issue property, transition and comment APIs (*docs*)

| API | Facts that shape the design |
| --- | --- |
| `PUT /rest/api/3/issue/{key}/properties/{propertyKey}` | Needs Browse projects + Edit issues. Scope `write:jira-work` (granular `write:issue.property:jira`). Value: non-empty JSON, **max 32,768**. Returns 200 updated / 201 created / 403 no edit permission. **Replaces the whole value; no ETag, version or conditional update** |
| `GET …/properties/{propertyKey}`, `GET …/properties` | Browse projects; `read:jira-work` |
| `GET /issue/{key}/transitions` | Browse projects; **returns no transitions if the user lacks Transition issues**. Each transition has `to.statusCategory`, `hasScreen`, `isAvailable`, `isConditional`, and `fields` with `expand=transitions.fields` |
| `POST /issue/{key}/transitions` | Browse + Transition issues; `write:jira-work`. **204** on success; 400, 404, **409 conflicting update**, 413, 422 |
| `POST /issue/{key}/comment` | Browse + Add comments; `write:jira-work`. 201. **The body accepts `properties`** (entity properties on the comment), which lets us tag a comment with its `requestId` |
| `GET /mypermissions` | No permission needed; `read:jira-work` |

Live: TURN-21 (Refuelling) carries one property, `aveoops-task`, of about 330 characters, with `actualStart` and `actualFinish` still `null` as Phase 1 left them.

**Conclusion: no new Forge scopes are needed.** `read:jira-work`, `write:jira-work` and `storage:app` cover every call in this design. No major-version upgrade and no reinstall are needed for M1 to M6.

### 2.4 `jira:issueContext` (*docs*; live check deferred)

From the Forge manifest reference:
- It "adds a collapsible panel under the other fields on the right side of the issue view" (new issue view only).
- It supports UI Kit (`render: native`) and a `resolver`. Properties: `key`, `resource`, `render`, `resolver`, `title`, `label`, `icon`, `status`, `displayConditions`, `dynamicProperties`.
- Context gives `issue.id`, `issue.key`, `issue.type` and `project.key` (`useProductContext` in UI Kit).
- Display conditions include `issueType`, `projectKey` and `hasIssuePermission` for issue-view modules. That they apply to this module is **implied, not stated**.
- Content renders when the panel is first expanded. Whether it starts collapsed, and whether it appears on every item without an add step, is **not stated**.
- No mention of the Jira mobile app.

By contrast, `jira:issuePanel` is confirmed to need a button click per work item, and only users who can edit the item see the button.

**Not verified live:** checking the module on the site needs a deploy, which Phase 2 M0 excluded. Live verification moves to the start of M7 (section 8). The fallback, if `issueContext` behaves badly, is the global page's narrow layout, which works in any phone browser.

## 3. Data model

### 3.1 What stays the same

- `aveoops-turnaround` on the parent, and `aveoops-task` on each task, as in Phase 1. `aveoops-task` becomes the **immutable baseline plan**: crew actions never rewrite it.
- Task state still comes from the **Jira status category**, so changes made directly in Jira (board, bulk edit, automation) still count.
- `aveoops-task.actualStart` / `actualFinish` (always `null`) stay for compatibility. The merge in 3.3 gives the ops property precedence.

### 3.2 New issue property `aveoops-task-ops` (one per task, written only by task actions)

```json
{
  "schemaVersion": 1,
  "turnaroundKey": "TURN-15",
  "actualStart": "2026-12-11T05:23:00.000Z",
  "startedBy": "<accountId>",
  "startRecordedAt": "2026-12-11T05:25:00.000Z",
  "startOffsetMin": 2,
  "actualFinish": null,
  "finishedBy": null,
  "outOfSequence": {
    "confirmedBy": "<accountId>",
    "confirmedAt": "2026-12-11T05:25:00.000Z",
    "openBlockers": ["CAT"]
  },
  "delays": [
    {
      "requestId": "6f1c…",
      "phase": "start",
      "reasonCode": "EQUIPMENT",
      "minutes": 12,
      "note": "Truck at stand 9",
      "reportedAt": "2026-12-11T05:30:00.000Z",
      "reportedBy": "<accountId>",
      "commentId": "10031"
    }
  ],
  "events": [
    { "requestId": "6f1c…", "type": "reportDelay", "at": "…", "by": "<accountId>", "outcome": "applied" }
  ]
}
```

- `startRecordedAt` is the server time of the click; `actualStart` is that minus `startOffsetMin`. Both are kept so a backdated start can always be explained.
- `outOfSequence` is set once and never cleared, so the warning "Started before blockers finished (confirmed by …)" stays on the task even after the blockers finish.
- `delays` is append-only and capped at 20 entries; `events` keeps the last 50. The worst case stays well under the 32,768 limit (about 12 KB).
- A reopened task (moved back to To Do in Jira) keeps its record. The next Start overwrites `actualStart` and `actualFinish` and logs both values in `events`.

### 3.3 Read path

- `readTaskIssues` asks for `properties: ['aveoops-task', 'aveoops-task-ops']`. This adds one key to the same `search/jql` call, so there are **no extra Jira calls**.
- `engineTasksFromIssues` merges the two properties: ops times win over the plan property's (null) fields.
- `observedActualTimes` is unchanged: recorded times win, the `statuscategorychangedate` approximation (≈) is the fallback.
- Delays map to two new optional engine inputs (section 6.2).

### 3.4 Forge KVS

| Key | Value | Written by | Read by |
| --- | --- | --- | --- |
| `forecast:<turnaroundKey>` | Latest forecast summary (unchanged from Phase 1) | Every live refresh, now only when the forecast changed | Turnaround list, later Rovo |
| `rev:<turnaroundKey>` (new) | `{ rev: "<ms>-<random>", at }` | Every task action (and the Phase 3 trigger later) | Polling change check |

KVS never holds operational truth. If it is wiped, the next refresh rebuilds everything from Jira.

## 4. API design (resolvers)

All resolvers keep the Phase 1 envelope: `{ ok: true, data }` or `{ ok: false, error, details: { code, … } }`. They are registered on the existing `control-page-resolver` function; M7's panel reuses the same function.

| Resolver | Payload | Returns |
| --- | --- | --- |
| `startTask` | `{ turnaroundKey, taskKey, requestId, startOffsetMin: 0\|2\|5\|10, confirmOutOfSequence?: true }` | `{ outcome: 'applied'\|'alreadyApplied', task, view, warnings }` |
| `completeTask` | `{ turnaroundKey, taskKey, requestId }` | Same |
| `reportDelay` | `{ turnaroundKey, taskKey, requestId, reasonCode, minutes, note? }` | Same, plus `commentId` |
| `getTurnaroundRevision` | `{ turnaroundKey }` | `{ rev }`, a KVS read only, no Jira |
| `getTurnaround`, `simulateTurnaround` | unchanged | unchanged (the view gains ops fields and new flags) |

Reason codes (fixed list): `EQUIPMENT` (equipment not available), `STAFF` (staff not available), `PREVIOUS_TASK` (waiting for previous task), `AIRCRAFT_TECHNICAL`, `PASSENGERS`, `WEATHER`, `OTHER` (note required).

## 5. Task action flow

Code: `src/turnaround/taskActions.js` (Forge calls), plus pure functions `planTaskAction`, `validateTaskActionInput`, `mergeTaskOps` and `delayCommentAdf` in `model.js`. All Jira calls are `asUser`.

```text
1. validate input (pure)                     -> VALIDATION
2. read task: status, links, both properties -> NOT_FOUND / NOT_IN_TURNAROUND
   read parent task list (membership)
3. permission pre-check: GET /mypermissions?issueKey=…
   (Transition + Edit, or Edit + Add comments)  -> PERMISSION, before any change
4. requestId already in ops.events?          -> outcome 'alreadyApplied' (no writes)
5. planTaskAction(current, action, serverNow) (pure)
      -> noop | reject(code) | steps[]
6. [Start/Complete] transition, if the current category is not already the target:
      GET transitions, pick to.statusCategory == target, refuse required fields,
      POST -> NO_TRANSITION / TRANSITION_NEEDS_FIELDS / CONFLICT
7. re-read aveoops-task-ops, merge (first writer wins), PUT
8. [Report delay] add comment (deduplicated, section 5.3)
9. bump rev:<turnaroundKey>; refreshTurnaround() -> cache forecast; return the view
```

### 5.1 Validation rules

| Action | Allowed | Refused (code) | Special cases |
| --- | --- | --- | --- |
| Start | To Do | Done (`INVALID_STATE`); offset not in {0, 2, 5, 10} (`VALIDATION`); open blockers without `confirmOutOfSequence` (`OUT_OF_SEQUENCE`, with `details.openBlockers`) | In Progress **with** a recorded start: `alreadyApplied`, "already started at 10:41 by …". In Progress **without** one (moved in Jira): record the time only, no transition |
| Complete | In Progress | To Do (`INVALID_STATE`, "Start the task first"); Done with a recorded finish: `alreadyApplied` | Done in Jira without a recorded finish: record the finish only. A finish before the recorded start cannot happen, because the start is at most `now` |
| Report delay | To Do (phase `start`) or In Progress (phase `finish`) | Done (`INVALID_STATE`); `minutes` not an integer 1–120; reason not in the list; `OTHER` without a note; note over 500 characters (`VALIDATION`); more than 20 delays on the task | – |
| All | – | Malformed keys or `requestId` (UUID format); task not in the turnaround's task list or with a different `turnaroundKey` (`NOT_IN_TURNAROUND`); turnaround not fully set up (`INVALID_STATE`) | – |

- `accountId` always comes from the resolver `context`, never from the payload.
- Every time is computed on the server: `actualStart = serverNow − startOffsetMin`, `actualFinish = serverNow`, `reportedAt = serverNow`.

### 5.2 Duplicate-click protection

1. **UI:** the task's action buttons are disabled while its request is in flight. One `requestId` (`crypto.randomUUID()`) is created per confirmation and reused for any automatic retry.
2. **Server, by `requestId`:** if `events` already contains the ID, the action returns `alreadyApplied` without writing.
3. **Server, by state:**
   - Start on a task with a recorded start, or Complete on a task with a recorded finish, is a no-op.
   - M0 showed that TURN's global transitions accept a move to the current status, so we **never post a transition when the task is already in the target category**.
   - A concurrent change that Jira does flag (409) is re-read and reported as `CONFLICT`, or as `alreadyApplied` if the other change did the same thing.
4. **Server, by content (Report delay only; added after live test 6, see [PHASE2_LIVE_MAP.md §6](PHASE2_LIVE_MAP.md)):** the `requestId` only covers a retry of the *same* click. A new click repeating the task's active delay (same phase and run, same reason, same minutes, same note ignoring spaces and case, before its expected time) returns `alreadyApplied`: nothing is written and no comment is posted. This check runs in the planner and again on the re-read record. A different reason, minutes or note, a report after the earlier one ran out, or a report after the task changed state is still a new report.
5. **Remaining window:** properties have no conditional update (section 2.3). Two users acting within the few milliseconds between step 7's re-read and PUT can still overwrite each other's `events` entry. The timestamps stay correct because first-writer-wins is applied on each re-read. This is accepted and documented, not locked.

### 5.3 Report delay and its single comment

0. If the report repeats the active delay (5.2 item 4), stop: `alreadyApplied`, no write, no comment.
1. Append the delay (with `commentId: null`) to the ops property. **This is the operational record:** from now on, the forecast includes the delay.
2. Look for an existing comment for this `requestId`: `GET /issue/{key}/comment?expand=properties&orderBy=-created&maxResults=50`, matching the comment property `aveoops-delay.requestId`.
3. Only if none is found: `POST /issue/{key}/comment` with an ADF body built from plain-text nodes (no markup injection) and `properties: [{ key: 'aveoops-delay', value: { requestId, turnaroundKey } }]`.
4. Write `commentId` back into the delay entry.

If step 3 fails, the action still succeeds with a warning ("Delay recorded; the Jira comment could not be added: …"). A retry with the same `requestId` skips step 1, finds no comment in step 2 and adds it. If step 4 fails, a retry finds the comment in step 2, so a comment is **never duplicated**.

Comment text, for example:
> AveoOps delay report: Catering, 12 min, equipment not available. Reported by Alex Kim at 10:30 UTC. Note: Truck at stand 9. Expected start no earlier than 10:42 UTC.

### 5.4 Error handling

| Code | Cause | Message to the user | Changes made |
| --- | --- | --- | --- |
| `VALIDATION` | Bad input | The specific field | None |
| `PERMISSION` | Pre-check failed, or Jira 403 | "You need the Transition and Edit permissions in TURN to start tasks." | None |
| `NOT_FOUND` / `NOT_IN_TURNAROUND` | Deleted task, no Browse permission, wrong turnaround | Which key and why | None |
| `INVALID_STATE` | Action not allowed in the current status | Current status, and who changed it last if known | None |
| `OUT_OF_SEQUENCE` | Open blockers, not confirmed | The blockers by name; the UI offers "Start anyway" | None |
| `NO_TRANSITION` / `TRANSITION_NEEDS_FIELDS` | Workflow on another site | Which transition and which fields | None |
| `CONFLICT` | Jira 409, or state changed mid-action | "Someone else just updated this task." The UI refreshes | None or partial; a retry is safe |
| `PARTIAL` (warning, `ok: true`) | Transition done but property write failed; or comment failed | "Status updated; recorded time will be retried" / comment warning | The task shows ≈ times until a retry |
| `UNEXPECTED` | Anything else | Logged (`forge logs`), short message | As far as it got; a retry is safe |

**Order of writes:** the transition comes before the property. A failure in between leaves a correct status with an ≈ time seconds off. A retry then records only the time, because the planner sees "In Progress without a recorded start".

## 6. Effect on the forecast

### 6.1 Start and Complete

Recorded `actualStart` / `actualFinish` replace the ≈ approximations, so the forecast becomes exact and the ≈ marker disappears for that task.
- A late start pushes all successors.
- An early finish frees them.
- A backdated start moves the expected finish earlier by the offset.

### 6.2 Report delay (engine extension)

`computeSchedule` gains two optional per-task inputs. Both default to "no constraint", so every existing test keeps passing unchanged.

| Input | Applies when | Engine rule |
| --- | --- | --- |
| `notBefore` | Not started | `start = max(readyAt, now, notBefore)` |
| `finishNotBefore` | In progress | `finish = max(actualStart + duration, now, finishNotBefore)` |

`model.js` derives them from the **latest** delay whose `phase` matches the current state. The value is `reportedAt + minutes`. Once a task actually starts, its start delays stop applying; once it finishes, all delays stop applying. The rest is automatic: the forward pass pushes successors, the backward pass recomputes slack, and the critical path moves.

Example (demo scenario): Catering reports 12 min at +10 → `notBefore` = +22. With the template's 9-minute catering, it finishes at +31, so boarding waits for it. Predicted off-block moves to about +49 (9 min late), and the critical path becomes CAT → BOA → DOC → PSH, matching the Phase 1 engine test.

### 6.3 New view fields and flags

- **Per task:** `startedBy`, `finishedBy`, `startOffsetMin`, `delays` (latest first), `activeDelay`, `outOfSequenceConfirmed`.
- **New flags:**
  - `delayReported`;
  - `outOfSequence`, which now has two forms: *live* (blockers still open) and *confirmed* (persisted from the ops property, even after the blockers finish).
- **Per turnaround:** `revision`, so the browser can skip redundant refreshes.

## 7. Frontend architecture

### 7.1 Dependency map (SVG, no library)

```text
static/turnaround-control/src/jira-global-page/
  lib/mapLayout.js              pure: (view, widthPx, nowMs) -> layout; explicit .js imports, tested in tests/
  lib/usePolling.js             hook over a plain, testable scheduler
  turnarounds/map/
    DependencyMap.jsx           ResizeObserver width, memoised layout, selection, legend
    TimeAxis.jsx                5- or 10-minute ticks, viewer's local time
    DependencyEdges.jsx         drawn first; elbow paths; arrowhead <marker>; driving/critical styling
    TaskBar.jsx                 <g role="button" tabIndex=0 aria-label>; ghost baseline bar + actual (solid) + forecast (hatched)
    TimeMarkers.jsx             on-block, scheduled off-block (dashed), predicted off-block, delay band "+9 min"
    NowLine.jsx                 own 30 s tick, corrected by the server clock offset
    MapLegend.jsx
  turnarounds/TaskActionDrawer.jsx   Start (offset picker + preview), Complete, Report delay; out-of-sequence confirm
```

- **Time range:** from the earliest of on-block, first forecast start and now, to the latest of scheduled off-block, predicted off-block and now. Padded by 5 minutes on each side.
- **Rows:** one per task in a **stable order** (baseline planned start, then code). Rows never jump on refresh.
- **Colours:** CSS classes using `var(--ds-…)` design tokens, so light and dark mode both work.

  | State | Colour |
  | --- | --- |
  | Done | success |
  | Running | information |
  | Not started | neutral |
  | Late start / behind plan | warning |
  | Overrunning | danger |
  | Delay reported | warning, with an icon |

- **Critical path:** critical bars get a strong outline. An edge is *driving* when the successor's forecast start equals the predecessor's finish (±0.5 min); driving edges between critical tasks are bold.
- **What-if:** the same components draw the simulated view in the existing dashed "sim" style.
- **Responsive:** the SVG fills the card. Below 8 px per minute it scrolls horizontally with a sticky label column. The task table stays below as the accessible, text-only view.
- **Clock:** the offset between the server's `computedAt` and the browser's receive time corrects the now line and the Start preview.

### 7.2 Start preview (decision 1)

The drawer shows "Start will be recorded as **10:39** (2 min before you confirm)", using the skew-corrected clock. The resolver's answer gives the authoritative recorded time, which is shown in the confirmation message.

### 7.3 Polling

| Tier | What | When |
| --- | --- | --- |
| Change check | `getTurnaroundRevision` (KVS only) | Every 5 s |
| Full live refresh | `getTurnaround` (2 Jira calls) | When the revision changes; every 30 s regardless (direct Jira edits, time passing); when the tab becomes visible; after the user's own action (its response already holds the view) |

Rules:
- One request in flight at a time (chained `setTimeout`).
- Stale responses are dropped (sequence numbers).
- Background refreshes don't show the loading state.
- The selected task, open drawer and form inputs survive refreshes.
- **Paused** while the tab is hidden, while a what-if is shown, and while an action is in flight.
- Backoff on errors (5 → 15 → 30 → 60 s, max 120 s) with "Last updated hh:mm:ss" turning "stale" after two misses.
- Every 120 s once the turnaround is Completed.

Load per open viewer is about 0.2 Forge invocations per second, and about 4 Jira calls per minute plus 2 per real change.

## 8. Security considerations

- **User identity everywhere:**
  - Every Jira call is `asUser`, so Jira enforces Browse, Transition, Edit and Add comments for the person acting.
  - `asApp` is used only for KVS (`storage:app`), which stores no personal data beyond what Jira already shows.
- **Server-side truth:**
  - Timestamps, `accountId` and delay phase are decided by the backend.
  - The browser sends only an offset from a fixed list, a reason code, minutes and a note.
- **Input hardening:**
  - Keys (`^[A-Z][A-Z0-9_]+-\d+$`) and the UUID `requestId` are checked before they reach JQL or a URL.
  - The note is plain text inside an ADF text node.
  - Bounded lengths and enumerations.
- **Membership check:** a task must belong to the turnaround named in the request, so a crafted payload cannot act on an unrelated work item through AveoOps. Jira permissions still apply on top.
- **Permission pre-check** before the first write, so a Viewer never leaves a half-done action.
- **Known limit:** any user with Edit permission can also change `aveoops-task-ops` directly through the REST API. AveoOps treats Jira permissions as the trust boundary, as Phase 1 does for the plan property.
- **Revision endpoint:** returns only an opaque change token for a valid key, nothing about the work item.
- **Runs on Atlassian:** no egress, no external services, no new scopes. Everything runs on Forge compute, Forge KVS and the Jira REST API.

## 9. Blockers and open points

| # | Item | Impact | Proposed handling |
| --- | --- | --- | --- |
| B1 | `jira:issueContext` not verified live (needs a deploy) | M7 design detail only | Verify first thing in M7 with a minimal deploy to `development`; fall back to the global page's narrow layout if needed |
| B2 | No TURN account without Edit/Transition rights | Live test of the permission refusal (L7) cannot be done | Project owner adds a test user with the Viewer role, or the test stays automated only |
| B3 | Only one turnaround (TURN-15) exists, scheduled 11 Dec 05:25 UTC (in the past) | Live tests need a turnaround happening "now" | Create fresh turnarounds through the app during M2 live testing (normal app use; approval at that time) |
| B4 | Jira mobile support for `issueContext` unknown | Demo on a phone | Demo with a narrow browser window |
| – | Phase 1 risk "task deleted by hand" | Becomes more visible with polling | Fixed in M8 |

## 10. Implementation milestones

| # | Milestone | Main files | Done when |
| --- | --- | --- | --- |
| M0 | Live checks (this document) | – | **Done 2026-12-11** |
| M1 | Engine `notBefore` / `finishNotBefore`; ops property merge; `planTaskAction`, validators, `mergeTaskOps`, `delayCommentAdf` | `src/engine/schedule.js`, `src/turnaround/model.js`, `src/config.js`, tests | `npm test` green, all 41 existing tests unchanged. **Done (local)** |
| M2 | `taskActions.js`; resolvers `startTask`, `completeTask`, `reportDelay`, `getTurnaroundRevision`; temporary buttons in the task table | `src/turnaround/taskActions.js`, `service.js`, `turnaroundResolvers.js`, `TurnaroundDetail.jsx` | Deployed to `development`; recorded times live (L1–L6). **Done (local); live part pending deploy** |
| M3 | `mapLayout.js` + tests | `static/…/lib/mapLayout.js`, `tests/mapLayout.test.mjs` | Layout tests green. **Done** |
| M4 | SVG map components | `static/…/turnarounds/map/*` , `styles.css` | Map above the table, light and dark. **Done (local)** |
| M5 | Task action drawer replaces the M2 buttons | `TaskActionDrawer.jsx` | Actions from the map. **Done (local)** |
| M6 | Polling | `lib/usePolling.js`, `TurnaroundDetail.jsx` | Two-browser check (L3). **Done (local); L3 pending deploy** |
| M7 | `jira:issueContext` UI Kit panel reusing the resolvers (B1 first) | `manifest.yml`, `src/frontend/taskContext.jsx`, root `package.json` (`@forge/react`) | Actions from the work item view. **Done (local); live check pending deploy** |
| M8 | Deleted-task fallback; `PHASE2_…` report; full live verification | `service.js`, docs | Phase 2 sign-off. **Code and docs done; live verification pending deploy** |

Each milestone ends with `npm test`, `npm run build:ui`, the backend bundle check and `forge lint`. Deploys happen only when approved.

## 11. Tests

### 11.1 Automated (`npm test`)

| Area | Tests |
| --- | --- |
| Engine | `notBefore` delays a task and its successors; `finishNotBefore` extends a running task; critical path moves to the delayed task; recorded times beat ≈; no constraint = Phase 1 results |
| Model | Ops merge and precedence; the validation table in 5.1 for every state × action; offsets only {0, 2, 5, 10}; out-of-sequence confirm and persistence; delay phase and "latest wins"; delay cap; `requestId` → `alreadyApplied`; first writer wins on re-read; comment ADF contents and escaping |
| Task actions (fake Jira) | Transition picked by category and skipped when already there (global transitions, from M0); required fields refused; permission pre-check stops before writes; transition OK then property fails → retry records only the time; 409 → `CONFLICT`; comment dedup across the three failure points of 5.3; revision bumped |
| Map layout | Range includes now and predicted off-block; stable row order across refreshes; edge geometry; driving and critical edges; narrow-width mode |
| Polling scheduler | No overlapping requests; stale response dropped; backoff and recovery; paused while hidden or in what-if |

### 11.2 Live on `development` (by hand)

| # | Check |
| --- | --- |
| L1 | Start → status In Progress, recorded time (no ≈), `aveoops-task-ops` written |
| L2 | Start with "5 min ago" → preview matches the recorded start |
| L3 | Two browsers: Complete in one appears in the other within about 5 s |
| L4 | Double-click Start → one transition, one timestamp, one event |
| L5 | Catering +12 min → one Jira comment, forecast late, critical path CAT → BOA → DOC → PSH; retry adds no comment |
| L6 | Start with open blockers → warning; confirm → recorded override, warning persists after the blockers finish |
| L7 | Viewer account → clear refusal, nothing changed (needs B2) |
| L8 | Status changed on the Jira board → map updates within 30 s, ≈ shown |
| L9 | Reopened task → history kept, new start recorded |
| L10 | Tab hidden → no invocations in `forge logs` |
| L11 | What-if still isolated while polling |
| L12 | Dark mode, 375 px width, keyboard only |
| L13 | Phase 0 readiness and Phase 1 create/forecast/list unchanged |

## 12. Implementation notes (where the code differs from this design)

| Area | Design | As built | Why |
| --- | --- | --- | --- |
| Pure task-action code | In `model.js` | Split into `src/turnaround/taskOps.js` (rules, merge, ADF), `taskActionFlow.js` (the step-by-step flow with injected ports), `errors.js` and `jiraTime.js`; `model.js` re-exports the old names | Avoids an import cycle and keeps the flow testable with a fake Jira; `taskActions.js` holds only the Forge wiring |
| M2 temporary buttons | Buttons in the task table | Skipped: M5's drawer was built straight away | The table instead has an "Actions" link that opens the drawer |
| Comment dedup on retry (5.3) | `expand=properties` on GET comments | Read the newest 50 comments, keep those by the same author created since the report, then GET the `aveoops-delay` comment property of each | The comments API does not return properties with `expand` (swagger check in M0); only `renderedBody` is accepted |
| `getTurnaroundRevision` payload | `{ turnaroundKey }` | `{ key }` | Same shape as `getTurnaround` |
| Revision on direct Jira edits | Phase 3 trigger | Not bumped yet; direct Jira edits appear on the 30 s full refresh | As planned |
| Forecast cache writes | Unchanged from Phase 1 | Written only when the predicted off-block, delay, critical path or state changed | Polling refreshes would otherwise write KVS every 30 s per open page |
| Deleted-task fallback (M8) | – | `readTaskIssues` falls back to reading each task on its own (4 at a time, 404s skipped) when the search returns 400 | A task deleted by hand no longer breaks the whole turnaround |
| Panel file | `src/frontend/taskPanel.jsx` | `src/frontend/taskContext.jsx`, module key `aveoops-task-context`, resource `task-context` | Named after the module |
| `getTaskContext` key | Payload | Payload `taskKey`, falling back to `context.extension.issue.key` | The panel always sends it; the fallback costs nothing |
| Duplicate delay reports | `requestId` only (5.2) | `requestId` **plus** content match against the active delay (5.2 item 4) | Live test 6 on TURN-25: the same report submitted twice created two reports and two comments, because each click has a new `requestId` |
| Root dependencies | `@forge/react` | `@forge/react` 12, `react` 18 and `@forge/bridge` added to the root `package.json` | The UI Kit panel is bundled from the root |

