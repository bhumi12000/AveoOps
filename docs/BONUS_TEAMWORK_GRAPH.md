# AveoOps bonus feature: "Who can help?" (Teamwork Graph)

As of 2026-12-12 · Status: **complete. Deployed to development; all live checks passed (reported 2026-12-12).** 340 tests pass.

## What it does

When a turnaround is late, AveoOps suggests up to three people from the site's ramp team with the fewest open ground tasks, to help with the task causing the delay. It only suggests: nothing is changed in Jira.

| Where | How |
| --- | --- |
| Flight page | "Who can help?" card, shown while the flight is late. "Find helpers" runs it; "Choose team" sets the team |
| Rovo | `who-can-help` action ("Who can help with AI504?"), also used by the delay triage skill |

## The rules

- **Team:** a TURN project admin picks it once per site, from the teams they belong to. It is not guessed, because one person can be in many teams (20 on our test site).
- **Task:** the same cause that "Explain delay" and the escalation name.
- **Left out:** the person who reported the delay, anyone already assigned to the task, app accounts, deactivated people, and anyone Jira does not allow to be assigned.
- **Order:** fewest open **ground tasks** first (`Turnaround Task` items in TURN). Equal people are ordered by their **other open items**, in any project.
- **Not counted:** Turnaround and Delay Escalation items. They are records about a flight; AveoOps assigns an escalation to whoever reported the turnaround.
- **Same names:** people who share a name in the team get the end of their account ID, for example "(account …a1c699)". On the flight page a name opens the person's Atlassian profile. No email addresses are used.
- **Unreadable status:** never counted as open or finished. The person is listed last as "number of open items unknown", or, if that is everyone, no names are shown.
- **Wording:** never "free" or "available". AveoOps sees Jira work, not shifts or location.
- **No false answers:** if no work at all can be seen for anyone, it says so, because a missing permission looks exactly like that.
- **Not on the MCP server:** colleagues' names and workload stay inside Atlassian.

## Permissions

`read:graph:user:atlassian`, `read:graph:team:atlassian`, `read:graph:issue:jira`, all read-only. An **organization admin** must approve them, on judges' sites too. Without them the rest of AveoOps works as before.

## Code

| File | Job |
| --- | --- |
| `src/lib/teamworkGraph.js` | The three queries and paging |
| `src/help/whoCanHelp.js` | Puts the answer together; saves the chosen team |
| `src/help/workload.js`, `rankHelpers.js`, `helpText.js` | What counts as work, who is suggested, and the messages (pure) |
| `src/handlers/rovoWhoCanHelp.js` | The Rovo action |
| `src/checks/teamworkGraphCheck.js` | The card on the Platform readiness tab |
| `WhoCanHelpCard.jsx` | The card on the flight page |

Tests: `tests/whoCanHelp.test.mjs` (16) and `tests/teamworkGraphCheck.test.mjs` (8), against a fake graph.

## Deploy

The permissions did not change since the last deploy, so no approval and no install command are needed:

1. `forge lint`
2. `npm run build:ui`
3. `forge deploy --non-interactive -e development`

## Live checks

Prepare: an Atlassian team "Ramp Team" with you and two other real people, each with a different number of open Turnaround Task items **assigned** to them (AveoOps does not assign tasks by itself); and a late flight.

| # | Do | Expect |
| --- | --- | --- |
| T1 | Late flight > Who can help? > Choose team > Ramp Team > Save | Names appear straight after saving |
| T2 | Compare the ground task number with Jira: `project = TURN AND issuetype = "Turnaround Task" AND assignee = "<account ID>" AND statusCategory != Done` (the account ID is in the web address of the person's profile) | The same numbers, fewest first |
| T3 | Open a flight that is on time | No "Who can help?" card |
| T4 | Ask Ramp Controller "Who can help with <flight>?" | The same people and numbers as the card |
| T5 | Ask "<flight> is late. What should we do?" | The triage answer now includes a person to ask |
| T6 | Move one person's open task to Done, wait a few minutes, "Look again" | Their number drops by one |
| T7 | Click a name | That person's Atlassian profile opens |

## Live result of the queries (2026-12-12)

Platform readiness > Teamwork Graph: 3/3. Teams: 20 found. Teammates: 9 found. Open work: "You 2" (the count still has to be compared with Jira). Nobody else in that team had work, so reading a **teammate's** work is first proven by T2.

## Live result of the feature (reported 2026-12-12)

- **First round:** T1, T3, T4 and T5 passed. T2 was partial: three accounts shared one display name, and every work item type was counted. Both were fixed.
- **Second round, after the fix:** all checks passed, including the ground task counts, the account ID endings, the profile link, the same answer in Rovo, and a number dropping after a task was moved to Done.

The last one also answers an open question: statuses can be read without the separate scope `read:graph:issue-status:jira`, so no extra permission is needed.

## Limits to know

- Open ground tasks of old flights that nobody closed still count.

- The Teamwork Graph API is in Preview: it may change with one month's notice.
- It works only for a signed-in user, so background functions cannot use it.
- Each person sees only the work they are allowed to see, so numbers can differ between people.
- Read limits: 50 team members, 100 work items per person (after that, "at least N"), and the first 1,000 users Jira lists as assignable.
- A bot that uses an ordinary Atlassian account looks like a person to Jira. Keep bots out of the ramp team.

Sources: [curated queries](https://developer.atlassian.com/platform/teamwork-graph/curated-queries/), [scopes](https://developer.atlassian.com/platform/teamwork-graph/scopes/), [limitations](https://developer.atlassian.com/platform/teamwork-graph/limitations-and-considerations/).
