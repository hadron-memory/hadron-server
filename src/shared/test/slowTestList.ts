/**
 * The slow tests: what a whole-suite `pnpm test` leaves out (the rules and the ways to run them are in
 * `slowTests.ts`).
 *
 * Keyed by test file (repository-relative, forward slashes); each entry is a test's full name as vitest's JSON
 * reporter prints it: its describe titles and its own title joined by single spaces. `slowTestsSetup.ts` fails a file
 * whose entry names no test, so a rename or a deletion shows up as a failure that says which entry to fix.
 *
 * Chosen on 2026-12-03 from two full-suite runs: every test that took 5 seconds or more in BOTH a run on the shared
 * Linux host (4 workers, before the row-aware cleanDb) and a run on a 14-core Mac (13 workers, after it). The comment
 * above each entry gives the two measured times in that order. 70 tests in 37 files, about 1,050 s of the first run's
 * 11,927 s of summed test time. These are tests that are slow because of what they pin (a rate window, a statement
 * timeout, a large fixture, a migration replay, an inner vitest run), not because the suite was busy.
 *
 * To take a test off the list, make it fast and delete its entry. To add one, measure it in a full run first: a test
 * that is slow only under load belongs to the load, not on this list.
 */
export const SLOW_TESTS: Readonly<Record<string, readonly string[]>> = {
  "src/composition/api/graphql/schema/resolvers.refEcho5168.test.ts": [
    // 120.1 s / 61.7 s
    "#5168: a malformed ref is refused without quoting it, on every door with a top-level ref no door echoes the value, and every door keeps the code it answered before",
  ],
  "src/modules/auth/lib/rateLimit/rateLimit1793.test.ts": [
    // 58.3 s / 59.3 s
    "#3480 forced phase: the boundary-forcing sleep fits the site budget the config-fence site passes with under 5 s left in the window",
    // 46.0 s / 58.9 s
    "#1793 subject lock wait crossing UTC window charges the post-wait window",
  ],
  "src/modules/auth/lib/rateLimit/rateWindow3074.test.ts": [
    // 98.8 s / 76.8 s
    "#3074 withinOneRateWindow a sequence forced across the boundary escapes the limit; the helper keeps it in one window",
  ],
  "src/modules/platform/api/graphql/schema/resolvers.secretAutoDelete4001.test.ts": [
    // 10.5 s / 10.4 s
    "unsigned pending and unmarked expired grants never delete",
    // 10.3 s / 10.3 s
    "#5335: protected auto-delete at window-end is refused without deleteAfterUse; armed, it is signed, audited and clears staged requests",
    // 10.2 s / 10.2 s
    "signed live client deletes at expiry once, across two sweep instances",
    // 10.2 s / 10.2 s
    "signed revoked client deletes at expiry once, across two sweep instances",
    // 10.2 s / 10.2 s
    "signed protected client deletes at expiry once, across two sweep instances",
    // 10.2 s / 10.2 s
    "signed departed client deletes at expiry once, across two sweep instances",
    // 9.4 s / 9.3 s
    "#4635 a read racing the sweep a last read and the sweep at the same moment: one deletion, and the read either got the value and spent or was refused and did not",
  ],
  "src/modules/proj/api/graphql/schema/resolvers.teamReadStatementTimeout4476.test.ts": [
    // 12.2 s / 12.2 s
    "#4476 unit — the 57014 classifier (binding condition 1: structured codes, not prose; other codes stay untyped) BLIND P2 A (narrowed), real engine: through the WRAPPER with Prisma's real 5 s timer, a fast statement then a blocked TYPED one still refuses typed TEAM_READ_BUSY (the 5 s/6 s ordering never escapes untyped)",
    // 9.3 s / 9.4 s
    "#4476 unit — the 57014 classifier (binding condition 1: structured codes, not prose; other codes stay untyped) BLIND P2 A (narrowed), real engine: a TYPED statement blocked past the backstop is FATAL-killed and the classifier converts the real model-arm shape (live-captured rendering; P2028 must not be the pass)",
    // 9.2 s / 9.2 s
    "#4476 red — the budget bites on the statement, per statement kind (binding condition 1) Prisma findMany kind: a statement blocked on another session's table lock is cancelled AT the budget, same typed refusal",
    // 9.2 s / 9.2 s
    "#4476 unit — the 57014 classifier (binding condition 1: structured codes, not prose; other codes stay untyped) P2-2, real engine: a live-cancelled findMany (statement_timeout under a longer tx budget) is classified by the real error object",
    // 7.7 s / 7.8 s
    "#4476 unit — the 57014 classifier (binding condition 1: structured codes, not prose; other codes stay untyped) BLIND P2 A boundary, real engine: the backstop firing while NO statement is in flight renders \"Server has closed the connection.\" with no structured code — and stays untyped ON PURPOSE",
    // 6.3 s / 5.2 s
    "#4476 red — the budget bites on the statement, per statement kind (binding condition 1) raw statement kind: a long pg_sleep inside the read is cancelled AT the budget, typed TEAM_READ_BUSY/TRANSACTION_BUDGET",
    // 6.2 s / 6.2 s
    "#4476 unit — the 57014 classifier (binding condition 1: structured codes, not prose; other codes stay untyped) BLIND P2 A, real engine: the backstop firing mid-statement raises the REAL P2010/25P04 shape and the classifier converts it (PG17-only; P2028 must not be the pass)",
    // 6.2 s / 6.2 s
    "#4476 red — the budget bites on the statement, per statement kind (binding condition 1) BLIND P2-1: a FAST statement near the expiry followed by a blocked one still refuses within the whole-read bound (transaction_timeout closes the 2x window; PG17-only — skips on engines without the GUC)",
  ],
  "src/modules/core/api/graphql/schema/resolvers.moveTimeout5230.test.ts": [
    // 36.5 s / 25.9 s
    "the edge-slot lookup at any size moves a subtree with more rebased bases than the lookup could bind, and rebases them as before",
    // 19.3 s / 15.9 s
    "the content-link target lookup at any size plans and performs a cross-memory move of content with more link targets than the bind cap",
    // 6.4 s / 5.3 s
    "the edge-slot lookup at any size takes more bases than half the bind cap",
  ],
  "src/modules/core/api/graphql/schema/resolvers.promotion1346.test.ts": [
    // 37.0 s / 32.9 s
    "#1346 anonymous encrypted promotion promotes 3000 live nodes without the default five-second transaction ceiling",
    // 20.3 s / 13.8 s
    "#1346 anonymous encrypted promotion promotes 1500 live nodes without the default five-second transaction ceiling",
  ],
  "src/modules/platform/api/graphql/schema/resolvers.secretDeleteAfterUse5335.test.ts": [
    // 10.3 s / 10.3 s
    "#5392 item 6 (Bindi LOCAL P3-1): the option cleared between the sweep's candidate statement and its after-lock recheck a protected, armed secret whose option clears mid-flight is kept by the recheck alone (no deletion, no event)",
    // 10.3 s / 10.4 s
    "#5335 Proposed: clearing the option disarms at deletion time (pinned on its own, so an overruling is a one-line change) armed, marked, then the option cleared through the ceremony: nothing deletes at window-end",
    // 10.3 s / 10.2 s
    "#5335 Ask 2: the option arms the existing deletion moments protected + deleteAfterUse: a marked client deletes at window-end, signed, audited, staged requests cleared",
    // 10.2 s / 10.3 s
    "#5335 blind at c2e758a2 (Brooks): re-arm, completion membership, and the previous image P2-1, by design (cor:sec:060:03 edge: a protected secret with a signed mark is armed by setting the option): a mark that fell due while unarmed deletes at the first sweep after SET_DELETE_AFTER_USE, not before",
    // 10.2 s / 10.2 s
    "#5335 Ask 4: a legacy mark on a protected secret without the option deletes nothing legacy marked client, then protected without the option: nothing deletes at window-end",
  ],
  "src/modules/core/api/graphql/schema/resolvers.revisionFanout2715.test.ts": [
    // 27.5 s / 21.7 s
    "#2715 the Node.revision fan-out is bounded per request a burst of 20 batches of 200 at the production-equivalent pool P=5 returns every node and revision, with no P2028",
    // 6.7 s / 5.3 s
    "#2715 CONTROLS: what the bound must not change an unchanged batch makes no reconcile writes",
  ],
  "src/modules/platform/api/graphql/schema/resolvers.workerCensusBound4809.test.ts": [
    // 17.4 s / 19.5 s
    "#4809 bounded worker census deleteWorkerPreview on a large App answers like the delete",
    // 15.8 s / 13.6 s
    "#4809 bounded worker census deleteWorker on a large App completes (main: P2028 at the 5s default transaction timeout)",
  ],
  "src/modules/proj/api/graphql/schema/resolvers.runRosterReadBudget5387.test.ts": [
    // 10.2 s / 9.1 s
    "#5387 red: a run principal's roster-family read is cancelled at the roster budget teamUtilization (another withRosterAppRead caller) is bounded the same way",
    // 9.5 s / 9.4 s
    "#5387 red: a run principal's roster-family read is cancelled at the roster budget teamRoster: a roster statement blocked behind another session is cancelled at the budget, typed TEAM_READ_BUSY",
    // 9.2 s / 9.1 s
    "#5387 red: a run principal's roster-family read is cancelled at the roster budget the connection goes back to the pool without the setting",
  ],
  "src/modules/proj/api/graphql/schema/resolvers.alarmInEffect3934.test.ts": [
    // 28.6 s / 12.0 s
    "#3934 — escalationEndedAt and alarmsInEffect on a task alarm an alarm whose episode still runs is in effect: no end, and the filter lists it",
  ],
  "src/modules/proj/api/graphql/schema/resolvers.runTeamSnapshotTimeout5351.test.ts": [
    // 9.3 s / 9.3 s
    "#5351 red: the run team-snapshot read is cancelled at the roster budget a roster statement blocked behind another session is cancelled at the budget, typed TEAM_SNAPSHOT_SOURCE_FAILED",
    // 9.2 s / 9.1 s
    "#5351 red: the run team-snapshot read is cancelled at the roster budget the connection goes back to the pool without the setting",
    // 9.2 s / 9.1 s
    "#5351 red: the run team-snapshot read is cancelled at the roster budget a task statement in the same transaction is bounded too",
  ],
  "scripts/ci/privateTestTimeouts5591.test.mjs": [
    // 21.7 s / 21.1 s
    "3. vitest applies the private arguments to the test and hook defaults (with the default as control)",
  ],
  "src/modules/proj/lib/agentTasks/stallPassCost4273.test.ts": [
    // 10.8 s / 10.9 s
    "#4273 — acceptance 4(c) on the WHOLE tick: session rows read do not follow ended-session history #4285: a reader still connected when the window opens makes the measurement refuse, never count its rows silently",
    // 10.3 s / 14.1 s
    "#4273 — acceptance 4(c): the rows a settled pass reads do not follow lifetime history a settled pass reads the same rows with 50 finished tasks of history as with 1,500 (bounded by the open work, not the history)",
  ],
  "src/modules/core/test/migrations/restoreDropIndexes4714.test.ts": [
    // 20.7 s / 23.5 s
    "#4714 N5 the restore script drops the two partial indexes only on their own tables CONTROL: drops each index on its own table",
  ],
  "src/tools/gh/integrations/github/execGit.restoreDeadline2569.test.ts": [
    // 10.0 s / 10.0 s
    "#2569 bounded child completion under the checkout lock kills and reaps before the next lock holder, preserving primary failure=false",
    // 10.0 s / 10.0 s
    "#2569 bounded child completion under the checkout lock kills and reaps before the next lock holder, preserving primary failure=true",
  ],
  "src/composition/test/migrations/uniqueConstraints4333.test.ts": [
    // 18.6 s / 5.7 s
    "#4333 prisma/unique-constraint-invariants.sql from the push-only state promotes each index in place, and a re-run with a dependent foreign key changes nothing (#4638 BLIND F1, F2)",
  ],
  "src/modules/platform/jobs/sweepSecretChanges5348.test.ts": [
    // 10.4 s / 10.9 s
    "#5348 the expiry drain makes progress when a batch is slower than the 5 s default R3: a batch that overruns its bound is retried smaller in the same run, and the run clears everything",
    // 7.8 s / 8.4 s
    "#5348 the expiry drain makes progress when a batch is slower than the 5 s default R2: a 500-row batch slower than 5 s completes with the real client and production bounds",
  ],
  "src/modules/core/api/graphql/schema/resolvers.findNodesVectorNoCap2772.test.ts": [
    // 5.4 s / 8.6 s
    "#2772 deep filtered page is the true page vector, role filter, offset 0 and a page that ends exactly at the set's end",
    // 5.4 s / 8.2 s
    "#2772 deep filtered page is the true page hybrid with no keyword match: the filtered vector leg gives the true page",
    // 5.1 s / 7.6 s
    "#2772 deep filtered page is the true page chunk granularity with a role filter returns the true passages",
  ],
  "src/modules/auth/mcp/server.rateLimit1793.test.ts": [
    // 14.8 s / 46.4 s
    "#3480 forced phase: the boundary-forcing sleep fits the MCP site budget the empty-scope site passes with under 5 s left in the window",
  ],
  "src/modules/analytics/api/graphql/schema/resolvers.accountUsageAccountsKeyTx3884.test.ts": [
    // 13.5 s / 13.7 s
    "the App-key arm of accountUsageAccounts survives a slow read (#3884) answers the key exactly as it answers a participant when the validation reads outlast the default 5 s transaction cap",
  ],
  "src/modules/analytics/api/graphql/schema/resolvers.accountUsageProjectionKeyTx3907.test.ts": [
    // 12.3 s / 12.4 s
    "the App-key arm of accountUsageProjection survives a slow read (#3907) answers the key like a participant when a two-selector move outlasts the default 5 s transaction cap",
  ],
  "src/modules/core/services/embedding/vectorProbeBudget4938.test.ts": [
    // 6.1 s / 6.0 s
    "#4938 N2 — the version probe waits under the request deadline, not pool_timeout a COLD probe on a saturated pool: the search stops early inside the deadline (red: ~pool_timeout late)",
    // 6.1 s / 6.0 s
    "#4938 N2 — the version probe waits under the request deadline, not pool_timeout a request whose deadline already passed never takes a connection to probe",
  ],
  "src/modules/billing/lib/metering/periodGrantBoot5022.test.ts": [
    // 9.8 s / 5.7 s
    "#5022 boot a non-zero organization amount refuses boot without echoing it (cor:dmo:170:12)",
  ],
  "src/modules/team/api/graphql/schema/resolvers.hostSweepRuns4233.test.ts": [
    // 7.3 s / 5.8 s
    "one summary post per run, only when something changed (cor:agt:020:14 cap) 520 unpostable Apps sharing the cap do not starve one deliverable run across ticks (#4255 Clark F4, multi-App)",
  ],
  "src/modules/core/test/migrations/embeddingWorkTokenInternal4.test.ts": [
    // 7.1 s / 7.1 s
    "internal#4 deploy, post-push and replay preserve legacy state and durable UUIDs",
  ],
  "src/modules/core/api/graphql/schema/resolvers.nodeBatchMemory2758.test.ts": [
    // 7.0 s / 10.2 s
    "bounds total edge rows before concurrent sibling fields and aliases materialize them",
  ],
  "src/modules/core/api/graphql/schema/resolvers.ownerWriters1333.test.ts": [
    // 6.4 s / 6.4 s
    "the App, its AppAgent link and its Agent are held while the write decides (blind review F5, section-10 delta) the race helper surfaces a fast failure of the competing change as itself, and rejects a change that never waited",
  ],
  "src/modules/core/lib/edgeLocLock4718.test.ts": [
    // 6.2 s / 19.7 s
    "KNOWN, ACCEPTED: a writer key-sharing two edges against a mover re-keying both (#4718) one side aborts 40P01, the other commits, and a retry of the victim completes with both edges carried, with unrelated lock waiters present (#4940)",
  ],
  "src/modules/platform/api/graphql/schema/resolvers.restoreUnretire3587.test.ts": [
    // 6.0 s / 6.2 s
    "#3587 concurrency (two real connections) P4b (D6): a save waiting longer than Prisma's 5 s default behind a holder of the revisions key still succeeds with a distinct slot (35 s bound)",
  ],
  "src/modules/core/api/graphql/schema/resolvers.findNodesVectorBounds2772.test.ts": [
    // 6.0 s / 6.1 s
    "#2772 request-level bounds (BLIND P1) a statement slower than a budget ABOVE the 5000 ms Prisma default is the early stop, never an internal error",
  ],
  "src/modules/platform/api/graphql/schema/resolvers.workersPromptMemo2971.test.ts": [
    // 5.4 s / 5.6 s
    "#2971 the memo is one page long and holds only what the workers of a page share the shared reads do not grow per worker: a 50-worker page reads the Agent, the install level and the served revision once",
  ],
  "src/modules/platform/api/graphql/schema/resolvers.removeImportDeadlock4318.test.ts": [
    // 5.4 s / 5.5 s
    "#4318 crossed removeAgentImport fences a cross-install blocked by a held App lock fails within its bound, naming the install (#4354 BLIND delta F1)",
  ],
  "src/modules/core/api/graphql/schema/resolvers.rootSeq443.test.ts": [
    // 5.3 s / 5.5 s
    "worker_reference_fences counterparty schedule #443 a K-holder waiting on a held fence tuple and a K-waiter behind it both complete, distinct seqs, no deadlock",
  ],
  "src/modules/proj/api/graphql/schema/resolvers.teamReadBudget4455.test.ts": [
    // 5.3 s / 5.3 s
    "#4455: the bounded team-read budget a projection that overruns the budget surfaces a typed retryable refusal, not a raw P2028 (pin)",
  ],
  "src/modules/platform/lib/grants/retiredGrantRemoval5446.test.ts": [
    // 5.0 s / 5.2 s
    "#5446 4. the migration: bounded lock wait, HDPRF on a held lock, then applies a held lock is refused with HDPRF within the timeout and drops nothing; free, it drops all four and their functions",
  ],
};
