# AveoOps Phase 4: Rovo Ramp Controller

As of 2026-12-11 · Status: **complete. Deployed to `development`; all seven live checks passed (P4-01 to P4-07, section 7).** 296 automated tests pass. Section 6 is the implementation log. See [AVEOOPS_PLAN.md](AVEOOPS_PLAN.md) for where this sits in the roadmap.

Phase 0 built a one-action Ramp Controller agent that only proves AveoOps's background functions ran. Phase 4 gives it the five real actions from the plan: turnaround status, explain delay, what-if, at-risk departures, and create escalation.

## 1. Decisions (approved 2026-12-11)

| # | Decision | Why |
| --- | --- | --- |
| R1 | **Create escalation refuses below the 5-minute threshold.** The action does not let a person force an escalation on a turnaround that is not actually late; it runs the same rules the automatic sweep and trigger use (`evaluateTurnaround`), and reports why nothing happened if the delay is under 5 min. | One rule decides when an escalation is warranted (Phase 3 D1), never two. |
| R2 | **Read actions run as the signed-in user (`asUser`).** Turnaround status, explain delay, what-if and at-risk departures see only what that person could see in Jira, and AGENTS.md's stated preference (`asUser` does its own authorization check) applies directly, since a real user is present. | Matches the project's general security rule; no new authorization logic needed. |
| R3 | **Create escalation still writes as the app**, even though it is triggered by a user action. It calls the exact same `evaluateTurnaround` function the automatic engine uses, with `source: 'rovo'`, through the same app-identity ports (`createEvaluatePorts`) as the sweep and trigger. | Phase 3's proof system recognises "AveoOps's own" comments only by matching the app's account id (`listAppComments`, `scanCommentEffects`). A comment written `asUser` would not be recognised as proof by a later automatic run, risking a duplicate. Reusing the same engine with the same identity keeps the single exactly-once system intact (Phase 3 D5 already says background writes are always as the app; this just adds a new *source* for the same writer, not a second writer). |

No new Forge scopes: `read:jira-work` and `write:jira-work` (already granted) cover every read and write these actions make, because they call the same service and engine functions Phases 1 to 3 already built rather than making their own Jira requests. No reinstall needed.

## 2. The five actions

Each is one Forge `action` + one `function`, following the Phase 0 pattern (`rovo-readiness`). Every handler is a thin translation from the Rovo action's `inputs` to the existing service/engine functions, plus a plain-text answer. No handler invents turnaround data: if nothing is found, it says so.

### 2.1 Turnaround lookup (shared, not its own action)

A user names a turnaround by its Jira key (`TURN-28`), flight number (`AI505`) or registration (`VT-ABC`), case-insensitively. `src/rovo/lookup.js` (pure, no Forge import):

- `matchTurnaround(items, query)` — `items` is what `listTurnarounds()` already returns. Exact key match wins outright (including when the query omits the hyphen or has different case, e.g. `turn28`). Otherwise an exact, case-insensitive match on flight number or registration wins. Otherwise substring matches on either field are offered as candidates. Returns `{ outcome: 'found', item } | { outcome: 'ambiguous', candidates } | { outcome: 'notFound' }`.

Every action below calls `listTurnarounds()` (as the user) once, then `matchTurnaround`, before doing anything else; an `ambiguous` or `notFound` outcome is reported in plain language and nothing further runs.

### 2.2 Turnaround status (`check-turnaround-status` → `rovo-turnaround-status`)

- **Input:** `query` (free text: key, flight number or registration).
- **Work:** resolve the turnaround, then `getTurnaround(key)` for the live view (not the cached list forecast, which can be a few minutes old).
- **Output:** flight, stand, aircraft; scheduled vs. predicted off-block and the delay in minutes; how many tasks are done, running, not started, and which (if any) are flagged, out of sequence or behind plan; the escalation summary if one exists.
- **Identity:** user.

### 2.3 Explain delay (`explain-delay` → `rovo-explain-delay`)

- **Input:** `query`.
- **Work:** resolve the turnaround, `getTurnaround(key)`, then **reuse `escalationCause(view)` from `src/escalation/rules.js` directly** — the exact function the automatic engine uses to name the cause in an escalation (Phase 3 §5.1). No new heuristic.
- **Output:** the root task, its reason code and reporter (if a delay was reported), or "not started on time" / "running long" if that is the cause; the predicted delay; the escalation's current state if one is open. If the forecast is on time, says so plainly instead of inventing a cause.
- **Identity:** user.

### 2.4 What-if a task slips further (`what-if-task-delay` → `rovo-what-if`)

The existing what-if (`getTurnaroundWhatIf`, Phase 2) answers "if nothing changes until time T, what will the forecast be?" The plan's Phase 4 example is different: "what if task X is delayed by N more minutes, from now?" New pure function, `simulateTaskDelay`, added to `src/turnaround/turnaroundReader.js` (already pure, already the home of the other what-if):

- Rebuilds the engine's task list **from the already-fetched live view**, not from Jira again: `{ id: row.key, durationMin: row.plannedDurationMin, predecessors: row.blockedBy.map(b => b.key), state, actualStart, actualFinish, notBefore / finishNotBefore: from row.activeDelay.expectedAt when one applies }`. This reconstructs exactly the input the live forecast was computed from, with no extra Jira call.
- For the chosen task: a **Done** task cannot be delayed (refused, explained); a **not-started** task gets `notBefore = row.forecastStart + N minutes`; a **running** task gets `finishNotBefore = row.forecastFinish + N minutes`. Both are "N minutes later than it is currently forecast to happen", so an already-delayed task is pushed further, not reset.
- Reruns `computeSchedule` (same `startAt`/`deadline`/`now` as the live forecast) and returns `{ before: view.forecast, after }`, so the action can report the change in predicted off-block, the delay, and whether the critical path moves.
- **Never writes anything.** It takes the already-read view and a hypothetical number; there is no Jira call, KVS write or queue push inside it at all (not merely "it happens to write nothing", as with the existing what-if — this function has no side-effect-capable parameter to call). It is a pure function over data already in memory.
- **Input:** `query`, `taskCode` (e.g. `CAT`), `extraMinutes`.
- **Identity:** user (only for the initial read; the simulation itself touches nothing).

### 2.5 At-risk departures (`at-risk-departures` → `rovo-at-risk`)

- **Input:** none (or an optional `query` to scope to one stand/flight, for later; V1 lists all).
- **Work:** `listTurnarounds()`, then for each item still active (`isActive` from `src/escalation/sweep.js`, reused as-is), split into:
  - **escalated** (`item.escalation.escalated`): delay, since when, escalation key;
  - **trending late**: not escalated, but `item.forecast.delayMin` is within 2 min of the 5-min threshold (i.e. ≥ 3).
- **Output:** the two groups, or "nothing at risk right now" if both are empty. Uses the cached forecast already shown on the list page; no extra per-turnaround Jira reads, so it stays fast with many turnarounds.
- **Identity:** user.

### 2.6 Create escalation (`create-escalation` → `rovo-create-escalation`)

- **Input:** `query`.
- **Work:** resolve the turnaround (the shared lookup in §2.1, `asUser`, like every other action — this is a read, not a write), then `evaluateTurnaround({ turnaroundKey, source: 'rovo', ports: await createEvaluatePorts() })` — the unchanged Phase 3 engine, with a new source tag so it is distinguishable in logs from `'trigger'`/`'sweep'`. The state record's escalation key is read before and after the call (a plain `kvs.get`, not a new code path) only to tell "created now" from "was already open" in the answer; it decides nothing.
- **Output:**
  - If the engine was busy (another evaluation holds the lease): "AveoOps is already checking this turnaround; try again in a few seconds."
  - If the resulting state is `'over'` and an escalation now exists that did not exist before the call: confirms it, with its key, and that it was linked and a comment was posted.
  - If the state is `'over'` and an escalation already existed: says so (no duplicate was made; Phase 3's exactly-once design, unchanged).
  - If the state is not `'over'` (R1): explains the current predicted delay is under 5 min and that no escalation was created, citing the cause from the same `evaluateEscalation` result if there is one building.
- **Identity:** user for the lookup (like every other action); app for everything the engine itself does (R3), matching every other automatic evaluation.

## 3. Agent

`manifest.yml`'s `rovo:agent` gains the four new actions (readiness stays) and a rewritten prompt: explains each action's purpose, says not to invent turnaround data, flights or delays, and that "create escalation" will refuse and explain if the turnaround is not actually over the 5-minute threshold. Conversation starters: "Is AveoOps ready on this site?" (kept), "What's the status of [flight/registration/key]?", "Why is [flight] running late?", "What if [task] slips another 10 minutes?", "Which departures are at risk right now?".

## 4. Tests

- `tests/rovoLookup.test.mjs`: exact key (with and without the hyphen, any case), exact flight/registration match, ambiguous substring matches, not found, an empty list.
- `tests/whatIfTask.test.mjs`: delaying a not-started task pushes its own and its successors' forecast; delaying a running task extends only what depends on it; a Done task is refused; the critical path can move; the function takes no port of any kind, so it cannot write anything by construction.
- `tests/phase4Live.test.mjs` (same `FakeSite`/`FakeJira` as Phase 3, seeded the same way): each action end to end — status and explain-delay on an escalated and an on-time turnaround; what-if-task changing nothing in Jira or KVS; at-risk listing an escalated and a trending-late turnaround and skipping a stale one; create-escalation refusing under threshold, creating exactly once at or over it, and not duplicating when called again on an already-open escalation. A lookup by flight number and by registration, and an ambiguous query, are each exercised through at least one action.

## 5. Safety

- No action transitions, closes or deletes anything; only `create-escalation` writes, and only through the already-reviewed Phase 3 engine.
- A refusal (below threshold, ambiguous lookup, not found, Done task for what-if) always explains why in plain language rather than guessing.
- What-if-task never touches Jira or storage, by construction (no ports passed in), matching the existing what-if's invariant (Phase 2/3: simulation never writes).

## 6. Implementation log (2026-12-11)

| File | What |
| --- | --- |
| `src/rovo/lookup.js` | **New, pure.** `matchTurnaround` and `describeTurnaround` (§2.1). Added to the pure-module list in AGENTS.md. |
| `src/rovo/resolveTurnaround.js` | **New.** The shared first step of every action: `listTurnarounds()` as the user, then `matchTurnaround`, returning either the turnaround or a ready-to-send message. |
| `src/turnaround/turnaroundReader.js` | **Added** `simulateTaskDelay` (§2.4). The existing what-if is unchanged. |
| `src/escalation/text.js` | `flightLabel` and `criticalPathText` are now exported (no behaviour change) so the actions word things the same way the escalations do. |
| `src/handlers/rovoTurnaroundStatus.js`, `rovoExplainDelay.js`, `rovoWhatIf.js`, `rovoAtRisk.js`, `rovoCreateEscalation.js` | **New.** One thin handler per action. |
| `src/index.js` | Exports the five handlers. |
| `manifest.yml` | Five `action` entries, five `function` entries, the agent's rewritten prompt, five new conversation starters. **No scope change.** |

**Decisions made while building:**
- **What-if rebuilds the engine input from the view**, including each task's active delay (`activeDelay.expectedAt`), so its "before" equals the live forecast with no second Jira read. The hypothetical is "N minutes later than the task is currently forecast", so slack absorbs part of it: delaying Catering by 10 min at +10 moves off-block by 9, because Catering had 1 min of slack. The tests pin this down.
- **At-risk uses the cached forecast** from the list, not a live read per turnaround. A turnaround whose forecast has never been cached is simply not listed as trending late; once escalated it is listed regardless.
- **Create escalation reads the `esc:` record before and after** the engine run, only to word the answer ("created" vs "already open").
- **Engine outcomes that cannot normally happen here** (`notATurnaround`, `skipped:noForecast`) fall through to the "under threshold" answer, which re-reads the view; they cannot occur for a key that `listTurnarounds()` just returned.

**Tests (+32, 296 in all):**

| File | Tests | Covers |
| --- | --- | --- |
| `tests/rovoLookup.test.mjs` | 6 | Key in any case, with or without the dash; exact flight or registration beats a substring; ambiguous; not found; empty query; no turnarounds; a turnaround with no flight or registration |
| `tests/whatIfTask.test.mjs` | 8 | Slack absorbing part of a delay, then the rest passing through; a delay within slack changes nothing; a big enough one moves the critical path; Done refused; unknown task, bad minutes and no forecast refused; what-if of a what-if refused; pure (input not mutated, same answer twice); an already-delayed task pushed from its own forecast |
| `tests/phase4Live.test.mjs` | 18 | Every action end to end on the Phase 3 fake site (§4), including what-if writing nothing to Jira, KVS or the queue; at-risk skipping a stale turnaround with an alarming cached forecast; create escalation refusing at +4 with no Jira write, creating TURN-41 at +9 written by the app and assigned to the reporter, reporting an already-open one, and reporting a held lease as busy; an ambiguous query refused by every action that takes one |

`tests/helpers/fakeJiraSite.mjs` gained `seedAdditionalTurnaround` and an optional `turnaround` argument on the crew helpers (existing calls unchanged); `tests/helpers/forgeRuntime.mjs` loads the five handlers.

Mutation checks (each restored afterwards):
- Create escalation never detecting an already-open escalation: 1 test fails.
- Lookup never letting an exact match win: 12 tests fail.
- What-if no longer refusing a Done task: 2 tests fail.

**Lint and deploy.** The first deploy failed `forge lint`: `create-escalation` had `actionVerb: POST`, which Forge does not accept (allowed: `GET`, `CREATE`, `UPDATE`, `DELETE`, `TRIGGER`). The same invalid value also made lint report that action as missing required properties. Changed to `CREATE`, then lint passed and the deploy succeeded.

**Live checks after a deploy** (read-only except the last, which writes only when the turnaround really is 5 min or more late):
1. Ask the agent "What's the status of TURN-28?" and "Why is AI505 running late?": the answers should match the AveoOps page.
2. "What if Catering slips another 10 minutes on TURN-28?": an answer, and no new comment, flag or property change in Jira.
3. "Which departures are at risk right now?".
4. "Create an escalation for TURN-28": if TURN-41 is still open, the agent should say it already exists and create nothing.

## 7. Live results on `development` (2026-12-11)

Run against the live test turnaround TURN-28 (AI505, VT-ABC), with escalation TURN-41 open.

| Test | Result | Evidence |
| --- | --- | --- |
| P4-01 Turnaround status | **Passed** | Named AI505 and TURN-28, with the schedule, predicted delay, critical path, task progress and the open escalation |
| P4-02 Explain delay | **Passed** | Named Refuelling (FUE) as the cause and referred to TURN-41 |
| P4-03 What-if | **Passed** | Simulated Catering slipping another 10 min; the forecast and critical path were recalculated; no Jira change |
| P4-04 At-risk departures | **Passed** | Listed AI505 as escalated |
| P4-05 Create escalation | **Passed** | Found the open TURN-41 and created nothing |
| P4-06 Duplicate protection | **Passed** | JQL: one escalation linked to TURN-28, and one Delay Escalation in the project |
| P4-07 Read-only safety | **Passed** | The what-if answer said it was read-only; the automated test (`what-if: reports the change and writes nothing`) checks Jira, KVS and the queue are unchanged |

Not exercised live: create escalation *creating* one (it needs a turnaround newly 5 min late with no open escalation), and the below-threshold refusal. Both are covered by `tests/phase4Live.test.mjs`.
