# Devpost submission draft: AveoOps

Draft for the Codegeist 2026 submission. Before submitting, fill in or delete every item in **[square brackets]**. Every technical claim below matches the code as of 2026-12-11. "Runs on Atlassian" is only claimed if `forge eligibility` passes.

---

## Tagline

Turnaround control for airport ground operations, built on Jira: every ground task is a work item, a dependency engine predicts the departure, and AveoOps escalates a delay before anyone has to chase it.

## Inspiration

An aircraft turnaround, the 40 minutes or so between landing and the next departure, is a dozen teams working in parallel: chocks, deboarding, baggage, fuel, catering, cleaning, boarding, load sheet, pushback. They share one deadline and are coordinated mostly by radio. When catering is 12 minutes late, someone has to work out what that does to boarding and to the departure, and then tell the right person. By the time that happens, the slot is often gone. [One sourced sentence on the cost of delay or reactionary delay. Delete if you have no source.]

We wanted the people on the ramp to record what is happening in a few taps, and everything else to follow from that: the forecast, the explanation and the escalation.

## What it does

- **Creates a turnaround as real Jira data.** The duty manager picks an aircraft from Jira Service Management **Assets**. AveoOps creates a Turnaround work item, 12 linked ground tasks and their **Blocks** dependencies, from an aircraft-type template.
- **Predicts the departure, live.** A critical-path engine recomputes the predicted off-block time from what is actually happening: tasks started, finished, running long, or held up by a reported delay. The **Live Dependency Map** draws every task on a time axis, highlights the critical path, and marks scheduled and predicted off-block.
- **Lets crews update from the ramp.** A phone-sized panel on each task offers Start (with "started 2, 5 or 10 min ago"), Complete and Report delay (reason, minutes, note). Each action records the time and posts a Jira comment.
- **Escalates by itself.** When the predicted delay reaches 5 minutes, AveoOps opens a **Delay Escalation** work item, linked to the turnaround and assigned to the duty manager, with the cause in the description. It comments on the turnaround and flags it. As the delay grows it adds at most one update every 15 minutes, says so when the delay recovers, and flags any task not started 5 minutes after its planned start. It removes only flags it set itself.
- **Answers questions in Rovo.** The **Ramp Controller** agent gives a turnaround's status, explains a delay (the task, reason and reporter), runs a what-if ("what if Catering slips another 10 minutes?") that writes nothing, lists at-risk departures, and can raise an escalation. It refuses if the turnaround is not actually late, or if an escalation is already open.
- **Shows the whole operation.** An overview of active turnarounds (escalated, trending late, on time), with the same rule the agent uses.

## How we built it

- **Atlassian Forge only, no external services.** Jira holds every turnaround, task, link, escalation, comment and flag, so everything shows up in standard Jira screens and JQL. Forge storage holds only caches and bookkeeping.
- **Modules:**
  - a Jira global page (Custom UI with React, needed for the SVG map);
  - a Jira issue-context panel (UI Kit) for crews;
  - a product trigger on work item updates;
  - a 5-minute scheduled trigger;
  - an async queue and consumer;
  - a Rovo agent with six actions.
- **The engine** is a plain JavaScript critical-path scheduler (forward and backward pass, slack, critical path), kept free of Forge imports so it is unit-tested directly.
- **Escalation is exactly once.** Background work runs with no user, so a retry, a crash or two evaluations at once must never create a second escalation or comment. Every effect has a deterministic id, stored in Jira in the same request as the write, and Jira is the source of truth. A lease, a write-ahead ledger and a settling window handle the races. Duplicates from a true race are found and removed.
- **Identity.** Background work runs as the app. The Rovo agent reads as the signed-in user, so it only shows what that person could see in Jira.
- **Testing.** 302 automated tests. A fault-injection harness kills an evaluation at each step and checks the result converges. The Rovo actions and all 12 Phase 3 acceptance checks also run end to end against an in-memory Jira with the real handlers. Every phase was also checked live on a development site.

## Challenges we ran into

- **Writing to Jira with no user present, safely.** Getting escalations right with retries, queue redeliveries and concurrent runs took a full design review before any code.
- **An escalation that would not stop.** Our automated tests found that an escalated turnaround nobody updated kept collecting "delay growing" comments, because the forecast slides with the clock. We stopped comments once a turnaround is past its active window, and limited updates to one every 15 minutes.
- **[Anything else you want to tell: Assets setup, the Rovo action schema, timing the demo.]**

## Accomplishments we're proud of

- The forecast changes because a crew recorded something, not because of a scripted animation.
- A delay becomes a linked, assigned Jira escalation within seconds, with no one creating it.
- An agent that works on a live schedule: it names a task, a time and a dependency, and it refuses when the facts don't support an action.

## What we learned

[Your own words. For example: designing for idempotency from the start, how Forge triggers and queues behave, or what ground crews actually need on a phone.]

## What's next

- Learning task durations from history, per aircraft type and stand.
- Flight schedule import, so turnarounds are created automatically.
- A post-turnaround report in Confluence.
- Agent actions that change the plan (with a person's confirmation), not just explain it.

## Built with

Atlassian Forge · Jira · Jira Service Management Assets · Rovo · Forge Custom UI (React, Vite) · Forge UI Kit · Forge Key-Value Store · Forge async events · JavaScript

## Links

- Demo video: [link]
- Install link: [link]
- Judge access / test site: [details]
