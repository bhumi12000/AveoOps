# AveoOps demo runbook: demo data and recording

As of 2026-12-11. Everything here is done by hand on `development`, through the AveoOps page and the ramp-team panel. No script writes demo data (Phase 5 decision P1).

**What this creates in Jira:** 4 new Turnaround work items, 48 Turnaround Task work items, their Blocks and Relates links, AveoOps properties, crew delay comments, and one Delay Escalation with its comments and flags (created on camera). Nothing existing is changed.

## 1. Before the day

- [ ] The latest build is deployed: `npm run build:ui`, `forge lint`, `forge deploy --non-interactive -e development`.
- [ ] Assets has at least 4 Aircraft objects, ideally with different registrations. AveoOps lists whatever Aircraft objects exist; adding them is a change to Assets data, so it is your call. If two demo flights share a registration, ask the agent by flight number, not registration: a shared registration matches both, and the agent asks which one you mean.
- [ ] Older turnarounds (TURN-1, TURN-15, TURN-28) stay in the list. They are outside the active window, so they do not appear in the overview counts or in the agent's at-risk answer.

## 2. The four demo flights

**R** is the time you start recording. All times are scheduled times in the create form.

| Flight | Aircraft | Stand | On-block | Turnaround | Role in the demo | State at R |
| --- | --- | --- | --- | --- | --- | --- |
| AI504 | VT-ABC | 12 | R − 10 min | 40 min | The hero: escalates on camera | Running to plan, 2 min early |
| AI602 | 2nd aircraft | 9 | R + 25 min | 40 min | Trending late | Catering delay reported in advance: +4 |
| AI710 | 3rd aircraft | 4 | R + 20 min | 40 min | On time | Created, nothing started |
| AI388 | 4th aircraft | 7 | R − 60 min | 40 min | A finished turnaround | All 12 tasks Done |

Why these times:
- AI602 and AI710 are within 30 min of on-block, so they count as active, but none of their tasks are due yet. They stay in their state for the whole recording without anyone touching them.
- AI504 needs its first tasks done before the disruption, so it starts 10 min before R.

## 3. Setup timeline

### R − 75 min: AI388, the finished turnaround
1. Create AI388 with on-block R − 60.
2. Start and Complete its 12 tasks in dependency order (the map shows the order). Real times are recorded, so it finishes early; that is fine.
3. Check that the list shows it as completed.

### R − 20 min: the supporting flights
1. Create AI710 (on-block R + 20). Do nothing else with it.
2. Create AI602 (on-block R + 25).
3. Straight away (at R − 20), on AI602's **Catering (CAT)** task, Report delay: Equipment not available, **62 min**, note "Truck at stand 3".
   - Why 62: Catering is planned to start 55 min after the report (on-block + 10). The plan itself finishes 2 min early, so 62 min makes the departure forecast **+4 min**: trending late, below the 5-min escalation threshold. This was checked against the real forecast engine, and it holds steady past R + 10.
   - The forecast shifts 1 min for every minute you report later than R − 20. Check the page: aim for +3 or +4. If it shows +5 or more, report Catering again with fewer minutes; the latest report replaces the earlier one.

### R − 10 min: AI504, the hero
1. Create AI504 / VT-ABC / stand 12, on-block **now** (R − 10).
2. Follow the plan, on the page or the ramp panel:

   | Minutes after on-block | Action |
   | --- | --- |
   | 0 | Start Chocks (CHK) |
   | 2 | Complete CHK; start Bridge (BRG), Unloading (UNL), Water (WAT) |
   | 4 | Complete BRG; start Deboarding (DEB) |
   | 10 (= R) | Complete DEB; start Refuelling (FUE) and Cleaning (CLN). **Leave Catering (CAT) not started.** Then start recording. |

3. Check AI504 shows 2 min early, with no escalation.

### Just before recording
- [ ] Open each demo turnaround once. The overview only counts forecasts that have been computed; otherwise it shows "no forecast yet".
- [ ] The overview strip shows 3 active: 0 escalated, 1 trending late (AI602), 2 on time (AI504, AI710). AI388 is completed, so it is not active.

## 4. Recording script (about 5 minutes)

This is the script from AVEOOPS_PLAN.md section F, rewritten to show only what AveoOps does (Phase 5 decision P2).

1. **The problem (0:00–0:30).** A coordinator on a radio, five teams, one departure slot. One sentence on what a delayed departure costs; use a sourced figure only.
2. **The turnaround is real Jira data (0:30–1:00).** Open AI504. Show the 12 tasks and their Blocks links in a normal Jira list or board, then the AveoOps page.
3. **Normal flow (1:00–1:45).** On the ramp-team panel (phone-sized), Catering is waiting. On the map, the done tasks are green and the predicted off-block is on time.
4. **The disruption (1:45–2:30).** On Catering (CAT), Report delay: Equipment not available, **12 min**, "Truck at stand 9". Within seconds:
   - the map redraws, and the critical path moves to Catering, then Boarding;
   - the predicted off-block goes from 2 min early to about **+11** (checked against the engine for this timeline);
   - a Delay Escalation appears in Jira, linked and assigned to the duty manager (the turnaround's reporter), with a comment on the turnaround;
   - the turnaround is flagged and the red banner shows.

   Nobody created the escalation by hand. Around R + 5, at the next sweep, AveoOps also flags Catering "not started on time" (5 min past its planned start), with a red pennant on the map. If it shows during the Rovo segment, point it out.
5. **Investigate with Rovo (2:30–3:45).** Ask the Ramp Controller agent:
   - "Why is AI504 running late?" It names Catering, the reason, the reporter and the escalation.
   - "What if Catering slips another 10 minutes?" It recalculates the forecast and critical path, and says nothing was written to Jira.
   - "Which departures are at risk right now?" AI504 escalated, AI602 trending late.
   - "Create an escalation for AI504." It finds the escalation already open and creates no duplicate.
6. **The whole operation (3:45–4:30).** Back to the Turnarounds list. The overview shows 1 escalated, 1 trending late, 1 on time. Click Escalated to filter.
7. **Close (4:30–5:00).** A 15-second architecture slide: Forge, Jira, Assets, Rovo, no external services. Say "Runs on Atlassian" only if the `forge eligibility` check passed. Then name the target users.

**Do not show:** the agent changing the plan or dependencies (it cannot), or another "delay growing" comment within 15 min of the escalation (there will not be one, by design).

## 5. Resetting for a second take

The hero can only escalate for the first time once per turnaround. For a second take, create a new hero (AI504, stand 12, on-block now) and repeat the R − 10 min steps. The first hero's escalation stays in Jira. Close it by hand if you want a clean list; AveoOps never closes escalations itself.
