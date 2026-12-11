# AveoOps Phase 3: live tests on `development`

As of 2026-12-11 · Status: **deployed by hand; L1 passed live on TURN-28 / TURN-41. All twelve cases are now automated** (`npm run test:phase3`, see [PHASE3_TEST_AUTOMATION.md](PHASE3_TEST_AUTOMATION.md)), so only the read-only checks in section 4 still need the site. These checks are milestone M7 in [PHASE3_ARCHITECTURE.md](PHASE3_ARCHITECTURE.md).

## 1. Deploy

Run from the app root:

```
npm run build:ui
forge deploy --non-interactive -e development
```

- No scopes changed, so no reinstall is needed.
- The manifest adds the queue consumer `evaluate-queue-consumer` and a filter expression on the existing trigger.

**Safe for existing data:**
- AveoOps never starts a new escalation or task flag on a turnaround more than 3 h past its scheduled off-block.
  - TURN-15 (scheduled off-block 05:55Z on 11 Dec) is past that point, so it is never escalated or flagged. Its delay reports on TURN-25 stay as they are.
  - TURN-1 has no AveoOps data and is ignored.
- The sweep runs every 5 min. On this site it finds nothing to do until a new turnaround is created.

After deploying, watch the logs:

```
forge logs -e development --since 15m
```

Expected:
- `Sweep queued …` appears only once a turnaround is active.
- No `Evaluation of … failed`.

## 2. Test turnaround

The checks need a fresh turnaround, which writes new Jira data:
- Create one from the AveoOps page.
- Set its scheduled on-block about 10 min from now.
- Use a narrowbody aircraft (12 tasks).

| # | Check | Expected |
| --- | --- | --- |
| L1 | Start the first tasks. On a critical-path task, Report delay: Catering, 12 min | Within about 10 s: one Delay Escalation, linked (Relates) to the turnaround, assigned to you (the reporter), with the cause in the description. One "AveoOps: Delay Escalation opened" comment on the turnaround. The turnaround is Flagged (Impediment). The page shows the red banner; the list shows "Escalated". |
| L2 | Report another delay that makes it worse (for example +10 min) | One "delay growing" comment on the escalation, at the next 5-minute level, **at most one every 15 min while it keeps growing** (PHASE3_ARCHITECTURE.md §5.1.1). No second escalation. |
| L3 | Complete tasks until the predicted delay is under 5 min | One "back within threshold" comment. AveoOps's flag is removed from the turnaround. The escalation stays open; the banner turns green. |
| L4 | Close the escalation in Jira, then cause a delay of 5 min or more again | A new escalation (episode 2), with its own turnaround comment |
| L5 | Leave a task not started for 5 min past its planned start | Flagged within about 5 min (sweep). The page shows "Flagged: not started on time" and a red pennant on the map; the ramp panel shows "Flagged by AveoOps". Start it: unflagged on the next evaluation. |
| L6 | Flag a task by hand in Jira | AveoOps never unflags it, even when it starts |
| L7 | Move a task on the Jira board while the AveoOps page is open | The page updates within about 5 s |
| L8 | Creating the turnaround (about 40 edits) | One evaluation in the logs, not about 40 (`Trigger: … already queued`) |
| L9 | After L1 | Event-driven evaluations stop (the last one says `writes 0`). While the turnaround is active, the sweep still evaluates it every 5 min; those runs write nothing unless something changed. |
| L10 | What-if on the escalated turnaround | Nothing written (no new comment, no flag change) |
| L11 | Search in Jira | JQL `issuetype = "Delay Escalation"` finds the escalations; `Flagged is not EMPTY` finds the flagged items |
| L12 | Phase 0 to 2 | The readiness tab, create, list, map, Start, Complete, Report delay and duplicate-delay protection all work as before |

## 3. Platform facts to record (design, section 11.2)

| Item | Where to look | Result |
| --- | --- | --- |
| B1 `ignoreSelf` | `selfGenerated` in the trigger marker (readiness tab) after AveoOps flags a task | |
| B2 filter expression | A log line `Trigger: TURN-… changed` after a board edit | |
| B8 flag field and marker in one edit | The log never says "switching to the stepwise mode" | |
| B10 read after write | No duplicate escalation or comment in L1 to L4 | |
| Create request | No log line "Jira refused …; retrying without" in L1 | |

## 4. Results

### Live on `development` (2026-12-11, test turnaround TURN-28: AI505, VT-ABC)

| # | Result | Evidence |
| --- | --- | --- |
| L1 | **Passed** | First predicted delay +5.3 min. TURN-41 was created, linked to TURN-28 and assigned to the reporter. The automatic escalation comment is on TURN-28. JQL `key = TURN-28 AND Flagged is not EMPTY` returns TURN-28. |
| L2 | **To verify (read only)** | A second report (Staff not available, 20 min) was recorded on Catering (TURN-35). Check TURN-41 as in [PHASE3_TEST_AUTOMATION.md](PHASE3_TEST_AUTOMATION.md), section 5. Several "delay growing" comments may be there because the current deployed version has no rate limit yet (bug 1 below, now resolved in code but not deployed); that alone is not an L2 failure. |
| L3 to L12 | **Automated** | All pass offline: [PHASE3_TEST_REPORT.md](PHASE3_TEST_REPORT.md). The remaining read-only platform checks (B1, B2, B8, JQL, readiness tab) are listed in [PHASE3_TEST_AUTOMATION.md](PHASE3_TEST_AUTOMATION.md), section 5. |

### Bug found by the automated L9

**Bug 1.** An escalated turnaround that nobody updates gets a "delay growing" comment about every 5 minutes, and after its active window this never stops.
- It affects TURN-41 on the deployed version.
- It is fixed in `src/escalation/evaluate.js` (`restrictForStale`), but the fix is **not deployed yet**.
- Details, root cause and how to stop it on the site: [PHASE3_TEST_AUTOMATION.md](PHASE3_TEST_AUTOMATION.md), section 6.
