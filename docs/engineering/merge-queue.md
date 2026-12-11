# Merge queue (hadron-server, #4819)

Moved out of `AGENTS.md`; the short form stays there.

`main` merges through a GitHub **merge queue**, set by the `main` ruleset (id 25457960; the settings as first applied are
in #4819's PR body). The queue builds `main` plus the entry, and plus the entries ahead of it,
and runs the required checks on that merged tree through the `merge_group` event, so two PRs that are green alone and
break together fail in the queue and not on `main`.

- **Required checks:** `test` (Unit Tests), `tsc`, `no-agent-specific-code`, `no-station-refs` and `urn-rename-aliased`
  (read the live ruleset for the current list). Only these gate a queue
  entry. The other workflows that list `merge_group` report a result on the merged tree but do **not** block the merge, so a red
  one is a finding to act on, not a stop. `tsc` has no `paths:` filter on any trigger on purpose: a required check that a path
  filter keeps from running never reports, so it would block every PR (and every queue entry) that touches no `.ts` file.
- **A new workflow needs a decision.** `scripts/check-merge-queue-workflows.test.ts` has one entry per workflow file (in the queue
  or not, and why) and fails on a workflow that has none. It also fails if a required job is skipped, matrixed or renamed on a
  `merge_group` event (a skipped job reports as passing, a matrix renames the check), or if a required workflow could cancel a
  queue entry. It admits one job-level `if:` that reads the event: the exact draft guard on `test.yml`'s `test` job (#5765),
  which is true on every `merge_group` event. A workflow whose base logic reads `github.base_ref`, the PR's labels or `github.event.before` must get its own
  `merge_group` branch first (a queue entry has none of them); `migration-replay.yml` and `graphql-sdl-parse.yml` are left out for
  that reason today. A queued workflow also may not mention `secrets` or declare a write permission (pinned), because a queue run
  executes the merged tree in the base repository's context. A workflow with no `permissions:` block gets the repository default
  token permission, which no test can read: confirm `default_workflow_permissions` is `read` before applying the ruleset. `restore-private-cluster.yml` is off the queue too: it is advisory
  and a queue run adds nothing a PR-head run does not show.
- **`concurrency`:** a `merge_group` run has no `pull_request.number`, so its group is its own `run_id` and it is never cancelled by
  another run. Intended, and pinned by the test above.
- **When a queue entry fails,** the queue removes it and the entries behind it rebuild without it. Read the failing check and fix
  it on the PR branch. A new push means the reviewers who approved the old head must read the new one (or confirm that their
  approval still holds when only comments or tests changed), and then you enqueue the PR again. Do not re-run a red required
  check hoping it turns green: a shard that fails for a reason unrelated to your change is a known-flaky finding to record on
  its issue, and one re-run of just that shard, with the evidence posted, is the most you do.
- **Unit Tests runs (#5765):** on a pull request that is ready for review (related tests, or the full suite for harness changes) and the full suite on every queue entry. A draft pull request
  skips them (a skipped `test` is not a pass: nothing ran), and marking it ready starts a run. A push to `main` starts
  none. After a merge through the queue, the queue entry's run is on the same commit, so look for `main`'s result under
  the `merge_group` event. A **direct push** to `main` (by a ruleset bypass actor, as in a local merge train) has no queue
  entry, so it gets **no Unit Tests run at all**: the only suite evidence for it is what the pusher ran.
