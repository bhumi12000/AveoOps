# AveoOps Phase 3: automated test report

Generated 2026-12-11 11:33 UTC by `npm run test:phase3` · Node v22.23.4 · **264/264 tests passed** · Overall: **PASS**

Every case runs the real AveoOps code (crew actions, Jira trigger, queue consumer, escalation engine, Forge adapter, sweep, page service) against an in-memory Jira site seeded like the live test data (TURN-28, AI505, VT-ABC; first escalation TURN-41). No real site, network or credentials are used. See [PHASE3_TEST_AUTOMATION.md](PHASE3_TEST_AUTOMATION.md) for how it works.

| Case | Result | Scenario tests | Unit tests | What it checks | Still needs the live site |
| --- | --- | --- | --- | --- | --- |
| L1 | **PASS** | 3/3 | 9/9 | First escalation at a predicted delay of 5 min | Done on the site (TURN-41). Nothing more needed. |
| L2 | **PASS** | 6/6 | 2/2 | Worse delay: comment on the existing escalation, no duplicate | Read TURN-41: one "delay growing" comment per new 5-min level, no second Delay Escalation for TURN-28. |
| L3 | **PASS** | 2/2 | 3/3 | Recovery: only AveoOps flags removed, escalation stays open | Optional: the same logic ran here against the real code. |
| L4 | **PASS** | 3/3 | 4/4 | Closed escalation + new crossing = new episode | Optional (needs closing an escalation on the site: your call). |
| L5 | **PASS** | 1/1 | 5/5 | Task not started 5 min after plan is flagged | Optional: the real 5-min scheduled trigger cadence. |
| L6 | **PASS** | 2/2 | 6/6 | Human flags are never removed | Optional. |
| L7 | **PASS** | 2/2 | 10/10 | Jira task changes reach the forecast and the page | B2: a log line "Trigger: TURN-… changed" after a board move (event delivery and filter expression). |
| L8 | **PASS** | 2/2 | 2/2 | Queue coalescing | Logs during a real create: one evaluation, the rest "already queued". |
| L9 | **PASS** | 4/4 | 61/61 | No infinite processing or escalation loop | B1: `selfGenerated` in the trigger marker after AveoOps flags something (readiness tab). |
| L10 | **PASS** | 1/1 | 2/2 | What-if never writes | None: the what-if is the same read-only code path. |
| L11 | **PASS** | 7/7 | 12/12 | Escalations, links, comments and flags visible in Jira | JQL on the site: `issuetype = "Delay Escalation"` and `Flagged is not EMPTY`. |
| L12 | **PASS** | 5/5 | 122/122 | Readiness and Phase 0 to 2 regression | Readiness tab on the site: the scheduled marker shows `sweep { queued, error: null }`. |

## Scenario tests

- ✅ L1: the first escalation opens when the predicted delay reaches 5 min, with link, assignee, comment and flag
- ✅ L1: exactly at the threshold: +5 opens an escalation, +4 does not
- ✅ L1 (resilience): Jira answers 503 on the create: the queue retries and exactly one escalation exists
- ✅ L2: a worse delay 2 min after the escalation opened is held; ONE comment exactly 15 min after the opening
- ✅ L2: repeated sweeps never move the interval; the next comment comes 15 min after the previous one
- ✅ L2: a large jump inside the interval is still held, then announced once at the level reached
- ✅ L2: the interval survives a retry: a 503 on the comment is retried and completes the SAME comment
- ✅ L2: duplicate queue deliveries of the same evaluation post the comment once
- ✅ L2: the same report submitted again adds no delay, no comment and no escalation
- ✅ L3: back under 5 min: one "within" comment, AveoOps removes only its own flag, the escalation stays open
- ✅ L3: over the threshold again 1 min after recovering: "over again" and the flag are immediate; growth waits 15 min from it
- ✅ L4: a person closes the escalation; crossing 5 min again opens a NEW escalation (episode 2)
- ✅ L4: closed while still over 5 min: the next evaluation opens episode 2 straight away (D2)
- ✅ L4: a new episode opens at once, even inside the previous interval, and starts its own interval
- ✅ L5: a task not started 5 min after its planned start is flagged by the sweep, shown, and unflagged once started
- ✅ L6: a flag set by a person is never removed or rewritten by AveoOps (late start, start, completion)
- ✅ L6: a person removes AveoOps's turnaround flag: not flagged again in that episode
- ✅ L7: a task moved on the Jira board reaches the forecast, and open pages are told to reload
- ✅ L7: a delay caused only by board moves (no AveoOps action) still escalates
- ✅ L8: the ~40 events of creating a turnaround become ONE queued evaluation
- ✅ L8: four crew actions within 30 s queue one evaluation
- ✅ L9: even if Jira sent AveoOps's own edits back (ignoreSelf off), L1 to L4 settle without a loop
- ✅ L9: repeated sweeps of an unchanged turnaround evaluate but write nothing
- ✅ L9: once a turnaround is past its active window, the sweep stops queueing it
- ✅ L9: an abandoned escalated turnaround: no comments after the active window, then the sweep stops for good
- ✅ L10: what-if on the escalated turnaround writes nothing to Jira, KVS or the queue
- ✅ L11: what Jira shows: the escalation's type, summary, description, label, link both ways, comments and JQL
- ✅ L11 (request contract): the escalation is created in ONE request with link, assignee and proof; the flag in ONE edit
- ✅ L11 (fallback): reporter cannot be assigned: created unassigned (the description says so), still linked
- ✅ L11 (fallback): links not allowed on the create screen: created, then linked by a second call
- ✅ L11 (fallback B8): Jira ignores properties on an edit: AveoOps switches to the stepwise mode once and stays correct
- ✅ L11 (fallback): no Flagged field on the site: escalations still work, no flag writes
- ✅ L11 (fallback B9): comments cannot be deleted: nothing breaks on a normal run
- ✅ L12: readiness markers: the trigger records selfGenerated, the sweep records { queued, error: null }
- ✅ L12: Phase 2 crew actions through the real resolvers: Start, Complete, Report delay and duplicate protection
- ✅ L12: the turnaround list shows the Escalated state and the cached forecast
- ✅ L12: a stale turnaround (like TURN-15: 3 h past off-block) is never escalated or flagged
- ✅ L12: the app never calls an endpoint the fake Jira does not know, and never writes as the user in the background

## Unit tests by file

| File | Passed |
| --- | --- |
| delays.test.mjs | 5/5 |
| escalationEffects.test.mjs | 31/31 |
| escalationFlags.test.mjs | 17/17 |
| escalationOrchestration.test.mjs | 21/21 |
| escalationRules.test.mjs | 28/28 |
| escalationText.test.mjs | 7/7 |
| forecast.test.mjs | 14/14 |
| links.test.mjs | 5/5 |
| mapLayout.test.mjs | 9/9 |
| model.test.mjs | 13/13 |
| phase2Forecast.test.mjs | 8/8 |
| phase3Live.test.mjs | 38/38 |
| polling.test.mjs | 8/8 |
| schedule.test.mjs | 9/9 |
| taskActionFlow.test.mjs | 24/24 |
| taskOps.test.mjs | 27/27 |
