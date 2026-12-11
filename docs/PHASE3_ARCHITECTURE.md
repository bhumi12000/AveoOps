# AveoOps Phase 3: architecture for delay propagation and escalation

As of 2026-12-11 · Status: **M1 to M6 implemented; deployed to `development` by hand; M7 in progress (L1 passed live; L1 to L12 automated, 264 tests pass).** Adds the growth-comment interval (option C, §5.1.1), approved 2026-12-11, not yet deployed. Section 11 tracks the implementation, including where it differs from this design. Phase 2 behaviour is unchanged.

Phase 3 makes AveoOps act without being asked. When a task changes, or time passes, AveoOps recomputes the turnaround. If the predicted off-block time moves past a threshold, it opens a **Delay Escalation** in Jira, comments on the turnaround and flags it. A scheduled check flags tasks that have not started on time.

This is the first time AveoOps writes to Jira with **no user present**. Most of this design is about doing that safely: exactly once, without loops, and only on AveoOps's own work items.

## 1. Decisions (approved 2026-12-11, all six as recommended)

| # | Decision | Approved | Alternatives considered |
| --- | --- | --- | --- |
| D1 | **Escalation threshold** | Open an escalation when the predicted off-block is **≥ 5 min** later than scheduled (the plan's example). Comment again each time it worsens by **another 5 min** (10, 15, 20…), but **at most one such comment every 15 min** per escalation (option C, approved 2026-12-11, §5.1.1): the level named is whatever the delay has reached when the interval allows the next comment, not every level passed through. | A different number; several severity levels; no rate limit (every new level gets a comment, however often) |
| D2 | **One escalation per episode** | At most one open Delay Escalation per turnaround. If the delay drops back under the threshold, AveoOps comments "back within threshold" and **leaves the escalation open** for the manager to close. If it crosses again while open, AveoOps comments on the same escalation. If the manager has closed it and the delay crosses again, a **new** escalation opens. | AveoOps closes escalations itself on recovery |
| D3 | **Who is assigned** | The turnaround's **reporter** (the duty manager who created it). If that person is not assignable, leave it unassigned and say so in the description. | Unassigned; a fixed account set by an admin (needs a settings page) |
| D4 | **Flags** | Use Jira's own **Flagged** field (Impediment). Flag the turnaround while it is escalated, and flag a task when it has not started **5 min after its planned start**. **AveoOps removes only flags it set itself**; a flag set by a person is never touched. | Labels instead of Flagged; flag only critical-path tasks |
| D5 | **Background identity** | Background work runs **as the app** (the "AveoOps" app user). Escalations, comments and flags show AveoOps as the author. No user impersonation. | `asUser(accountId)` impersonation: needs a scope change (`allowImpersonation`) and acts "as" a person who did nothing |
| D6 | **Turnaround status** (found in M0) | **Out of scope for Phase 3.** TURN-15 is still *To Do* in Jira although its tasks ran; moving it to In Progress and Done automatically is a separate, visible change to Jira data. | Sync it in Phase 3 |

## 2. M0 findings (2026-12-11, read-only)

### 2.1 Live checks on `development` (GET requests from the signed-in browser)

| Finding | Source | Effect on the design |
| --- | --- | --- |
| **Delay Escalation** exists in TURN (id 10244, level 0, same as Turnaround). Required fields: summary, project, issue type and reporter (reporter has a default). **No other required fields.** | `GET /issue/createmeta/TURN/issuetypes/10244` | Creating one needs only a summary. It cannot be a child of the Turnaround (both are level 0), so it is **linked** to the turnaround. |
| Create screen allows **Linked Issues** (`issuelinks`, operation `add`), **Assignee**, **Labels**, **Description** and **Flagged** | Same | The link to the turnaround is made **in the create request**, so the escalation never exists without its link |
| **Flagged** = `customfield_10021` (multi-checkbox, only option **Impediment**). It is on the edit screens of **Turnaround** (TURN-15) and **Turnaround Task** (TURN-27), and searchable with JQL `Flagged`. | `GET /field`, `GET /issue/{key}/editmeta` | Flags are possible with no admin work. The field id differs per site, so AveoOps looks it up **by name**. |
| The app user **AveoOps** is in the role **atlassian-addons-project-access**, which holds Create, Edit, Link, Assign, Add comments, Transition and Browse in TURN | `GET /project/TURN/permissionscheme?expand=permissions`, `GET /project/TURN/role/10206` | Background writes as the app are allowed with the default scheme |
| Reporter role holders (Administrator, Member) are **assignable** | Same | D3 works on this site |
| **No Delay Escalations** exist yet; **nothing is Flagged** in TURN | JQL | Clean starting point |
| JQL on an AveoOps property (`issue.property[aveoops-task].code = "BOA"`) returns **0 results**, although BOA exists | JQL | AveoOps properties are **not indexed**, so the design cannot find escalations by property search. It uses the turnaround's links instead (5.3). |
| Link types: **Relates** (standard) and a site-specific **Escalate** | `GET /issueLinkType` | Use **Relates**, which every site has (the same choice as in Phase 1) |
| Only **two** Turnarounds exist (TURN-1, TURN-15). The Phase 2 live tests ran on TURN-15 (BOA = TURN-25, which holds 3 delay reports). TURN-15 was scheduled for 05:55 UTC today and is **To Do**. | JQL | Live tests need a fresh turnaround "now" (B6). See D6 for the status. |

### 2.2 Platform facts (Forge documentation)

| Fact | Source | Effect on the design |
| --- | --- | --- |
| `ignoreSelf` "discards self-generated events", but the docs **do not say** whether calls made `asUser` from a resolver count. Community threads report loops even with it. | [Product events](https://developer.atlassian.com/platform/forge/events-reference/product_events/) | **Do not rely on it.** AveoOps guards against loops itself (6.3), and task actions start an evaluation directly instead of waiting for the trigger. |
| Product events are "delivered asynchronously", typically in seconds; the docs allow **up to 3 minutes**. Phase 0 measured 1.7 s. | [Trigger](https://developer.atlassian.com/platform/forge/manifest-reference/modules/trigger/), Phase 0 log | "Within seconds" is met for crew actions (direct path) and usually for edits made in Jira |
| The event payload has `changelog` (field, from and to), `atlassianId` and issue fields, but **no entity properties** | [Jira events](https://developer.atlassian.com/platform/forge/events-reference/jira/) | The handler reads the task's `aveoops-task` property once to find its turnaround |
| Triggers accept `filter.expression` (Jira-expression syntax on `event`, Boolean, ≤ 10,000 characters) and `onError` | Same | Drops events outside TURN, and Delay Escalation events, before AveoOps code runs. The code checks again (defence in depth). |
| Comments have their own event (`avi:jira:commented:issue`). Whether setting a property fires `updated` is not documented. | Same | AveoOps does not subscribe to comments. Property writes are handled by the loop guard either way. |
| Async queue: delivery "**at least once**", push delay up to 15 min, consumer timeout up to 900 s | [Async events](https://developer.atlassian.com/platform/forge/runtime-reference/async-events-api/) | Every evaluation must be **idempotent**: running it twice changes nothing more |
| Scheduled triggers: `fiveMinute` is the minimum; there is a "small chance of duplicated invocations"; failures are **not retried** | [Scheduled trigger](https://developer.atlassian.com/platform/forge/manifest-reference/modules/scheduled-trigger/) | The sweep only queues evaluations and must tolerate running twice |
| KVS `set` with `keyPolicy: 'FAIL_IF_EXISTS'` writes only if the key is absent. KVS transactions have no conditions. Custom-entity transactions have conditions. | [KVS API](https://developer.atlassian.com/platform/forge/storage-reference/kvs-api/), [entity transactions](https://developer.atlassian.com/platform/forge/storage-reference/transactions-entities/) | `FAIL_IF_EXISTS` is used **only** for a lease that keeps overlap rare (5.2.3), never as proof that a write happened. KVS cannot compare-and-set, so correctness comes from proof stored in Jira (5.2). TTLs are avoided because expired keys may linger for up to 48 h. |
| `POST /issue` accepts `properties` and `update.issuelinks` | Jira v3 swagger (`IssueUpdateDetails`) | The escalation is created with its link and its `aveoops-escalation` property in **one request** |
| `asUser()` is not available in triggers; `asApp()` uses the app user; impersonation needs `allowImpersonation` | [requestJira](https://developer.atlassian.com/platform/forge/apis-reference/fetch-api-product.requestjira/) | D5 |
| Runs on Atlassian: no egress, Atlassian-hosted compute and storage | [Runs on Atlassian](https://developer.atlassian.com/platform/forge/runs-on-atlassian/) | Satisfied: only Jira, KVS and the Forge queue are used |

**No new scopes are needed.** Creating and editing work items, comments and links is covered by `write:jira-work`, reads by `read:jira-work`, and the queue and KVS by `storage:app`.

## 3. Overview

```mermaid
flowchart LR
  A["Crew action<br/>(page or panel)"] -- "after success" --> Q[["Queue<br/>aveoops-evaluate"]]
  T["Product trigger<br/>task updated in Jira"] -- "filter + coalesce" --> Q
  S["Scheduled sweep<br/>every 5 min"] -- "active turnarounds" --> Q
  Q --> C["Evaluate consumer<br/>(as app)"]
  C --> R["Recompute forecast<br/>(Phase 1 engine)"]
  R --> E["Escalation rules<br/>(pure)"]
  E --> X["Effects reconciled against proof in Jira:<br/>create escalation · comment · flag / unflag"]
  C --> V["Change token rev:<key><br/>(open pages reload)"]
```

There are three ways an evaluation starts, and **one place** does the work. The rules are pure and decide *what should be true*. The effects make it true, each at most once. Running an evaluation again with nothing changed writes nothing, so any loop ends after one extra run.

## 4. Data model

### 4.1 Unchanged

`aveoops-turnaround`, `aveoops-task`, `aveoops-task-ops`, `forecast:<key>` and `rev:<key>` stay as they are. Phase 3 only reads them, except `forecast:<key>` (written by the existing cache) and `rev:<key>` (bumped).

### 4.2 New

| Where | Key | Value | Written by |
| --- | --- | --- | --- |
| KVS | `esc:<turnaroundKey>` | `{ episode, status: 'none'|'open'|'closed', escalationKey, openedAt, openedDelayMin, notifiedLevelMin, withinThresholdSince, flags: { turnaround: bool, tasks: [taskKey] }, lastEvaluatedAt, lastDelayMin }` | Evaluate consumer |
| KVS | `fx:<effectId>` | `{ status: 'intended'|'written'|'settled', firstAt, writtenAt, settledAt, attempts, lastError, ref }`, the write-ahead ledger for **events** (escalation create, comments) (5.2). `intended` never blocks a write; `written` blocks a new write but **not** duplicate reconciliation (5.2.4). Flags have no ledger entry: they are state (5.2.5). | Evaluate consumer |
| KVS | `lease:<turnaroundKey>` | `{ owner, until }`, 150 s; created with `FAIL_IF_EXISTS` (5.2.3) | Evaluate consumer |
| KVS | `dirty:<turnaroundKey>` | `{ at }`: another evaluation was asked for while the lease was held | Evaluate consumer; the trigger |
| KVS | `pending:<turnaroundKey>` | `{ at }`: an evaluation is queued (coalescing). Treated as absent once older than 30 s (5.4). | Trigger handler; deleted by the consumer |
| Issue property on the escalation | `aveoops-escalation` | `{ effectId, turnaroundKey, episode, openedAt, thresholdMin, delayMinAtOpen, cause }` | Set in the create request |
| Comment property | `aveoops-effect` | `{ effectId, turnaroundKey }` | Set in the comment's create request |
| Issue property on a flagged turnaround or task | `aveoops-flag` | `{ owner: 'aveoops', flagged, cycle, at, removedByPerson? }` (no ledger entry: flags are state, 5.2.5) | Set in the same edit as the Flagged field (5.2.5) |

`esc:<key>` is a **cache** that can be rebuilt from Jira (5.2.6). Flag ownership lives on the issue (`aveoops-flag`), not in KVS, so a person's flag is never removed. `esc:<key>.problems` lists effects that Jira refused, for the page.

## 5. The evaluation

### 5.1 Rules (pure: `src/escalation/rules.js`)

Input: the turnaround view (the same one the page shows), the stored `esc` state and the time. Output: the target state and a list of effects.

| Situation | Effects |
| --- | --- |
| Not escalated, delay ≥ 5 | `createEscalation`, `commentTurnaround(opened)`, `flagTurnaround` |
| Open, delay ≥ notified level + 5 | `commentEscalation(worse, level)` |
| Open, delay < 5 (first time) | `commentEscalation(withinThreshold)`, `unflagTurnaround` (only if AveoOps flagged it) |
| Open, back at ≥ 5 after recovering | `commentEscalation(crossedAgain)`, `flagTurnaround` |
| Escalation closed by a person, delay ≥ 5 | New episode: `createEscalation`, … |
| Task not started 5 min after its planned start | `flagTask` |
| A task AveoOps flagged has started, or is Done | `unflagTask` |
| Turnaround completed | Unflag everything AveoOps flagged; no new escalation |
| Simulated (what-if) view | **Never** evaluated; what-if stays read-only |

The **cause** in an escalation is taken from the forecast: the first critical-path task that is late, overrunning or has an active delay report. It includes the reason code and reporter from Phase 2 (for example "Catering (CAT): Equipment not available, 12 min, reported by Alex Kim"). It also lists the critical path and scheduled vs predicted off-block.

#### 5.1.1 The growth-comment interval (option C, approved 2026-12-11)

A turnaround nobody updates has a forecast that still moves with the clock, so without a limit an open escalation could get a "delay growing" comment on every 5-minute sweep. D1 is unchanged (comment at every further 5 min), but **at most one such comment is posted every `GROWTH_COMMENT_INTERVAL_MIN` (15) minutes**, per escalation:

- The interval is measured from the **last notice** in the episode: the escalation's own creation, its last "delay growing" comment, or its last "over the threshold again" comment — whichever is most recent, by **when it was written** (read from Jira for the escalation's creation, or from the ledger's `writtenAt` for a comment), never from when an evaluation happened to run.
- **Recovery, "over the threshold again" and flags are never held.** Only "delay growing" is rate-limited; the manager always hears about a recovery or a fresh crossing at once.
- **A jump inside the interval is still held**, however large; when the interval ends, one comment names the level reached **by then** — levels passed through while held are not back-filled (D1's existing rule).
- **An intended-but-unproven comment is completed, never replaced.** If a "delay growing" comment failed to write (or its outcome is unknown), that same effect id is what the next run writes, stating the delay at the time it finally succeeds. A second, later level does not get its own comment inside the same interval; it waits for the next one. This keeps `effectId`s deterministic and duplicate protection unchanged (5.2.1): the retried comment is still exactly the comment that interval owns, found and settled the same way as any other effect.
- **An unrelated evaluation never moves the interval.** It is derived each time from what is already known (Jira's escalation creation time, and `writtenAt` on known comments); an evaluation that writes nothing, a retry, or a duplicate queue delivery changes none of those times. If the cached state is lost, the interval is rebuilt from the same sources (escalation creation time from Jira, comment `writtenAt` from the rebuild in 5.2.6), so it survives that too.
- A **new episode** starts its own interval from its own creation; a closed episode's old interval has no effect on it.
- Implemented in `src/escalation/rules.js` (`GROWTH_COMMENT_INTERVAL_MIN`, `deriveEpisodes`'s `lastNoticeAtMs`/`pendingWorse`, `evaluateEscalation`'s `growthCommentHeldUntil`) and `src/escalation/evaluate.js` (`buildHistory` reads `at` for each known effect, including a still-`intended` "delay growing" comment from the ledger so a retry or duplicate delivery sees it; `saveState` records each comment's `writtenAt`). `growthCommentHeldUntil` is exposed in the `esc:` state record (not shown on the page; it is an internal scheduling detail).
- Tests: `tests/escalationRules.test.mjs` (the interval boundary, measuring from the right notice, a big jump, recovery/crossing/flags never held, the pending-comment case, legacy records with no `at`), `tests/escalationEffects.test.mjs` (a retry and a recovered-before-retry case stated in growth-interval terms; a lost `esc:`/ledger rebuild), and `tests/phase3Live.test.mjs` (L2: the 15-minute boundary, repeated sweeps not moving it, a big jump, a 503 retry, a duplicate queue delivery, the same report adding nothing; L3: "over again" and the flag are immediate, growth still waits from it; L4: a new episode starts its own interval even inside the previous one's).

### 5.2 Effects, exactly once (`src/escalation/effects.js`, as the app)

> **Revised 2026-12-11 after review.** The first draft wrote a KVS "claim" with `FAIL_IF_EXISTS` *before* the Jira write and skipped any effect whose claim existed. If the function crashed between the claim and the write, the claim blocked that effect forever: the escalation or comment would have been lost without a trace. The revised design never lets a KVS marker stand for "done" unless the Jira write is proven. **Jira is the source of truth for what has happened.**

#### 5.2.1 Principles

1. **Every effect has a deterministic id**, its `effectId`: `<turnaroundKey>/e<episode>/<effect>[/<detail>]`.
   - Examples: `TURN-15/e1/open`, `TURN-15/e1/turnaroundComment`, `TURN-15/e1/worse/1/10` (crossing 1, level 10), `TURN-15/e1/within/2`, `TURN-15/e1/crossedAgain/2`.
   - Flags use **cycle ids** instead (5.2.5): `TURN-15/flag/TURN-21/late/<start of the waiting period>` and `TURN-15/flag/TURN-15/e1/x2`. A new flagging cycle always gets a new id.
   - The same situation always produces the same id, in any run, on any invocation.
   - Repeated situations in one episode are numbered from Jira's own history. A second recovery is `within/2`, and levels are always per crossing: `worse/<crossing>/<level>`. The numbering therefore survives a lost `esc:` record (5.2.6).
2. **Every Jira write carries its `effectId` inside Jira, in the same request**, so the write and its proof can never be separated:

   | Effect | Request | Proof stored with it | How it is found again |
   | --- | --- | --- | --- |
   | Create escalation | `POST /issue` | Issue property `aveoops-escalation.effectId`, and the **Relates link to the turnaround** in `update.issuelinks` | `GET` the turnaround (by key) → linked Delay Escalations → their property |
   | Comment (turnaround or escalation) | `POST /issue/{key}/comment` | Comment property `aveoops-effect.effectId` (the same mechanism as the Phase 2 delay comments) | `GET` recent comments by the AveoOps account → `GET` the property of each candidate |
   | Flag / unflag | `PUT /issue/{key}` | Field Flagged **and** issue property `aveoops-flag { owner: 'aveoops', flagged, cycle, at }` in one edit | `GET` the issue: the Flagged field plus the property (compared with the desired state on every run, 5.2.5) |

3. **Evidence is read by key, never by JQL.** A `GET` by key reflects a completed write immediately. The JQL index can lag (M0: AveoOps properties are not indexed at all).
4. **Write-ahead intent, not claims.** Before any write, the run records *what it is about to do* in the ledger: `fx:<effectId> = { status: 'intended', firstAt, attempts }`. Intent never blocks anything. It only says "this must exist in Jira, eventually".
5. **Three ledger states, each with a single meaning:**
   - `intended`: must exist in Jira; blocks nothing.
   - `written`: proof was confirmed (by the Jira response, or a later read). It blocks a **new write**, but runs still check for duplicates until it settles.
   - `settled`: proof was read with exactly one survivor **after the settling window** (5.2.4). Only now may a run skip all reads for it.

   A `written` entry never stops duplicate reconciliation; only `settled` does, and only once no racing writer can still be running.
6. **Episode intent is latched.** Once the rules decide to open episode *n*, that decision is saved in `esc:<key>` before any write. The escalation is then created even if the delay recovers before a retry succeeds, followed at once by the "back within threshold" comment. An escalation can be **late but never lost**, and the record shows both. Only opening an episode is latched. Follow-up comments (worse, within, crossed again) state the current truth: one that could not be written before the situation changed is replaced by the comment for the new situation, not posted late. In the ledger its intent is marked `superseded`, so it stays visible rather than vanishing.

#### 5.2.2 The sequence for one effect

```
reconcile(effect):
  1. ledger = kvs.get(fx:<effectId>)
     if ledger.status == 'settled' -> nothing to do
     if ledger.status == 'written' -> settle(effect) (5.2.4) and stop     # no new write, but duplicates are still reconciled
  2. kvs.set(fx:<effectId>, {status:'intended', attempts+1, lastAt})   # write-ahead, never blocks
  3. proof = findProofInJira(effect)                                    # read by key (table above)
     if proof -> kvs.set(fx:<effectId>, {status:'written', writtenAt: earliest proof's created time, ref}); settle(effect); stop
  4. result = writeToJira(effect, effectId)                             # one request, proof inside it
     - success          -> kvs.set(fx:<effectId>, {status:'written', writtenAt: now, ref})
     - definite failure -> keep 'intended', save lastError (400/403/404: will not succeed by retrying now)
     - unknown outcome  -> keep 'intended' (timeout, 5xx, network: the write may or may not have happened)
  5. settle(effect)                                                     # 5.2.4: dedupe now; settle once the window has passed
```

| Your scenario | What happens |
| --- | --- |
| **Crash after the intent (step 2), before the Jira write** | The ledger says `intended`, which blocks nothing. The next run (queue retry, the next event, or the sweep within 5 min) finds no proof in step 3 and writes. **Nothing is lost.** |
| **Crash after the Jira write, before recording `written`** | The proof is inside Jira (property and link, or comment property). The next run finds it in step 3, records `written`, and **does not write again**. |
| **Jira timed out, but the write happened** | The same: step 3 of the retry finds the proof. A request with an unknown outcome is **never repeated blindly**; it is always preceded by a proof search. |
| **Jira failed for real (5xx, 429)** | The intent stays. The consumer returns `InvocationError` with `retryAfter` (30, 60, 120, 300 s; at most 4 retries). After that, the sweep re-evaluates every 5 min for as long as the intent is open. |
| **Jira refused (400, 403, 404)** | The intent stays with `lastError`. The page shows "Delay Escalation could not be created: …" from `esc:<key>.problems`. Retries continue at the sweep's pace (every 5 min), always behind a proof search, so fixing permissions recovers by itself. Nothing is skipped silently. |

#### 5.2.3 Concurrent evaluations

Two evaluations of one turnaround can overlap: queue redelivery, the trigger and a crew action at the same moment, or a duplicated sweep. There are two layers.

**Layer 1: a per-turnaround lease (keeps overlap rare).**
- `lease:<key> = { owner: <invocation uuid>, until }`, created with `FAIL_IF_EXISTS`.
- The lease lasts **150 s**, longer than the consumer's **120 s** timeout. Forge ends an invocation at its timeout, so a holder cannot outlive its own lease.
- A run that finds a **live** lease sets `dirty:<key>` and ends successfully. The holder checks `dirty:` before it releases and evaluates once more if it is set (at most 3 rounds, then it pushes a new queue event).
- A run that finds an **expired** lease (its holder crashed) takes it over: it deletes the lease, then creates it with `FAIL_IF_EXISTS`.
- Release: read the lease and delete it only if `owner` is this run.
- A crashed holder leaves an expired lease and possibly `dirty:`. The sweep queues an evaluation for every turnaround with either, so the change it missed is picked up within 5 min. The crashed invocation itself is also retried by the queue.

The lease is an **optimisation, not the guarantee**. KVS has no compare-and-set, so two runs taking over the same expired lease at the same moment could both hold it. Layer 2 keeps the result correct even then.

**Layer 2: correctness without the lease.**
- **Flags** are state, not events: setting a flag twice gives the same result. Each run re-reads the field and `aveoops-flag` before acting.
- **Creates and comments** are verified after the write (5.2.4), so a duplicate made by two truly simultaneous writers is found and removed by a deterministic rule that both writers apply the same way.

#### 5.2.4 Duplicates from true races: reconcile until settled

> **Revised after the second review.** The first version had each run check only *its own* write, straight after making it, and delete only *its own* duplicate. That does not converge in this case:
> 1. Run A posts comment c1, verifies (only c1 exists) and records the effect as done.
> 2. Run B, which searched for proof before c1 existed, posts c2.
> 3. B crashes before verifying.
>
> c2 would stay for ever, because every later run would see A's "done" and skip the effect. The fix has three parts.

**1. Any run reconciles, not only the writer.** Duplicates are found and removed by whichever run looks next, with the same deterministic rule. Every AveoOps comment and escalation is authored by the same app user, so any run may act on any of them. No run needs to know who made a duplicate.

| Found for one `effectId` | Rule (the same in every run) | Action by any run |
| --- | --- | --- |
| One escalation | – | Nothing |
| Two or more escalations (ignoring those already labelled `aveoops-duplicate`) | The **lowest issue id survives** | Each other one: label `aveoops-duplicate`, transition to Done, comment "Duplicate of TURN-30, created by a simultaneous evaluation; nothing to do here", link Duplicate if that link type exists. Every step is idempotent: a label already present or a status already Done is skipped. |
| One comment | – | Nothing |
| Two or more comments | The **lowest comment id survives** | Delete each other one. A `404` (already deleted by another reconciler) counts as success. |
| **None, although the ledger says `written`** | A person deleted it | Do **not** post again (respect the person); settle with `note: 'removedByPerson'` |

The survivor's id becomes the ledger's `ref` (and `esc:<key>.escalationKey` for escalations), even if it was not the one this run wrote.

**2. A `written` effect stays open for reconciliation until a settling window has passed.**
- `SETTLE_AFTER = 150 s` after `writtenAt`: the lease length, which is longer than the consumer timeout of 120 s.
- Why that bounds every race: a duplicate can only come from a run that searched for proof *before* the first write existed. Such a run had already started, and Forge ends every invocation within 120 s of its start. A run that starts after the ledger says `written` never writes.
- So after `writtenAt` + 150 s, no new duplicate can appear. A reconcile read after that time with exactly one survivor makes the effect `settled`, and later runs skip it with no Jira read.
- Until then, every evaluation of the turnaround reconciles each `written` effect. That is at most two comment lists (turnaround and escalation) plus a property `GET` per AveoOps comment newer than the oldest unsettled `writtenAt` − 5 s.

**3. Something always comes back after the window.** `esc:<key>.unsettled` lists the `written` effects. The sweep queues an evaluation for every turnaround with an unsettled effect older than 150 s, so settling does not depend on another event arriving. If `esc:` is lost, the rebuild (5.2.6) reconciles every AveoOps comment and escalation of the turnaround once. That costs more but is just as correct.

**Why this converges:**
- Duplicates are bounded in time (part 2).
- Every run applies the same survivor rule and idempotent removals (part 1).
- At least one reconcile is guaranteed after the window (part 3).

Once settled, each `effectId` has exactly one live comment or escalation, the lowest id, whatever order the runs wrote, verified or crashed in. Closing rather than deleting a duplicate escalation keeps a trace and needs no delete permission. The app user's permission to delete its own comments is checked in M2 (B9). If it is missing, a duplicate comment is edited to "(duplicate, see the comment above)" and its `aveoops-effect` property is set to `{ effectId, duplicateOf }`, so it no longer counts.

#### 5.2.5 Flags: state, cycles and recovery

**Flags are state, not events, and they have no ledger entry.** Every evaluation compares the desired flag with what Jira shows *now* (the field plus the `aveoops-flag` marker) and acts on the difference. Nothing like "done" can stop a later flag or unflag; the decision is always made again from Jira. That is why the old permanent id `TURN-15/flag/TURN-21` was wrong: it could only ever be done once.

**Cycle ids.** Each period in which a flag is wanted is a **flagging cycle**, with a deterministic id derived from Jira data, so every run computes the same one:

| Flag | Condition | Cycle id | A new cycle starts when |
| --- | --- | --- | --- |
| Task not started on time (D4) | Task not started 5 min after its planned start | `<turnaround>/flag/<task>/late/<waitingSince>`, where `waitingSince` is the task's `statuscategorychangedate` (epoch ms) while it is To Do, or `initial` when Jira gives none | The task is reopened to To Do (`statuscategorychangedate` changes) and becomes late again |
| Turnaround escalated (D4) | Escalation episode *e* is open and the delay is ≥ threshold in crossing *x* | `<turnaround>/flag/<turnaround>/e<e>/x<x>` (crossings numbered from Jira, 5.2.1) | The delay re-crosses the threshold (new *x*), or a new escalation episode opens (new *e*) |

The marker records the cycle: `aveoops-flag { owner: 'aveoops', flagged, cycle, at, removedByPerson? }`.

**Ownership is written in the same edit as the field:** `PUT /issue/{key}` with `fields: { <Flagged>: [{ value: 'Impediment' }] }` and `properties: [{ key: 'aveoops-flag', value }]`. The field and its owner change together or not at all.

| Read now (field · marker) | Desired | Action |
| --- | --- | --- |
| Not flagged · no marker, or `flagged: false` | Flag (cycle *c*) | **Unless** the marker says `removedByPerson` for this same cycle *c*: one edit sets the field and marker `{ flagged: true, cycle: c }` |
| Not flagged · `flagged: false, removedByPerson, cycle: c` | Flag (cycle *c*) | Nothing: a person removed it in this cycle |
| Not flagged · `flagged: false, removedByPerson, cycle: c′ ≠ c` | Flag (cycle *c*) | **New cycle:** flag again; the marker now says cycle *c* |
| Flagged · `flagged: true` | Flag (any cycle) | Nothing, apart from updating `cycle` in the marker if it changed (marker only; the field stays) |
| Flagged · no marker, or `flagged: false` | Flag | **Person's flag:** no write, no ownership, `humanFlag` noted in `esc:` |
| Flagged · `flagged: true` | Unflag | One edit: field cleared and marker `{ flagged: false, cycle }` |
| Flagged · no marker, or `flagged: false` | Unflag | **Never touch** (person's flag) |
| Not flagged · `flagged: true, cycle: c` | – | **A person removed our flag:** marker becomes `{ flagged: false, removedByPerson: true, cycle: c }`, so AveoOps does not flag again **in cycle *c***. A later cycle may flag again. |

Crashes: before the edit, nothing changed and the next run decides again. After it, field and marker agree. There is no in-between state.

If Jira's edit does not accept `properties` together with `fields` (B8), the fallback writes the marker with `state: 'setting'` (or `'clearing'`) and the cycle first, then the field, then the final marker. A run that finds `setting` or `clearing` completes or reverts it from the field's actual value. That gives the same recovery, in three requests.

#### 5.2.6 State is a cache, rebuildable from Jira

`esc:<key>` (episode, open or closed, levels notified, flags owned) is always reconstructible from Jira:
- episodes are the linked Delay Escalations, by `aveoops-escalation.episode`;
- open or closed is the escalation's status category;
- the levels notified are the comment properties;
- the flags owned, and their cycles, are the `aveoops-flag` markers;
- the unsettled effects are the AveoOps comments and escalations newer than 150 s (or all of them, once, on a rebuild).

A lost or corrupt record is rebuilt, never trusted over Jira. Concurrent `kvs.set` of `esc:` (last writer wins) cannot lose an escalation, because the next run rebuilds what it needs from Jira.

#### 5.2.7 Invariants (asserted by the tests in 10.1)

- **I1:** at most one escalation per episode not labelled `aveoops-duplicate`, and exactly one once the episode is latched and Jira accepts writes.
- **I2:** once evaluations settle, each comment `effectId` exists exactly once in Jira.
- **I3:** every latched intent ends with proof in Jira or a visible error in `esc:<key>.problems`. None disappears.
- **I4:** AveoOps never removes or overrides a flag it does not own.
- **I5:** an evaluation with no change in Jira and no change in time-based rules writes nothing to Jira. Once its effects are `settled`, it makes no reads for them either.
- **I6:** a ledger entry never prevents duplicate reconciliation. Only `settled` (read after the window with one survivor) ends it.
- **I7:** a flag is wanted again in every new cycle. Neither a past flag, a past unflag, nor a person's removal in an earlier cycle stops it.

### 5.3 Creating the escalation (one request)

`POST /rest/api/3/issue` as the app:
- project TURN, type Delay Escalation;
- summary "Delay: AI504 VT-ABC, predicted off-block +9 min (TURN-15)";
- ADF description built from plain-text nodes;
- assignee per D3;
- label `aveoops`;
- `update.issuelinks: [{ add: { type: Relates, outwardIssue: TURN-15 } }]`;
- `properties: [{ key: 'aveoops-escalation', value: { effectId: 'TURN-15/e1/open', … } }]`.

The link and the property travel in the create request, so the proof of 5.2 can never be missing from an escalation that exists. Then the turnaround comment (`TURN-15/e1/turnaroundComment`) and the turnaround flag are reconciled as separate effects.

### 5.4 Starting evaluations

| Source | How | Notes |
| --- | --- | --- |
| **Crew action** (Phase 2 flow) | After an applied action, `queue.push({ turnaroundKey, source: 'action' })` | Does not depend on product events or on `ignoreSelf`. A failed push is logged, and the sweep catches up. |
| **Product trigger** `avi:jira:updated:issue` | `filter.expression`: project TURN and type Turnaround Task. In code: ignore changes that touch only Flagged, and ignore turnarounds still being created (`setupComplete` false). Read the task's `aveoops-task.turnaroundKey` (one GET as the app). **Coalesce:** read `pending:<key>`; when it is absent **or older than 30 s**, write it and push with a 3 s delay. Otherwise set `dirty:<key>` and stop. | A burst of events, such as creating a turnaround (about 40 updates), becomes one evaluation. This also **bumps `rev:<key>`**, so board edits reach open pages in about 5 s instead of 30 s (left over from Phase 2). |
| **Scheduled sweep** (replaces the heartbeat; the readiness marker is kept) | JQL as the app: Turnarounds in TURN created in the last 2 days. Keep those whose window (scheduled on-block − 30 min to predicted off-block + 60 min) contains now and that are not completed. Push in batches of up to 50. Clear `pending:` keys older than 2 min. | Catches what time alone changes: late starts, overruns, a delay growing with no Jira edit |

The consumer deletes `pending:<key>` **before** reading Jira, so a change made during an evaluation queues exactly one more.

**The same crash concern applies here, and is handled the same way:** a `pending:` key is never proof that work is queued. If the handler crashes after writing it but before the push succeeds, the key goes stale after 30 s. The next event then pushes anyway, and the sweep queues every turnaround with a stale `pending:`, `dirty:` or an expired `lease:`. Pushing twice is harmless, because evaluations are idempotent.

### 5.5 Consumer (`aveoops-evaluate`, timeout 120 s)

1. Validate the key. Take the lease (5.2.3); if another run holds it, set `dirty:` and end.
2. Read the turnaround as the app, with the same reader the page uses plus `identity: 'app'`.
3. Compute the view; cache the forecast (writes only on change).
4. Bump `rev` if the forecast or flags changed, or if the source is the trigger.
5. Rebuild `esc:<key>` from Jira where needed (5.2.6), then run the rules.
6. Latch new episode intent in `esc:<key>`, then reconcile each effect (5.2.2).
7. Save `esc:<key>`; release the lease; if `dirty:` is set, repeat from step 2 (at most 3 rounds).

Errors: Jira 5xx or 429 returns an `InvocationError` with `retryAfter` (at most 4 retries). Bad data (not an AveoOps turnaround) is logged and dropped.

## 6. Safety

### 6.1 Scope of what the app may touch with no user

The background code writes only to:
- TURN work items that carry an AveoOps property (turnarounds, their tasks, and escalations it created);
- its own KVS keys.

It never changes a task's status. That stays a crew action (Phase 2), and the turnaround's own status is out of scope (D6). It never removes a flag a person set (D4). Keys from events and the queue are validated (`TURN-<n>`), and an evaluation fails closed when the turnaround's property is missing.

### 6.2 Permissions

The app user holds the role `atlassian-addons-project-access` (verified in M0). On a site where an admin removed that role from TURN, the writes fail with 403. AveoOps logs this and shows "AveoOps cannot write to TURN" on the page, using a stored last-error field in `esc:<key>`. The setup check gains a line for it.

### 6.3 Loops

AveoOps's own writes (comment, flag, escalation create) can fire `updated:issue`. Four guards stop a loop:
1. The filter expression drops Delay Escalation events.
2. The handler ignores changelogs that touch only Flagged.
3. `pending:` coalescing allows at most one queued evaluation per turnaround.
4. Evaluations are idempotent: a second run with nothing changed writes nothing, so it fires no event.

`ignoreSelf: true` stays on, as an extra.

### 6.4 Audit

Every escalation records the rule, the numbers and the cause in its description and its `aveoops-escalation` property. Comments and flags are authored by the AveoOps app user. The `esc:` state keeps the episode history (counts and times, no personal data beyond names already in Jira).

## 7. Frontend

- **Detail page:** a banner when escalated ("Delay Escalation TURN-30 open since 10:42, +9 min"), with a link to Jira. Flagged tasks get a flag pill in the table and a small marker on the map. "Back within threshold" appears in the banner.
- **List:** an "Escalated" pill per turnaround (from `esc:` state, batched like the forecast cache).
- **Ramp-team panel:** shows "Flagged by AveoOps: not started on time" on a flagged task.
- No new actions in Phase 3. Raising an escalation by hand is a Phase 4 Rovo action that reuses `createEscalation`.

## 8. Blockers and open points

| # | Item | Plan |
| --- | --- | --- |
| B1 | `ignoreSelf` behaviour for asUser and asApp writes is undocumented | Not relied on (6.3). Observe once after the first deploy (`selfGenerated` in the log). |
| B2 | The filter-expression field names (`issueType` vs `issuetype`) are unverified on live payloads | `onError: RECEIVE_AND_LOG`, and the same check in code, so a wrong expression lets events through rather than silently dropping them. Verify after the first deploy. |
| B3 | Flagged: the field id differs per site, and some sites lack the Impediment option | Look it up by name. If it is missing, skip flags and report it in the setup check (escalations still work). |
| B4 | The error thrown by `FAIL_IF_EXISTS` on conflict is undocumented | Used only for the lease. Any failure is treated as "held" only after reading the key back. Correctness never depends on it (5.2.3). Verify live in M2. |
| B5 | Product events can take up to 3 min (docs) | The crew-action path is direct, so the demo does not depend on it. Board edits are usually seconds (Phase 0: 1.7 s). |
| B6 | TURN-15 is in the past | Create a fresh turnaround for live tests (writes Jira data, needs approval at the time) |
| B7 | Duty manager = reporter (D3) | Fine for the demo; a settings page later if wanted |
| B8 | Does `PUT /issue/{key}` apply `properties` together with `fields` in one edit? (swagger: `IssueUpdateDetails.properties`, but atomicity is not stated) | Verify in M2. If not, use the three-step marker fallback (5.2.5). |
| B9 | The app user's permission to delete its own comments (for 5.2.4) and to transition a duplicate escalation | Verify in M2. Fallbacks: edit the duplicate comment; label the duplicate escalation without a transition. |
| B10 | Is a `GET` by key immediately consistent after a write? (assumed in 5.2.1; widely relied on, not documented) | Verify in M2 on the live site: create, then read by key at once. The verify-after-write step also covers a short lag. |

## 9. Milestones

| # | Milestone | Main files | Done when |
| --- | --- | --- | --- |
| M0 | Read-only checks (this document) | – | **Done 2026-12-11** |
| M1 | Escalation rules (pure) and escalation text | `src/escalation/rules.js`, `ids.js`, `text.js`, tests | Rule table tests green. **Done 2026-12-11** |
| M2 | Effects: ledger (intended, written, settled), proof lookup, duplicate settling, flags with ownership and cycles, lease; Flagged lookup by name; B8 to B10 checked | `src/escalation/effects.js`, `ledger.js`, `lease.js`, `flags.js`, `evaluate.js`, `src/lib/escalationPorts.js`, tests with fake Jira, fake KVS and fault injection | All the 10.1 "Exactly once" tests green, including every crash point and the interleaving test. **Done 2026-12-11** (B8 and B10 are checked live at the first deploy, 11.2) |
| M3 | Evaluate queue and consumer; crew actions enqueue; `rev` bump | `manifest.yml` (consumer), `src/handlers/evaluateConsumer.js`, `taskActionFlow.js` | Bundle check and `forge lint`. **Done 2026-12-11** |
| M4 | Product trigger: filter, coalescing | `manifest.yml` (`filter.expression`), `workItemUpdated.js`, `src/escalation/trigger.js` | Coalescing tests green. **Done 2026-12-11** |
| M5 | Scheduled sweep | `scheduledHeartbeat.js`, `src/escalation/sweep.js` | Window and batching tests green. **Done 2026-12-11** |
| M6 | UI: banner, pills, flag markers | `TurnaroundDetail.jsx`, list, panel | `npm run build:ui`. **Done 2026-12-11** |
| M7 | Deploy (approval), live verification L1–L12, report doc | docs, [PHASE3_LIVE_TESTS.md](PHASE3_LIVE_TESTS.md) | Phase 3 sign-off. **In progress:** deployed, L1 passed live, L1 to L12 automated |

Each milestone ends with `npm test`, `npm run build:ui`, the bundle check and `forge lint`. Deploys and any Jira data changes happen only when approved.

## 10. Tests

### 10.1 Automated

| Area | Tests |
| --- | --- |
| Rules | Every row of 5.1; thresholds exactly at 5, 10, 15; recovery and re-crossing; a closed escalation starts a new episode; completed turnaround; human flags untouched; the what-if never evaluated |
| Effects: idempotency | A second run with nothing changed makes **no Jira writes** (I5); a redelivered queue event changes nothing; a duplicated sweep is harmless |
| Effects: Flagged lookup | The field is found by name; a missing field or missing Impediment option means flags are skipped and reported, while escalations still work |

### 10.1.1 Exactly once: fault injection (`tests/escalationEffects.test.mjs`)

The fake Jira and fake KVS can crash the run (throw and stop) at any named point, fail a request (definitely, or with an unknown outcome where the write happens but the response is lost), and delay a request. Each test runs the evaluation, then runs it again (a retry), and checks the invariants of 5.2.7.

| # | Scenario | Expected |
| --- | --- | --- |
| X1 | **Crash after the intent is written, before the Jira write** (create escalation) | Second run finds no proof, creates exactly one escalation with link and property, ledger `written` (then `settled` after the window) |
| X2 | Same crash point, for each comment effect (turnaround comment, worse/10, within) | Each comment posted exactly once on the retry |
| X3 | **Crash after the Jira write, before `written` is recorded** | Retry finds the proof by key, records `written`, **zero** extra writes |
| X4 | **Unknown outcome**: create times out but happened | Retry searches first, finds it, no second create |
| X5 | Definite failure 503, then success | Exactly one escalation after the retry; `InvocationError` with `retryAfter` on the failed run |
| X6 | 429 four times, then success at the sweep | Created exactly once; the intent survives the exhausted queue retries |
| X7 | **403 on create** | Intent kept with `lastError`; `problems` shown; no blind retry loop; fixing the permission makes the next sweep create it once |
| X8 | **Latched intent, then recovery** before the retry succeeds | The escalation is still created, followed by the "back within threshold" comment; I3 holds |
| X9 | **Two concurrent runs, lease honoured** | One holds the lease, the other sets `dirty:`; the holder runs one more round; one escalation, each comment once |
| X10 | **Two concurrent runs, lease broken** (both take over an expired lease) | Run through every interleaving of the two runs' steps (deterministic scheduler with yield points before and after each request). At rest: one escalation not labelled `aveoops-duplicate` (the lowest id), any loser closed and labelled, each comment `effectId` exactly once. I1 to I4 hold in **every** interleaving. |
| X11 | Holder crashes mid-run (expired lease, `dirty:` set) | The sweep queues it; the next run takes over and completes the missing effects |
| X12 | `esc:<key>` deleted or corrupt | Rebuilt from Jira (episodes, levels, flags); no duplicate escalation or comment |
| X13 | Stale `pending:` (crash after writing it, before the push) | The next event pushes after 30 s; the sweep queues it; no evaluation is lost |
| X14 | The proof search uses only `GET` by key | The fake JQL endpoint is set to throw: the effects still work |

### 10.1.2 Flags: recovery and ownership (`tests/escalationFlags.test.mjs`)

| # | Scenario | Expected |
| --- | --- | --- |
| F1 | Flag, crash before the edit | Retry flags once; marker `flagged: true` |
| F2 | Flag, crash after the edit | Retry sees "already ours"; no write |
| F3 | **Person's flag present** when AveoOps wants to flag | No write, no ownership; later unflag leaves it in place |
| F4 | **Person removes AveoOps's flag** | Marker updated (`removedByPerson`); no re-flag in the same episode; a new episode may flag again |
| F5 | Unflag, crash before or after the edit | Converges to cleared field and marker `flagged: false`; never clears a flag without our marker |
| F6 | Fallback mode (B8: no atomic edit): crash at each of the three steps (`setting`, field, final marker) | Every crash point converges to a consistent field and marker; no person's flag is ever removed |
| F7 | Two concurrent runs flag and unflag the same task in opposite order (desired state changed between them) | The later evaluation's desired state wins; the field and marker agree at rest |
| F8 | Task flagged "not started on time" starts | Unflagged on the next evaluation, through the trigger, the action path or the sweep |
| F9 | **Task flag, second cycle:** flagged (cycle `late/initial`), started (unflagged), reopened to To Do (new `statuscategorychangedate`) and late again | Flagged again with cycle `late/<new waitingSince>`; nothing from cycle 1 blocks it |
| F10 | **Person removed the flag in cycle 1**, then a new cycle | Cycle 1: never re-flagged. Cycle 2 (reopened task, or a turnaround re-crossing): flagged again. |
| F11 | **Turnaround flag across crossings and episodes:** e1/x1 flag, recover (unflag), re-cross e1/x2 (flag), manager closes, e2/x1 (flag) | Exactly one flag edit per cycle start and one unflag per recovery; marker cycle follows e/x |
| F12 | Cycle ids are deterministic: two runs, and a run after `esc:` is deleted | Same cycle id from Jira data alone; no extra flag edits |
| F13 | A flag that is still wanted is cleared by something other than a person (for example automation), seen as "not flagged · `flagged: true`" | Treated as a removal in this cycle (I4: never fight a change AveoOps did not make); a new cycle may flag again |

### 10.1.3 Duplicate settling (`tests/escalationEffects.test.mjs`)

| # | Scenario | Expected |
| --- | --- | --- |
| X15 | **The review case:** run A posts c1, verifies, records `written`; run B (searched before c1) posts c2 and **crashes before verifying** | The next evaluation (or the sweep after 150 s) sees c1 and c2, deletes c2, settles with `ref` = c1. Exactly one comment. A's `written` did not prevent it. |
| X16 | Same, but B's comment gets the **lower** id | c2 survives, c1 is deleted, `ref` moves to c2: the lowest id wins whoever wrote it |
| X17 | Same race for **escalation create**: B's duplicate escalation, creator crashed | A later run labels it `aveoops-duplicate`, transitions it to Done, comments, links Duplicate; `esc:<key>.escalationKey` = the lowest id |
| X18 | Two reconcilers delete the same duplicate at once | One gets `404`, treated as success; no error, nothing else deleted |
| X19 | **Settling window:** a `written` effect is reconciled on every evaluation before `writtenAt` + 150 s; after it, one read with one survivor sets `settled` | After `settled`, evaluations make no comment reads for that effect (I5) |
| X20 | Unsettled effect, no further events | The sweep queues the turnaround after 150 s and it settles; does not depend on another event |
| X21 | **A person deletes** the AveoOps comment, before or after settling | Not posted again; settles with `removedByPerson` |
| X22 | A late racer: a run that started before `writtenAt`, writes 119 s after its own start | Its duplicate is still caught, because 119 s < the 150 s window, so the window bound holds |
| X23 | Delete permission missing (B9 fallback) | The duplicate comment is edited to "(duplicate…)" with `duplicateOf` in its property, and no longer counts as a proof |

### 10.1.4 Other areas

| Area | Tests |
| --- | --- |
| Trigger | Filter fallbacks; Flagged-only changelog ignored; turnaround mid-creation ignored; coalescing (40 events → 1 push); `rev` bumped |
| Sweep | Active window; completed skipped; batches of 50; stale `pending:` cleared; turnarounds with unsettled effects older than 150 s queued; a duplicated run is harmless |
| Regression | All 120 Phase 0–2 tests unchanged |

### 10.2 Live on `development` (after an approved deploy)

| # | Check |
| --- | --- |
| L1 | Catering reports +12 min → within seconds one Delay Escalation, linked (Relates) to the turnaround, assigned to the reporter, with the cause; one comment on the turnaround; turnaround flagged |
| L2 | Report again (it gets worse) → one "worse" comment on the escalation, no second escalation, **at most one every 15 min while it keeps growing** (§5.1.1) |
| L3 | Complete tasks so the delay drops under 5 → one "back within threshold" comment; AveoOps's flag removed; escalation still open |
| L4 | Close the escalation; cause a new delay ≥ 5 → a new escalation (episode 2) |
| L5 | Leave a task not started 5 min past its plan → flagged within about 5 min (sweep); start it → unflagged |
| L6 | A person flags a task by hand → AveoOps never unflags it |
| L7 | Move a task on the Jira board → the open page updates within about 5 s (`rev` bump) |
| L8 | Create a new turnaround → one evaluation, not about 40 (logs) |
| L9 | No loop: after an escalation, invocations stop (logs) |
| L10 | What-if on an escalated turnaround → nothing written |
| L11 | Escalation and comments visible in standard Jira screens and JQL (`issuetype = "Delay Escalation"`, `Flagged is not EMPTY`) |
| L12 | Phase 0–2 checks unchanged |

## 11. Implementation log

### M1: escalation rules and text (done 2026-12-11)

| File | What |
| --- | --- |
| `src/escalation/ids.js` | Effect ids and flag cycle ids (5.2.1, 5.2.5); `parseEffectId` rejects anything malformed (ids read from Jira are data) |
| `src/escalation/rules.js` | `evaluateEscalation({ view, history, now })` → `{ skipped, latch, effects, flags, state, cause }`. `deriveEpisodes` rebuilds the history from known effect ids (5.2.6). `escalationCause` walks the critical path. Constants: threshold 5, step 5, late-start flag 5 min. |
| `src/escalation/text.js` | Summary (≤ 255 characters), description, the four comment bodies and the two proof properties, as plain-text ADF with UTC times |
| `src/turnaround/model.js` | View rows gain `statusChangedAt` (ISO, from `statuscategorychangedate`) for the late-task cycle id. Nothing else changes. |

**Decisions made while building:**
- **Levels are multiples of 5.** Opening at +12 announces level 10, so the next comment is at +15. A jump from 10 to 22 posts one comment, for 20; the levels in between are not back-filled.
- **No "getting better" comments** while still over the threshold; only "within" when the delay goes under 5.
- **On a completed turnaround:** no new episode, no "worse" and no "crossed again". "Within" is still said if it recovered. No flags are wanted.
- **A missing turnaround comment** for an open episode is asked for again on every run until it exists. This is the repair for a run that stopped between the two writes.
- **Stray comment ids** whose escalation is not known are ignored. No episode is invented from them.

**Tests:**
- `tests/escalationRules.test.mjs` (22): every row of 5.1, edges at 4/5, 9/10, 14/15, latched recovery, repair, completed, what-if, no forecast, task flag edges at 5 min, cycles, history order and duplicates, determinism, cause.
- `tests/escalationText.test.mjs` (7).
- All 149 tests pass, the 120 from Phases 0 to 2 unchanged. A mutation check (threshold 6 instead of 5, `>=` instead of `>` for levels, done tasks as causes, latched intents dropped) made the new tests fail each time.

### M2 to M6: effects, queue, trigger, sweep and UI (done 2026-12-11)

*(The growth-comment interval added at M7 is logged separately in [11.3](#113-m7-the-growth-comment-interval-done-2026-12-11).)*

**Files.** Everything under `src/escalation/` is pure (no Forge imports) and runs in the tests. The Forge side is thin: one REST call per port.

| File | What |
| --- | --- |
| `src/escalation/ledger.js` | `fx:` entries: `intended`, `written`, `settled`, `superseded`. KVS keys cannot contain `/`, so `TURN-15/e1/open` is stored as `fx:TURN-15:e1:open` |
| `src/escalation/lease.js` | `lease:<key>` (150 s): created with `FAIL_IF_EXISTS`, taken over when expired, released only by its owner |
| `src/escalation/flags.js` | The table of 5.2.5 as one function, `decideFlag`, including the half-done fallback states |
| `src/escalation/effects.js` | Proof search by key, write-ahead, the write, settling, duplicate removal (comments deleted, or edited when deletion is refused; escalations labelled, commented and closed), and flag reconciliation |
| `src/escalation/evaluate.js` | One evaluation: lease, up to 3 rounds while `dirty:`, history from Jira, rules, effects in order, the `esc:` record, the `rev` bump |
| `src/escalation/trigger.js`, `sweep.js`, `summary.js` | Which edits matter, coalescing, the sweep's choice, and what the page shows |
| `src/lib/escalationPorts.js` | Forge: Jira as the app, KVS, the queue, and the site config (Flagged field id, Delay Escalation type id and the app user id, looked up once a day into `cfg:escalation`) |
| `src/handlers/evaluateConsumer.js` | The `aveoops-evaluate` consumer (120 s timeout). Retries with `InvocationError` after 30, 60 and 120 s, then leaves the rest to the sweep |
| `src/handlers/workItemUpdated.js`, `scheduledHeartbeat.js` | Trigger and sweep. The Phase 0 markers are kept. The trigger also records `selfGenerated` for B1. |
| `manifest.yml` | Consumer `evaluate-queue-consumer` and function `evaluate-consumer` (`timeoutSeconds: 120`). The trigger filter gains `expression: event.issue.fields?.project?.key == 'TURN'` with `onError: RECEIVE_AND_LOG`. **No new scopes**, so no reinstall is needed. |
| `src/turnaround/service.js` | Task readers take `{ identity, extraFields, extraProperties }`; the defaults are unchanged for Phases 1 and 2. `cacheForecast` is exported and says whether the forecast changed. `getTurnaround` and the list add `escalation` (from `esc:`), and owned task flags appear as the row flag `flaggedByAveoOps`. |
| `taskActionFlow.js`, `taskActions.js` | After an applied crew action, one evaluation is queued with no delay. A failed push never fails the action. |
| UI | Detail page: escalation banner (open, back within threshold, or a problem AveoOps could not solve), "Flagged: not started on time" pill and a red pennant on the map. List: "Escalated" pill. Ramp panel: "Escalated" lozenge and a "Flagged by AveoOps" message. |

**Where the code differs from the design above, and why:**

| # | Change | Why |
| --- | --- | --- |
| 1 | **No new escalation or task flag 3 h after the scheduled off-block** ("stale"). An escalation already in progress carries on: its recovery comment and its unflag still happen. The sweep's window ends at the same point, not at predicted off-block + 60 min. | A turnaround nobody completed in Jira has a forecast that keeps moving later, so it would stay "active" for ever. Without this, the first sweep after deploying would have escalated TURN-15 (scheduled off-block 05:55Z) and flagged its tasks, changing existing Jira data. |
| 2 | **Every comment of an episode, including the turnaround comment, waits for its escalation to exist.** It stays `intended` with "Waiting for the Delay Escalation" until then. | The turnaround comment names the escalation by key; posting "opened" while Jira refuses the create would be false. |
| 3 | **The list of effects about to be written is saved in `esc:` before the first Jira write**, as well as in each `fx:` entry. | Found while testing: if a run dies after a Jira write but before saving `esc:`, and the rules then ask for something else, the next run would never look for that write again. Now it finds it, records it and settles it. |
| 4 | **The latched intent to open an episode is found in the ledger**, as `fx:` of episode *n*+1, on every run, not in `esc:`. | It then survives a lost `esc:` record (I3). |
| 5 | **Duplicate escalations are checked on every run**, not only while the effect is unsettled. | It costs no extra request: the escalations are read on every run anyway. |
| 6 | **The trigger does not set `dirty:` when an evaluation is already queued** (a fresh `pending:`). | The queued evaluation has not read Jira yet, so it sees the change. `dirty:` is only for a run that is already running (it holds the lease). |
| 7 | **Duplicate escalations get no Duplicate link.** They are labelled `aveoops-duplicate`, commented and closed. | One step fewer that can fail. The label and the comment name the survivor. |
| 8 | **Create fallbacks.** If Jira refuses an optional part of the create (assignee, description, labels or the link), the create is retried without it. A refused assignee is noted in the description. If the link had to be dropped, it is added straight after the create. | A 400 means nothing was created, so a retry cannot duplicate. One residual risk remains: if the link had to be dropped, a crash between the create and the link leaves an escalation that proof search cannot find (proof is the link). This applies only if Jira refuses `update.issuelinks` on create, which is checked at the first live escalation (11.2). |
| 9 | **B8 is checked by the code itself.** The first flag write reads the issue back. If the marker did not change with the field, it writes the marker on its own, and every later run uses the stepwise mode (recorded in `cfg:escalation`). | No manual step, and the atomic mode is never assumed blindly. |
| 10 | **X10 runs 150 seeded interleavings** of two runs with no lease (plus 100 for a "worse" comment race, and 60 for opposite flag decisions in F7), not every interleaving. | Two runs make dozens of port calls each, so every interleaving is out of reach. A seeded scheduler releases one call at a time in a random order. |
| 11 | **A stale turnaround gets no new "delay growing" or "over again" comments** either (added at M7). | Found by the automated L9: an abandoned escalation's forecast slides with the clock, so each sweep reached a new level and commented, and each comment's settling check queued the next sweep run: a comment every 5 min, for ever. See [PHASE3_TEST_AUTOMATION.md](PHASE3_TEST_AUTOMATION.md), section 6. |
| 12 | **"Delay growing" comments are rate-limited to one per 15 min** (added at M7, §5.1.1). Recovery, "over again" and flags are not. | User decision 2026-12-11 (option C), after row 11 showed how noisy an idle escalation gets inside its active window, not only after it: D1 says "comment at every further 5 min", which on an untouched turnaround means almost every sweep. |

**Tests (217 in all; the 120 from Phases 0 to 2 are unchanged, and the Phase 2 suite gains 2 tests):**

| File | Tests | Covers |
| --- | --- | --- |
| `tests/escalationEffects.test.mjs` | 29 | I5, X1 to X23 (X9b, X10b and X12b are variants), and a follow-up superseded, or recorded when it was written after all |
| `tests/escalationFlags.test.mjs` | 17 | The decision table, F1 to F13, a missing Flagged field, and a completed turnaround |
| `tests/escalationOrchestration.test.mjs` | 20 | Trigger, loop guard, coalescing (40 events, one push), sweep window and choice, lease, rounds, invalid key, what-if, no forecast, staleness, `rev`, summary |
| `tests/taskActionFlow.test.mjs` | +2 | A crew action queues one evaluation; a failed push does not fail the action |
| `tests/helpers/escalationHarness.mjs` | – | A fake Jira and KVS with faults: crash (the run dies; nothing after it happens), fail (an HTTP status), unknown (done, but the response is lost); plus the seeded scheduler |

Mutation checks:
- `decideFlag` re-flagging inside a cycle a person ended: 4 tests fail.
- Settling before the 150 s window: 9 tests fail.

### 11.3 M7: the growth-comment interval (done 2026-12-11)

User decision (option C, 2026-12-11): at most one "delay growing" comment every 15 minutes per escalation. Full design in §5.1.1.

| File | What changed |
| --- | --- |
| `src/escalation/rules.js` | `GROWTH_COMMENT_INTERVAL_MIN = 15`. `deriveEpisodes` tracks, per episode, `lastNoticeAtMs` (from the `at` of each known `open`/`worse`/`crossedAgain` effect) and `pendingWorse` (an unproven "delay growing" intent for the current crossing, from a `pending: true` entry). `evaluateEscalation`'s "worse" branch: completes a pending intent if one exists for this crossing; otherwise, inside the interval, holds (reports `growthCommentHeldUntil`, adds nothing) instead of adding the comment; outside it, adds the comment as before. Recovery, "over again" and flags are untouched. |
| `src/escalation/evaluate.js` | `buildHistory` now reads `at` for every known effect (an escalation's Jira `created`, or a comment's `writtenAt`), and also reads a still-`intended` "delay growing" effect id from the ledger (`state.pending`) as a `pending: true` entry, so a retry or a duplicate queue delivery still finds and completes the SAME comment rather than starting a second one. `saveState` records each effect's `writtenAt` in `known` (it already tracked it for settling; now the rules read it too). |

**Decisions made while building:**
- **Measured from the written time, never from when an evaluation ran.** An evaluation that writes nothing, a retry, and a duplicate delivery all leave `lastNoticeAtMs` unchanged, because it comes only from Jira's and the ledger's own timestamps, re-derived each run (the state is a cache, per 5.2.6).
- **A pending (unproven) comment is completed, not replaced.** If the write failed or its outcome is unknown, the SAME effect id is what the next run sends, with the delay at that later time. A second, larger jump inside the same interval does not get its own comment; the one comment names whatever the delay is when it finally goes out.
- **Records with no `at` (written before this change) hold nothing.** TURN-41's existing comments, logged before this fix, do not retroactively start an interval; the next "worse" comment after the fix is deployed is not blocked by them. (They still count as "already said" for their own level, as before.)
- **A new episode starts its own interval from its own creation**, whatever the previous episode's interval was doing.

**Tests (+13, 264 in all):**

| File | Added | Covers |
| --- | --- | --- |
| `tests/escalationRules.test.mjs` | 6 | The 15-min boundary; measuring from the right notice (worse vs. "over again" vs. "within"); a big jump still held then said once; recovery/"over again"/flags/new-episode never held; a pending intent completed (not replaced) and not counted as said; legacy records with no `at` hold nothing |
| `tests/escalationEffects.test.mjs` | 2 | A failed growth comment is completed on the retry, stating the current delay, not replaced by a second comment at the new level; the interval survives a lost `esc:` record AND ledger (rebuilt from Jira's own times) |
| `tests/phase3Live.test.mjs` | 6 (replacing 1) | L2: the 15-min boundary end to end, repeated sweeps not moving it, a large jump, a 503 retried into the same comment, a duplicate queue delivery, the duplicate-report case restated; L3: "over again" and the flag are immediate, growth still waits from it; L4: a new episode starts its own interval even inside the previous one's |

Mutation checks (all four caught; restored afterwards):
- Removing the hold (always allow a "worse" comment): 14 tests fail.
- Not completing a pending intent (always add a fresh comment): 2 tests fail.
- Not reading comment times back from the state record: 3 tests fail.
- Not saving `writtenAt` on known effects: 2 tests fail.

`npm test`: 264/264 pass. `npm run build:ui`: built, no errors. `forge lint`: not run this time (no `manifest.yml` change, and the CLI session was not logged in when tried); rerun it before the next deploy regardless, per AGENTS.md.

Both were restored. `npm run build:ui`, the bundle check (0 errors, 0 warnings) and `forge lint` (no issues) all pass.

### 11.1 M7: automated live tests (2026-12-11)

L1 to L12 now run offline against the real code: `npm run test:phase3`, 32 scenario tests plus the unit tests, 250 in all.
- How it works, the audit and the remaining read-only live checks: [PHASE3_TEST_AUTOMATION.md](PHASE3_TEST_AUTOMATION.md).
- Latest results: [PHASE3_TEST_REPORT.md](PHASE3_TEST_REPORT.md).

### 11.2 To check live at M7

| Item | How |
| --- | --- |
| B1 `ignoreSelf` | `selfGenerated` in the trigger marker, and the logs after AveoOps flags a task |
| B2 filter expression | A board edit on a TURN task reaches the trigger (log line "Trigger: … changed") |
| B4 `FAIL_IF_EXISTS` | No "busy" evaluations when only one is running (logs) |
| B8 atomic flag edit | `cfg:escalation.flagWriteMode` stays `atomic`; otherwise the log says it switched |
| B9 deleting comments | Only shows if a duplicate ever occurs; the fallback is tested |
| B10 read after write | No duplicate escalation or comment in L1 to L4 |
| Create request | L1: the escalation is linked (Relates) and assigned in the same create, with no "Jira refused …; retrying without" warning in the logs |

