# ticker-wake

Interim ticker-wake deliverer for an Orca host (orca1). It reads `dueWakes`,
types one short nudge into the idle terminal of each worker on this host whose wake
carries a TICK or a task event it names (an assignment, a stall alarm or a
finished child; alone, or joined with a MENTION), and acks
the wake by proof. It reuses the attention
router's terminal and idle helpers (`../orca-attention-router/router.ts`,
including the C1 empty-composer rule) and shares no token, ledger or lock with
the router. Retire it when hadron-cli#907 (C1, delivery inside the host poller)
ships.

**Status and boundary.** Merging this script does not run it. Starting it on orca1
is a separate host grant and rollout receipt (which workers, what cadence, who
operates it); no activation, token spend or production acknowledgement is implied
by this README, the PR, its approvals or its merge. Use `once --dry` to see what a
pass would do without typing or acking anything.

```
tsx scripts/ticker-wake/ticker-wake.ts once [--dry] [--budget <seconds>=300]
tsx scripts/ticker-wake/ticker-wake.ts loop [--interval <seconds>=120] [--budget <seconds>=interval]   # each at least 10
```

Config: the router's `~/.config/hadron-orca-attention-router/config.json`
(app, `hadronCli`, `orcaCli`, `stateDir`, and an optional roster). State lives
in `<stateDir>/ticker-wake/` (`lock`, `receipts.json`, `needs-person.json`, `needs-person-evicted.log`, `holds.log`).

**Receivers (#2138, Hugo #26221).** The roster is not hand-kept. A hand-kept
file missed 17 subscribed workers, whose wakes stayed due while every pass
logged them as not on the roster. Each pass now reads every live ticker of the
App and its live subscribers (`tickers { subscribers }`, paged), and lists
Orca's terminals. A worker is reachable on this host when exactly one worktree
among those terminals carries its CLI binding
(`<git-dir>/hadron-team-session.json`, written by `hadron team session start`),
and that binding names the worker's CURRENT session (George's #2161 P2, Ada
#26314). The script reads the worker's newest session from the server
(`sessions(workerRef, limit: 1)`, newest first). It must be open, be that
worker's, and be the binding's `sessionId` in the binding's `appId`. A binding
left behind after the worker's session ended, or after the worker was rebound
elsewhere, is stale. That way, a terminal reused later in that worktree is never
taken for the worker. Among several bindings for one worker, only the current
one counts. A failed session read holds. The read is made once per worker per
pass, only for workers it needs.
`resolveTerminal` still picks the agent terminal in that worktree at delivery.
A roster row in the config file, if there is one, overrides the binding for
its worker (worktree and terminal pin). Any due worker is delivered this way,
including one that subscribes to nothing (an assignee's task wake). Once per
pass, the script logs every subscriber or due worker it can't reach, with why:
`no binding` (no worktree on this host is bound to it, or two are bound under
its current session), `stale binding (...)` (session ended, replaced, of
another worker or App, absent, or unreadable), or `no terminal` (bound, but no
connected, writable terminal in its worktree). A roster-file row is the
operator's statement and is not session-checked. An
MCP-bound worker leaves no binding file, so it shows as `no binding`. A failed
subscriber read stops the pass, as a failed `dueWakes` read does.

## Contract

- **The server's tick line (#2754, cor:agt:080:23, :26).** `dueWakes` selects
  `tickText` on each wake. When it is a non-empty string the script can type as
  one line (1 to 4,000 characters, no control character, tab, line break, U+2028
  or U+2029), the typed text starts with it, byte for byte, then one space, then
  the rest (the displaced "Fresh tick request" prefix, the nudge, the open-task
  line). It is the server's whole line, even when it re-names a task an earlier
  send named, and the script never trims, parses or re-renders it. A null or
  absent `tickText` adds nothing. One the script can't type as a line is
  dropped: today's nudge goes out and the pass logs the worker's name and
  `tick line not typeable`, never the text. The line changes nothing else:
  which wakes are delivered, coverage keys, receipts, the ack and its proof,
  the gates and their order. **Deploy order:** the server with
  `DueWake.tickText` and `WakeReason.action` (#2733) must be live before this
  script runs anywhere, since a server without them rejects the whole read and
  the pass stops; updating the checkout on orca1 is a separate host grant, and
  `once --dry` comes first.
- **Nudge (#2138 §5.2).** One line that names the exact commands, checked
  against the released CLI v0.26.0: run `hadron team chat read --mentions-me
  --limit 1` (it prints `cursor #C; channel head #H`), then `hadron team chat
  read --mentions-me --since C --all` and act on the tagged messages it
  returns; only if that read succeeded and you saw all of its output (if your
  tool truncated or saved it, read the rest first; if you can't, don't mark),
  `hadron team chat mark-read --through H` with the H that read printed; then
  continue your in-progress work; end your turn only if you have none (a tick
  lands mid-build too, so it never tells a worker to stop; Diego, #28498).
  Never an unfiltered
  catch-up. A `coordinator-tick` wake (or one carrying it with another ticker)
  asks for the coordinator's base tick instead: "run your base tick
  (coordinator-system:tasks:on-base-tick): first the tagged check: …; then the
  sweep of your owned tasks, alarms and ready heads", so the nudge never tells
  a coordinator to skip its sweep (#2138, Marco #26709), unless that
  `coordinator-tick` reason's own `action.state` is `MAPPED` and the server's
  tick line is typed with it (#2754): then that line already names the task and the nudge carries the ordinary
  tagged check. Under UNMAPPED, UNRESOLVED, WITHHELD or no action (an App-key
  credential usually sees WITHHELD) the base-tick sentence stays, so a
  coordinator is never told less than before; another ticker's state never
  counts. Why two reads: a read without `--since` returns only the newest
  page (George, #2156 P2), so marking through its head could bury older
  tagged messages; `--since C --all` walks every page forward from the read
  mark and fails as a whole if a page fails. Each read samples its head before
  fetching, so a message posted after the read stays unread. The mark-read
  moves the read cursor and stamps the channel check that #2154's evidence
  resolver reads (Codex turns that obeyed the older text read with their own
  `--since` and never marked read, Yuri #26114). A task
  assignment also names the task (`hadron team task get <id>`, or `task list`
  for several). A `live-check` ticker fires an ordinary TICK reason, so it is
  delivered exactly like any tick.
- **Reasons.** TICK, or TICK joined with MENTION: nudge once, then ack. Since
  #2069 (landed in #2102) a MENTION-only reservation absorbs a later tick, so a
  worker holding an outstanding mention is offered a TICK+MENTION wake; skipping
  it would starve that worker of ticks. Since R53 (#2072) acknowledging a wake
  moves no message mark: it records the tick and spends the reservation, and the
  mention stays unread and due (an S1 batch or `hadron-chat-send` delivers it,
  never this script). A TASK reason for an assignment (`ASSIGNED`,
  `REASSIGNED`, `MATCHED`), alone or joined with ticks or a mention, is nudged
  once naming the task, then acked; the ack records the task event delivered,
  which the nudge made true. Task events are covered by the receipt like ticks,
  so a re-offer never names the same task twice to the same receiver. A stall
  `ALARM` or a `CHILD_FINISHED` (#1704) is delivered the same way. An alarm
  names its task and its stall rule, which the script reads from the alarm
  itself with `agentTeamEvents(taskRef, alarmsOnly)`, paging by the last event
  read until the exact id turns up or the history ends (the history is oldest
  first and keeps acknowledged alarms, George's #2160 P2). If a page fails, the
  cursor stalls or 50 pages pass, the wake is held. If that read fails, the
  alarm is not found, its rule is not a plain rule, or someone already
  acknowledged it, the wake is held for the next pass. The nudge tells the
  receiver to act and then run `hadron team alarm ack <eventId>`: delivery is
  never an acknowledgement (cor:agt:050:20), so only the receiver can stop the
  climb. A finished child names the child task. `END_SESSION` stays left alone,
  because it needs the host poller, which isn't running. Any other task event,
  a TASK reason without its
  task or with an id that is not a plain id, or an unknown reason leaves the
  whole wake alone, neither nudged nor acked (its proof would record those
  events delivered unseen). A MENTION-only wake is ignored and never acked:
  there is no mention-ack path.
- **Timing (R63).** The server owns it: each wake carries `anchorAt`,
  `deliverAfter` and `busyDeadline` (Liam's seam, hadron-server#2017 (S1)
  branch). Nothing is typed before `deliverAfter`; a busy terminal is held until
  `busyDeadline`, after which busy alone stops vetoing. Nothing is recomputed or
  remembered locally, so a re-offer, join or restart cannot restart it, and a
  wake without timing (old server) is held.
- **A pass fits inside one cadence (#2138 experiment).** Tick 1 on orca1
  (#26038) ran a serial pass of ~34 wakes for ~30 min: a 60 s busy-wait per
  busy worker plus the turn-start wait. So: a busy terminal is *probed*
  (`tui-idle` with a 500 ms timeout, not `busyWaitMs`) and, short of the
  server's `busyDeadline`, held to a later pass. Wakes are served oldest
  anchor first, and once the pass budget (`--budget`; 300 s for `once`, the
  interval for `loop`, which it may not exceed) is spent no new delivery
  starts and the rest wait for the next pass. A proof older than 10 minutes
  (the server refuses one past 15) is re-fetched before its ack, and a proof
  the server calls `WAKE_PROOF_STALE` is re-fetched once and retried; the fresh
  proof is acked only when the confirmed receipt covers all of it, otherwise
  the next pass names only the new work. The loop runs on fixed slots: a pass
  that overruns its slot skips the slots it covered (logged) instead of
  running back to back. A second instance is refused by the lock.
- **No turn-start wait per send (#2138, Hugo #26099).** Each resolve plus
  send used to cost ~30 s, almost all of it two 15 s `--wait-submit`
  observations that Orca almost never confirms. A send now observes for 2 s
  (`SUBMIT_PROBE_S`; Orca never resends on that timeout, it returns the
  input-accepted receipt), and an accepted send is resolved on evidence later
  (below). Sends to different workers run concurrently, up to 8 in flight
  (`DELIVERY_POOL`); the reads and receipt writes around them stay serial on
  one thread. Two workers that resolve to the same terminal never have sends
  in flight at once: the second is held to a later pass. If a delivery fails,
  no new one starts, and the pass fails only after every send in flight has
  finished and written its receipt.
- **Composer.** Unconditional, deadline or not: a nudge is typed only when a
  read shows the composer empty with no Orca draft (even when `tui-idle` holds);
  a draft, question/menu, unknown input or identity holds. Nothing is cleared or
  interrupted.
- **Typed once.** A send counts only when Orca's receipt stages include the
  exact stage `turn_started`. **The intent is written first**: before anything is
  submitted, `receipts.json` gets an unresolved entry for the wake, so a crash or
  a failed receipt write after Orca took the input can never lead to the same
  wake being typed again; if the intent cannot be written, nothing is sent. A
  confirmed send turns the entry into a delivered-tick receipt (coverage +
  receiving terminal incarnation) before the ack; a lost ack is retried ack-only
  for a proof fully covered by a receipt for the same receiver. New ticks, or a
  replacement terminal, get a fresh nudge that names **only the uncovered**
  ticker work (if that cannot be identified, the wake is held). A structured
  refusal with no request id typed nothing: the intent is withdrawn and the wake
  is retried. A failure that names a request id is reissued once with that same
  id. Accepted-without-`turn_started`, an unparsable receipt, an intent whose
  outcome is unknown, or a failure after possible submission is *ambiguous*:
  never retyped, never acked, kept without expiry. If Orca gave a request id it
  is reconciled on later passes by reissuing that exact request (which never
  types twice). Unreadable or malformed receipt state (not a plain object, bad
  entries) stops the pass.
- **Diagnostics.** Log lines and stored `detail` fields carry a fixed class and,
  when the server or Orca named one, a code from a FIXED public vocabulary (a code or an error name that is not in it, however ordinary it looks, is logged as `other`; for example
  `graphql error WAKE_PROOF_STALE`, `send refused: composer_not_empty`). Never the
  raw message, stderr, wake proof or any typed or screen text. An exception that is not this script's own (a router helper, the runner, a bug) is reduced at the outer boundary to a class plus a known code (`helper failed (backend_failure)`, `unexpected Error`, `unexpected other`).

## Resolving an ambiguous entry on evidence (#2138)

Orca often reports a nudge `input_accepted` without `turn_started` (#26072),
so most sends end ambiguous. On each later pass the script first reissues the
entry's request by its id; a confirmation settles it. Otherwise it becomes a
delivered receipt, and the next pass recovers it ack-only (never a retype),
only when ALL of these hold:

1. Orca **accepted** the input under a request id (detail `accepted, turn start
   not confirmed`). An intent-only or unparsable entry is never resolved this way.
2. The **receiver** (terminal handle and incarnation) is the same.
3. The **composer** reads provably empty (the text is not sitting in it). It
   types nothing, so a busy terminal does not veto it.
4. The worker's own session **checked the team channel after the send**:
   its `checkStatus.lastCheckedAt` is later than the value the script read
   and recorded on the entry just before the send (`checkedBefore`; null if
   the worker had never checked). Both times are the SERVER's, stamped by its
   database clock, so host/server clock skew cannot move the comparison
   (Liam #26163: alpha's database ran about 19 s behind the host, so a check
   right after the nudge read as before it against the host's send time). If
   that pre-send read fails, nothing is sent and the wake waits for the next
   pass. An older entry with no `checkedBefore` stays held. For each task
   assignment the send newly named, that task must also be `STARTED` (or
   `FINISHED`) with this worker as assignee. An alarm or a finished child has
   no such proof, since its receiver need not be the assignee, so for those the
   channel check is the only evidence, as it is for a tick. The task ids are recorded on the
   receipt at send time (`tasks`), because starting a task removes its
   assignment wake (#2154 P2); an older receipt that covers a task without
   that record stays held.

A timeout alone never resolves an entry. After 2 team-tick cadences (20 min),
Ada's #26811 ruling allows **one fresh request for strictly newer tick work**
when the old send is still unresolved (including a failed send carrying a request
identity that Orca never reported accepted), the composer is provably empty, and the same
terminal handle/incarnation still receives it. Busy/deadline, draft, identity,
server-timing and pre-send server-check guards still apply. The incarnation is
checked again after reconciliation/evidence reads. No new tick means no new
request; task events alone cannot unlock it. Newly arrived task events bundled
with this recovery wait for the ordinary next pass (or the replacement
request's reconciliation if it also remains ambiguous); the recovery nudge
only names newer ticks. The fresh text still uses
`nudgeText`, with a fresh-request timestamp, and uses no old `--retry-request` id.

Before recording the new intent, the original ambiguous entry is retained in
`needs-person.json` with its worker, original age, text, identity and evidence.
It is logged `needs a person` on later passes, including after a confirmed
replacement is acked. Neither elapsed time nor sending a newer request changes
that old entry into delivery evidence. An archive write failure stops the send;
unreadable/malformed archive state stops the pass. Old unresolved task/tick
coverage is not named again, and a proof containing unresolved work is not
acked. A confirmed newer tick can ack its own proof without certifying the old
request. If the replacement is itself ambiguous, it has its own two-cadence
wait before another strictly newer tick can qualify; re-offering the same tick
never creates another fresh request.

Classify old entries by hand; a stranded draft is never submitted or cleared. Residual: a channel check the worker made on its
own, not because of the nudge, also counts; acking the tick is still true then,
since the check the tick asks for was done.

### A stranded draft is detected and listed for a person (#2138, Ada #26150)

Sometimes Orca accepts the nudge but its Enter never submits it (Hugo #26131:
five nudges sat 2 to 7 minutes on idle terminals, then submitted on their own).
The text stays in the composer, so condition 3 can never hold, and reissuing by
id does not help: `--retry-request` replays the stored receipt and writes
nothing (Hugo's host check, #26146).

The script recognises such an entry and **never sends a keystroke** for it. It
counts as stranded only when ALL of these hold:

1. Conditions 1 and 2 above (accepted under a request id, same receiver).
2. Orca's composer `draft` equals the entry's recorded `text` exactly
   (trailing whitespace ignored), and the rest of the composer reads empty.
3. The terminal is idle (tui-idle or the screen's idle proof).
4. At least 60 s have passed since the send.

Then `strandedAt` is recorded in `receipts.json` once (never rewritten), and
the pass logs `stranded draft, <N>s ...; needs a person`. The entry stays
ambiguous: if the draft submits on its own and the worker checks the channel,
it resolves on evidence as above. Otherwise a person decides, as below.

Why not press Enter: Orca's bare `--enter` is a raw write bound to neither the
terminal incarnation nor the expected draft, so a terminal replaced (or typed
into) between the script's read and the keystroke would get it (George's
#2157 P2). Automatic submission waits for an Orca conditional submit bound to
both: `hrn:node:hadronmemory.com:hadron-server:findings:orca-conditional-submit-for-stranded-drafts`.

## Needs-person escalation post (#5579, #5626, #5754)

When a needs-person entry is first retained, its pending page is recorded in the same durable `needs-person.json` write. The tail attempts at most one pending page per pass, in queue order, after deliveries settle. A lookup error, timeout, or interrupted lookup keeps the page pending and rotates it to the back so other entries can proceed. A definitive answer with no usable reporting line may resolve the configured fallback or an App manager. An eligible App owner is selected before the lower-priority organization lookup, so an unavailable organization read cannot change that answer. Failures are logged with a closed diagnostic. A legacy entry without queue state is treated as already attempted and is never backfilled. The body contains exactly one mention and safe identity fields, never the wake text or detail; the post does not acknowledge the wake. It uses only the worker session bound in the configured absolute `tickerEscalation.postingDir`, resolving the first live reporting-line head, otherwise the configured fallback, otherwise an App manager.

The shared escalation deadline is `T = min(90 seconds, floor(pass budget / 2))`; a page starts only when at least T remains. Destination reads and the post share that monotonic deadline. On timeout the script kills the child process group and waits for it to be reaped before releasing the pass. It also kills any remaining group members when the CLI parent exits; if termination cannot be confirmed it holds the lock. The tail adds at most T plus scheduling and process-reaping overhead; delivery or synchronous disk I/O can overrun a slot independently. The single-instance lock refuses overlap and loop mode skips overrun slots, delaying later wakes without duplicating them.

Two limits of this script's process control (#5863). Process-group containment reaches only the members of the child's own group: a descendant that starts a new session (`setsid`) leaves the group and is neither killed nor waited for. Signals address a PID or process-group number, and the operating system can reuse that number after a process ends, so a signal or an `ESRCH` answer is not proof of which process it reached; this is a residual of OS signaling. The #5754 rule is unchanged: when termination cannot be confirmed, the script holds the lock rather than release it.

A limit of this script, not a platform rule: while `tickerEscalation.postingDir` is unset, each pass logs `posting directory unset` for the page at the head of the queue and leaves it pending, so new cases can remain pending, subject to the queue cap and the retention rules below: at capacity, when no safe slot is freed, a new case is retained as terminal `capacity-skipped` instead and is never posted. Setting the posting directory later lets the tail send only the pending pages still retained, in queue order and one per pass. The script adds no age expiry for them.

Lookups happen while a page is pending. Immediately before a post starts, the script durably marks the entry attempted. A crash or timeout before the marker leaves it pending; from the marker onward it is never retried, even if the child did not start or its outcome is unknown, so a page can be lost. A missing posting directory, no destination, or a failed lookup is logged and left pending for a later pass. A missing filesystem directory is a spawn failure (exit 1). A failed post is classified from the CLI JSON error envelope first: a string `serverCode` is logged as a refusal (unknown codes become `other`). Without a string code, exit 4 falls back to `posting directory unbound` as a classification, not proof of cause; another nonzero exit logs `post failed: exit N`. A refused page is permanently lost to this sent-once path.

At most 1,000 pending and attempted queue-bearing entries are kept. Pending entries and retention-protected entries are not evicted. An attempted tombstone is retired only when it is not the newest or current-receiver entry, no active receipt can reconstruct it, and its archive record is durable. At capacity, eligible attempted rows for the worker being retained can be retired in enqueue-sequence order even below the per-worker retention cap (ordinary per-worker overflow retirement still sorts by retention time); other workers remain protected when their current receiver cannot be proven. At capacity when no safe slot is freed, the new case is retained as terminal `capacity-skipped`, the usual displacement and wake proceed, and a closed-code capacity line is logged; it will never be posted later. Skipped cases are outside the queue cap and follow retention protections, so the cap is not a bound on the entire state file. An uncertain retention write instead stops that displacement and leaves the original receipt.

One page per pass does not itself enforce the team-chat rate limits: the posting worker can send other messages, and slots may be short. Under `hrn:node:hadronmemory.com:specs:cor:agt:020:14`, a worker may post 10 messages in a rolling minute and 60 in a rolling hour across Channels. A typed `TEAM_CHAT_POST_RATE_LIMITED` refusal names the limit and reset, stores nothing, and is not retried in a loop; the first refusal in an hour raises one alarm up the dark-worker chain.

The post is not the alarm. The server independently raises and escalates its own wake and task alarms (`hrn:node:hadronmemory.com:specs:cor:agt:080:28` and `hrn:node:hadronmemory.com:specs:cor:agt:050`); the rate-limit alarm is a second, independent alarm.

## Recovering an ambiguous entry (a human decision)

### Retention of `needs-person.json` (#2363)

The file is bounded per worker: at most `max(NEEDS_PERSON_CAP_PER_WORKER, protected)` entries for one worker (the cap
is 20). Protected, never evicted: the worker's newest entry by `at`, and every entry whose receiver is the worker's
current receiver (the entries `unresolved` reads, so evicting one could let an old prompt be typed again). Other
entries go oldest first. Before an entry leaves the file, one JSON line (worker id, receiver, `at`, request id; never the
wake text or detail) is appended to `needs-person-evicted.log`; that log is the only record that an earlier prompt may
have executed, so it is append-only and no age trims it. A failed log write keeps the entry (the worker stays over the
cap until the next retention) and the pass logs it with the error code; a crash between the two writes leaves a duplicate line, never a lost
record. An entry already in the file (same worker, receiver, `at` and request id) is skipped and never overwritten; each skip is counted, the first skip of an entry logs one line, and the run ends with one
line giving the total skipped and the number of entries (never a repeated line per pass).
Eviction never acknowledges a wake or task, marks chat read, or certifies non-execution.

The script never certifies or discards an unresolved request automatically.
The newer-tick path above moves a copy into `needs-person.json` before replacing
the active `receipts.json` entry. Archived entries are diagnostics for a person,
not sent receipts: they are never automatically replayed or used to acknowledge
work. The steps below apply to an **active** entry in `receipts.json`; do not
replace a newer active request with an older archived one.

An entry in `receipts.json` with
`state: "ambiguous"` and no request id (for example `detail` "send intent
recorded before submission; outcome unknown") holds that worker's wake until a
person classifies it. Look at the worker's terminal (`orca terminal read
--terminal <handle>`, the `handle` stored in the entry) and the worker's own
turn history, then choose ONE:

1. **Confirmed delivered** (the nudge text is in the terminal and a turn started):
   do **not** delete the entry. Change its `state` to `"sent"` and keep its
   `coverage`, `receiver` and `at`. The next pass then recovers ack-only. Deleting
   a delivered entry lets the same ticks be typed again.
2. **Never submitted** (nothing was typed and no turn started): delete the
   entry. This is the only case where deletion is safe; the next pass sends
   afresh.
3. **Cannot tell**: leave the entry. The worker stays held and is not nudged; the
   wake stays due and nothing is lost.

If the user has paused or stopped the worker, leave its entry and its wake alone.
Never edit either state file while a pass is running (one instance per state dir).
- **One instance** per state dir. Acquisition is an atomic hard link; a dead
  owner's lock is replaced only by a contender holding the exclusive
  `lock.takeover` file, after re-reading the lock, so a replacement owner is
  never unlinked.

Dependencies: landed on main: #2067 (footer rule), #2068 (#2078), and #2069, R53 and R63 with S1 (#2102); still open: hadron-cli#907 (this script is the interim for it). The `turn_started` stage name is from Orca's documented receipt and recorded sends, and was
captured on real scratch terminals by independent QA at the reviewed head (a Claude Code 2.1.303 terminal
and a Codex terminal, against a shim or an isolated S1 server; see the PR receipts). That evidence is
for the head it names and does not carry to later heads by itself.
Verified by the 63 fake-runner and contract tests (the contract tests build the schema from the real typeDefs); live-host rollout
evidence is separate.

### A prior receiver that is provably gone (#2275 partial slice)

An ambiguous receipt for another receiver stops holding the worker only when a
successful, complete current terminal inventory proves that the prior
handle/incarnation is absent. Completeness requires Orca `result.hostScope`:
at least one legible covered host, with any omitted hosts restricted to
`runtime:` peers (which own separate control planes). Missing scope or an omitted
local/SSH/unknown host holds, even if all returned terminal rows look valid.
A reused handle needs a known different incarnation. Failed or partial lists,
unknown identities, and a still-present
old incarnation (even disconnected or unwritable) remain held.

**Identity across handles (#2362).** Nothing in Orca's `terminal list` contract or its
source is available here to show that an incarnation keeps one handle for life (a live
sample of 116 rows on 2026-11-21 had unique handles and unique incarnations, which shows
no aliasing today and proves nothing about the contract). So absence is judged against
the whole listing, not the prior handle: a row under ANY handle that names the old
incarnation, or any row whose incarnation is empty or unknown, keeps the receipt held.
Only a complete census in which every row has a known, different incarnation proves the
old one gone. This is conservative: it can hold a worker longer, never replace early.
The at-least-once notification limitation and the no-retirement-ack rule are unchanged.

Before replacement, the script checks the inventory and current incarnation
again and applies the normal composer, draft, timing and idle rules. It keeps
the old request in `needs-person.json`, then atomically saves normal unresolved
send intent for the current receiver. A crash or failed write keeps an
ambiguous receipt; unrelated workers' receipts are preserved. It neither
replays the old request ID against the new receiver nor acknowledges a wake,
task, or chat read merely because the local receiver changed.

This is **at-least-once notification recovery**: an accepted old prompt may
have executed before its terminal died. The replacement may name unacknowledged
work again; it is not an exactly-once claim. The worker still reads the server
cursor and current task state. Only confirmation of the new send can support
the normal acknowledgement path.

This slice does not change family derivation, relaunch scripts, existing host
receipt files, same-receiver never-accepted recovery, or escalation. Tests use
synthetic mocked hosts; deployment and any existing-state remediation remain
separate host-manager actions.

### Failed request identities can yield to newer ticks (#2275 slice A)

After the same 20-minute window, a failed request with an identity, including
a `; same-id retry:` failure, can yield to a strictly newer tick under the
same receiver/incarnation, empty-composer and idle/send guards above. The log
still says `Orca never reported the input accepted` and `needs a person`;
the old request is not retyped as a fresh prompt. Its coverage is archived
before the replacement intent is atomically persisted, preserving other receipts.
Displacement itself never acknowledges a wake, completes a task or marks chat read.
A failed same-id retry cannot prove the old prompt never ran: this is
**at-least-once notification recovery**, relying on the server cursor/task protocol,
not exactly-once delivery. Families derivation, relaunch changes, escalation and
existing receipt remediation remain separate; rollout requires Hugo's actual grant.

## Open-task line (#2613)

Every wake this script types ends with ` You have N open task(s) (as read when this was sent); run `hadron team task mine`.` when the delivered worker holds assigned PENDING or STARTED tasks in the wake App (the same set as `hadron team task mine`). The count comes from the existing `agentTasks` read under this script's credential, shared in `scripts/lib/openTaskLine.ts`. Zero adds nothing; a refused, malformed or over-budget read also adds nothing and never says "none", and logs ONE diagnostic per delivery attempt naming only the worker and a closed reason (`refused`, `malformed`, `timeout` or `page_cap`), never anything the read returned (#2630). The count is the read as of send: it is read before the final gates and is never revalidated after them. Existing wake text is unchanged ahead of the added line. Merging deploys nothing. Fresh/recovery briefs and the future in-poller delivery (hadron-cli#907) are out of scope; that delivery needs the same line.

## Hold reasons (`holds.log`, #2746)

A worker's hold reason otherwise goes only to stdout, which on a host that runs the loop as a system-journal user is
unreadable to the operator. Each non-dry pass therefore appends one line per worker whose wake was held, left alone or
not confirmed: `<iso time> <worker name> <worker id> <code>`. The code is one of a closed list (`HOLD_CODES` in
`ticker-wake.ts`, e.g. `no-receiver-on-host`, `unreconciled-earlier-send`, `send-unconfirmed`, `pass-budget-spent`);
nothing else is written, so no wake text, tick line, proof, request detail or server message reaches the file. A name or
id outside its plain shape is written as `-`. A delivered wake writes nothing. The file keeps the newest 200 lines, is
replaced atomically with mode 0644, and a failure to write it is logged and never fails the pass. `--dry` writes nothing.
