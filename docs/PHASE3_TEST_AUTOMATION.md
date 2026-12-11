# AveoOps Phase 3: automated testing of L1 to L12

As of 2026-12-11 · Status: **all 12 live-test cases automated; 264 of 264 tests pass.** The latest results are in [PHASE3_TEST_REPORT.md](PHASE3_TEST_REPORT.md), regenerated on every run. Includes the growth-comment interval (option C, approved 2026-12-11): at most one "delay growing" comment every 15 min, see section 6 and [PHASE3_ARCHITECTURE.md](PHASE3_ARCHITECTURE.md) §5.1.1.

The live tests in [PHASE3_LIVE_TESTS.md](PHASE3_LIVE_TESTS.md) took a fresh turnaround, twelve tasks worked by hand and repeated delay reports. This suite runs the same twelve cases in about 10 seconds, with no Jira site, no network and no credentials. The live site is now needed only for a few platform facts that no fake can prove (section 5).

## 1. Commands

Run from the app root:

| Command | What it does |
| --- | --- |
| `npm run test:phase3` | Runs every automated test and prints PASS/FAIL for L1 to L12. Writes `docs/PHASE3_TEST_REPORT.md`. Exits with 1 if anything failed. |
| `npm run test:phase3 -- --no-write` | The same, without writing the report |
| `npm test` | Every test, plain output (also includes the new tests) |
| `node --test tests/phase3Live.test.mjs` | Only the 32 L1 to L12 scenario tests |

`npm test` gained `--disable-warning=ExperimentalWarning`, because the scenarios use Node's mock clock.

## 2. Audit: what already existed and what was missing

Before this work, 217 tests covered the **pure** Phase 3 modules thoroughly:
- rules and texts;
- exactly-once effects under crashes, timeouts and races (X1 to X23);
- flag ownership (F1 to F13);
- coalescing, lease, rounds and sweep selection.

They run against `tests/helpers/escalationHarness.mjs`. That harness is a fake at the level of the engine's ports, with hand-made views (`delayMin: 12`).

Three things were never tested:

1. **The Forge adapter, `src/lib/escalationPorts.js`.** These are the REST calls themselves:
   - the create body with link, assignee and proof;
   - the 400 fallbacks;
   - the B8 read-back;
   - recognising AveoOps's own comments by the app's account id.
2. **The handlers.**
   - `workItemUpdated` (event → property lookup → queue);
   - `evaluateConsumer` (Forge retries);
   - `scheduledHeartbeat` (the real sweep, its JQL and KVS prefix reads).
3. **Whole scenarios.** A crew action or board move goes through the real forecast engine, the queue and the evaluation to Jira, then to the page, over time and with sweeps.

The new suite adds exactly these. It does not repeat the unit tests; the report counts them as supporting evidence per case.

## 3. How it works

```
tests/phase3Live.test.mjs  ── L1…L12 scenarios (32 tests)
   │  crew actions, board moves, time passing
   ▼
tests/helpers/fakeJiraSite.mjs
   FakeSite   drives the REAL code as Forge does:
              resolvers (Start / Complete / Report delay), trigger with the manifest
              filter (ignoreSelf, project TURN), queue consumer with Forge retries,
              5-minute sweep, page service, what-if
   FakeJira   Jira REST v3 in memory: issues, links, comments, entity and comment
              properties, transitions, JQL key lists, Flagged field, field errors
   ▼
tests/helpers/forgeRuntime.mjs + tests/helpers/forge/*
   a Node loader hook maps @forge/api, @forge/kvs, @forge/events to in-memory fakes
   and resolves src/'s extensionless imports. The source runs unchanged.
```

- **Real code, end to end.** Only Jira, KVS and the queue are replaced. Everything else is the code that runs on the site:
  - the forecast engine;
  - the view builder;
  - the escalation engine;
  - the adapter;
  - the handlers;
  - the service.
  
  A request to a REST endpoint the fake does not know fails the test (`unhandled`), so the code cannot quietly call something new.
- **Seeded like the live data.**
  - TURN-28: AI505, VT-ABC, narrowbody, on-block 10:00Z, off-block +40.
  - Tasks TURN-29 to TURN-40; Catering is TURN-35.
  - The first escalation is therefore TURN-41, as on the site.
- **Time.** Node's mock clock (`Date` only). `site.advance(minutes)` runs queued events as they fall due, plus the sweep on every 5-minute boundary.
- **Jira's habits.**
  - `+0000` date-times;
  - 400 with `errors` per field;
  - 404 for missing properties;
  - no "issue updated" event for property changes;
  - a `Link` event on the turnaround when an escalation is linked;
  - `ignoreSelf`, which can be switched off to test the worst case.
- **Fault switches.**
  - `jira.faults` (any status, n times);
  - `options.unassignable`, `notOnCreateScreen`, `editAppliesProperties` (B8), `hasFlaggedField`, `canDeleteComments` (B9).

## 4. The twelve cases

**Automated** means the case's behaviour is proven offline against the real code. **Live** is what only the real site can show.

| Case | Automated scenarios (`tests/phase3Live.test.mjs`) | Live |
| --- | --- | --- |
| L1 | Catering 12 min at +10 gives +9: TURN-41 is created linked, assigned to the reporter, with one TURN-28 comment and the TURN-28 flag. Threshold edge: +4 gives nothing, +5 escalates. A 503 on create is retried by the queue, and one escalation exists. | Done (TURN-41) |
| L2 | The 20-min "Staff not available" report replaces the 12-min one (+19): held, then one "delay growing" comment at level 15 exactly 15 min after the escalation opened (10 is not back-filled), no second escalation. Repeated sweeps never move the 15-min interval; a later, bigger jump inside it still waits and is announced once; a 503 and a duplicate queue delivery both complete the SAME comment, not a second one. A duplicate report adds nothing. | Read TURN-41 (section 5) |
| L3 | Catering starts, so the delay drops below 5: one "within" comment, AveoOps's TURN-28 flag is removed, a person's flag on Cleaning stays, and the escalation stays open. Crossing again 1 min later: "over again" and the flag are immediate, not held; the next growth comment still waits 15 min from the crossing. | Optional |
| L4 | A person closes TURN-41. A new crossing (Refuelling finish delay) opens TURN-42 (episode 2) with its own TURN-28 comment. Closing while still over opens episode 2 at once (D2), even inside episode 1's growth interval; episode 2 starts its own 15-min interval from its own creation. | Optional |
| L5 | Water never started: not flagged at +5, flagged at the +10 sweep, with the marker. The page row and the ramp panel show it. Starting Water unflags it. | Optional |
| L6 | A hand-set flag survives the late-start cycle, start and completion, and AveoOps never writes to that item. A person removing AveoOps's turnaround flag is respected for the rest of the episode. | Optional |
| L7 | A board move triggers an evaluation, the change token moves (open pages reload), and the page shows the new state. A delay caused only by board moves still escalates. | B2 (one log line) |
| L8 | 40 creation events give 1 queue push and 1 evaluation; 4 crew actions within 30 s give 1 push. | Optional |
| L9 | With `ignoreSelf` off (AveoOps's own edits come back as events), L1 to L4 settle in at most 15 evaluations, the last writing 0. Repeated sweeps write nothing. After the active window: one settling run, then nothing. An abandoned escalated turnaround stops after the window (the bug in section 6). | B1 (readiness tab) |
| L10 | What-if at +25 min: reads only, as the user; no KVS write, no queue push, Jira byte-for-byte unchanged | None |
| L11 | Type, summary (AI505, VT-ABC, TURN-28), ADF description naming the cause, label, link visible from both sides, Flagged = Impediment, comments, JQL equivalents. The create is one request with link, assignee and proof; the flag is one edit. Fallbacks covered: unassignable reporter, link not on the create screen, B8 stepwise, no Flagged field, no comment-delete permission. | JQL on the site |
| L12 | Readiness markers (`selfGenerated`, `sweep { queued, error: null }`); Start, Complete and Report delay through the real resolvers with duplicate protection; the list's Escalated state; a TURN-15-like stale turnaround is never touched; no unknown endpoint. Plus all 122 Phase 0 to 2 tests. | Readiness tab |

## 5. Remaining manual live checks

All of these are reads. None needs a new turnaround, and none changes Jira data.

1. **L2 on TURN-41.** Open TURN-41 and check:
   - **No second Delay Escalation** is linked to TURN-28. JQL: `issuetype = "Delay Escalation" AND issue in linkedIssues("TURN-28")`.
   - Each "AveoOps: delay growing" comment shows a **different** level (15, 20, 25…). Two comments at the same level would be a failure.

   There may be **several** such comments by now. On the deployed version, an escalated turnaround that nobody updates gets one every 5 minutes (section 6, bug 1). That is not an L2 failure.
2. **B1 `ignoreSelf` (L9).** Open the readiness tab and look at the work-item trigger marker. `selfGenerated` should never be `true`. If it is, the loop guard still holds (the L9 scenario), but note it.
3. **B2 filter expression (L7).** Move any TURN-28 task on the board, then run `forge logs -e development --since 15m`. Expect `Trigger: TURN-… changed; evaluation of TURN-28 queued`.
4. **B8 (L11).** In the same logs, there must be no `switching to the stepwise mode`. If it appears, the code has already adapted (a tested fallback).
5. **L11 JQL.** `issuetype = "Delay Escalation"` finds TURN-41. `Flagged is not EMPTY` finds TURN-28 while it is over the threshold.
6. **L12 readiness tab.** The scheduled marker shows `sweep` with `error: null`.

L3 to L6 and L8 are optional live. Their behaviour is proven offline on the same code. Running them would mean closing TURN-41 or more crew actions on TURN-28, which changes live data, so they are left to you.

## 6. Bugs found

### Bug 1: an abandoned escalated turnaround gets "delay growing" comments for ever (fixed in code, not deployed)

- **Found by:** L9, "once a turnaround is past its active window, the sweep stops queueing it".
- **Symptom.** Once an escalation is open and nobody updates the turnaround, the forecast slides later with the clock, so roughly every 5 minutes the delay reaches a new 5-minute level.
  - In the simulation, TURN-41 had 9 AveoOps comments after 1 hour and 57 after 5 hours.
  - It never stops, even after the 3-hour active window.
- **Root cause.** Two parts reinforce each other:
  1. **Stale mode still allowed "worse" comments.** `restrictForStale` in `src/escalation/evaluate.js` blocked only new episodes and task flags. An escalation "in progress" kept commenting as the delay grew.
  2. **Each new comment set `attentionAt`**, its 150 s settling check. The sweep queues any turnaround with a due `attentionAt` regardless of the active window. So every comment caused the next evaluation, which wrote the next comment.
- **Fix.** `restrictForStale` now also holds back "worse" and "crossed again" comments. Recovery ("within") and unflagging still happen.
  - The last comments settle, `attentionAt` clears, and the sweep stops.
  - New tests: `stale: an open escalation whose delay keeps growing gets no more "worse" comments` (unit), and two L9 scenarios.
  - With the fix removed, three tests fail (checked).
- **Live impact now.**
  - **TURN-28 / TURN-41 run the deployed version, without the fix.** If TURN-28 is left as it is, TURN-41 gets about 12 comments an hour, and the stream continues after TURN-28's active window ends.
  - It stops when:
    - the fix is deployed (comments stop once the window has passed);
    - TURN-28's remaining tasks are completed (recovery or completion, then one "within" comment); or
    - TURN-41 is closed after the window has passed. Closing it **inside** the window while still over the threshold opens a new escalation at once (D2).

### Bug 1, resolved: the growth-comment interval (option C, approved 2026-12-11)

The design question this bug raised — D1 says to comment at every further 5 minutes, which on an untouched turnaround means almost every sweep, inside the active window too, not only after it — is now decided: **option C**, at most one "delay growing" comment every 15 minutes per escalation.

- **What it does.** Recovery, "over the threshold again" and flags are never held, only "delay growing". The interval is measured from the last notice (the escalation's creation, or its last growth or "over again" comment), by when it was **written**, never from when an evaluation happened to run, so a no-op evaluation, a retry or a duplicate queue delivery cannot move it. A jump inside the interval is still held; when it ends, one comment states the level reached by then (no back-fill). An unproven ("intended") growth comment is completed on retry, not replaced by a second one at a new level.
- **Where.** `src/escalation/rules.js` (`GROWTH_COMMENT_INTERVAL_MIN`) and `src/escalation/evaluate.js` (reads and saves each effect's written time). Full design: [PHASE3_ARCHITECTURE.md](PHASE3_ARCHITECTURE.md) §5.1.1; implementation log: §11.3.
- **Tests.** +13 (6 unit in `tests/escalationRules.test.mjs`, 2 in `tests/escalationEffects.test.mjs`, and `tests/phase3Live.test.mjs`'s L2 is now 6 scenarios instead of 1, plus one new L3 scenario and one new L4 scenario). 264/264 pass. Four mutation checks (removing the hold, not completing a pending intent, not reading comment times back, not saving them) each fail the tests meant to catch them, and are restored.
- **Live impact.** Not deployed. Once deployed, TURN-41 (if still open) stops getting a comment on every sweep and gets at most one every 15 minutes while the delay keeps growing.

### Not bugs (checked while building the suite)

- Jira's `+0000` date-times are parsed correctly everywhere the code reads them.
- With no Flagged field, the problem appears on the page banner but not in the consumer log. This is by design: the page is where it is shown.
- After the active window, one evaluation still runs to settle the last effects (reason `attention`). It is expected and writes nothing.

## 7. Files

| File | What |
| --- | --- |
| `tests/phase3Live.test.mjs` | The 32 L1 to L12 scenario tests |
| `tests/helpers/fakeJiraSite.mjs` | FakeJira (REST) and FakeSite (Forge runtime driver), seeded like TURN-28 |
| `tests/helpers/forgeRuntime.mjs` | Registers the loader and loads the real Forge-side modules |
| `tests/helpers/forge/` | `loader.mjs` (module hook) and the fakes `api.mjs`, `kvs.mjs`, `events.mjs`, `state.mjs` |
| `scripts/phase3-report.mjs` | Runs everything and maps the results to L1 to L12 |
| `docs/PHASE3_TEST_REPORT.md` | Generated report |
| `src/escalation/evaluate.js` | Bug 1 fix (`restrictForStale`) |
| `tests/escalationOrchestration.test.mjs` | +1 unit test for bug 1 |
| `package.json` | `test:phase3` script; `npm test` hides the mock-clock warning |
