/**
 * #5765 (Holger, 2026-12-01): the Unit Tests suite is skipped on DRAFT pull requests, starts when a draft is marked
 * ready, and no longer runs on a push to `main` (the merge queue already runs it on the same commit). Reads the real
 * `.github/workflows/test.yml`; no Actions run and no database.
 *
 * The jobs' `if:` expressions are pinned as EXACT STRINGS, not evaluated: GitHub's `==` and `!=` convert `null` and
 * booleans to numbers (`null == false` is true there and false in JavaScript), so a JavaScript evaluator can pass a guard
 * that skips a queue entry. Why these two strings hold: on `merge_group` the first term, `github.event_name !=
 * 'pull_request'`, is already true; on a `pull_request` the job runs unless `draft` is true. A change to a guard has to
 * change this file, and with it that argument.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

type Job = { if?: unknown };
type Workflow = { on: Record<string, { types?: string[] } | null>; jobs: Record<string, Job> };
const wf = parse(readFileSync(join(process.cwd(), '.github', 'workflows', 'test.yml'), 'utf8')) as Workflow;

const NOT_A_DRAFT_PR = "github.event_name != 'pull_request' || github.event.pull_request.draft != true";
/** The aggregator keeps `always()`, so a failed or cancelled shard makes it report red instead of being skipped. */
const GUARDS: Record<string, string> = {
  'node-regressions': NOT_A_DRAFT_PR,
  scope: NOT_A_DRAFT_PR,
  'test-shard': "github.event_name != 'pull_request' || (github.event.pull_request.draft != true && needs.scope.outputs.mode == 'full')",
  'test-related': "github.event_name == 'pull_request' && github.event.pull_request.draft != true && needs.scope.outputs.mode == 'related'",
  test: `always() && (${NOT_A_DRAFT_PR})`,
};

describe('Unit Tests triggers (#5765)', () => {
  it('runs on pull_request and merge_group only: no run on a push to main', () => {
    expect(Object.keys(wf.on).sort()).toEqual(['merge_group', 'pull_request']);
  });

  it('listens to ready_for_review, so marking a draft ready starts a run, and keeps the three default types', () => {
    expect([...(wf.on.pull_request?.types ?? [])].sort()).toEqual(['opened', 'ready_for_review', 'reopened', 'synchronize']);
  });

  it('leaves merge_group unfiltered', () => {
    expect(wf.on.merge_group).toBeNull();
  });

  it('has exactly the three jobs these pins cover', () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(Object.keys(GUARDS).sort());
  });

  it.each(Object.entries(GUARDS))('%s carries exactly its draft guard', (job, guard) => {
    expect(wf.jobs[job].if).toBe(guard);
  });
});
