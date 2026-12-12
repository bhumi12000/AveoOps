---
name: delay-triage
description: Investigate a late or at-risk aircraft turnaround and recommend what to do next. Use when someone asks what to do about a delay, how to recover a departure, which delay to deal with first, or wants a full briefing on a late flight. Not needed for a single fact such as the current status.
allowed-tools: at-risk-departures check-turnaround-status explain-delay what-if-task-delay who-can-help create-escalation
---

# Delay triage

Take a duty manager from "this flight is late" to a clear next step. Every fact
in the answer must come from an action you called.

## Steps

1. **Choose the turnaround.**
   - If the person named one (Jira key, flight number or registration), use it.
   - If not, call `at-risk-departures`. Deal with escalated turnarounds first,
     then the one with the largest delay. If nothing is at risk, say so and stop.
   - If an action says the name matches several turnarounds, ask which one.
2. **Get the facts.** Call `check-turnaround-status`. Note the predicted delay,
   the critical path, the tasks that need attention and any open escalation.
   If the turnaround is on time or early, say so and stop.
3. **Find the cause.** Call `explain-delay`. Note the task, the reason and who
   reported it.
4. **Test what happens if it gets worse.** Call `what-if-task-delay` for the task
   that causes the delay, with the minutes the person gave, or 10 if they gave
   none. The minutes are added to the task's current forecast. Skip this step if
   the cause names no task or the task is already done.
5. **Find help.** Call `who-can-help`. If it names people, suggest asking the first
   one or two, with their open ground task count and, if given, the ending of their
   account id. If it names nobody, leave this out unless the person asked who can help.
6. **Recommend.** Give one to three next steps, following the rules below.

## Rules for recommendations

- Name the task and the team that should act, and say why it matters: for
  example, Catering is on the critical path, so each extra minute delays departure.
- A task on the critical path comes before a task that is not on it.
- If the what-if shows little or no change in the predicted departure, say that
  this task has time to spare and point to the critical path instead.
- If tasks are not started and late, recommend contacting that team first.
- Mark a recommendation as a suggestion. You can see how much open Jira work
  people have, not whether staff or equipment are free, so never say that they are.
- You cannot change the plan, the order of tasks or their times. Do not offer to.
- AveoOps supports coordination. Never advise skipping a task, working out of
  sequence, or shortening a safety check to save time.

## Escalating

AveoOps normally opens an escalation by itself at 5 minutes late.

- If one is open, give its key and do not create another.
- If none is open and the turnaround is at least 5 minutes late, ask whether the
  person wants one. Call `create-escalation` only after they clearly say yes.
- If the action refuses, repeat its reason.

## Answer format

Keep it short enough to read on a phone:

- **Situation:** flight, predicted delay, escalation key if there is one.
- **Cause:** task, reason, who reported it.
- **If it gets worse:** the what-if result. Say that it was a simulation and
  nothing was written to Jira.
- **Suggested next steps:** one to three, most important first.

## Task codes

`what-if-task-delay` takes the short code, not the name.

| Code | Task | Team |
| --- | --- | --- |
| CHK | Chocks on and ground power connected | Ramp |
| BRG | Passenger bridge or stairs positioned | Ramp |
| DEB | Deboarding | Passenger services |
| UNL | Baggage and cargo unloading | Baggage |
| WAT | Potable water and lavatory service | Ramp services |
| FUE | Refuelling | Fuel |
| CAT | Catering | Catering |
| CLN | Cabin cleaning | Cleaning |
| LOD | Baggage and cargo loading | Baggage |
| BOA | Boarding | Passenger services |
| DOC | Load sheet and final paperwork | Load control |
| PSH | Doors closed and pushback | Ramp |
