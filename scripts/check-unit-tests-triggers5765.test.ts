/**
 * #5765 (Holger, 2026-12-01): the Unit Tests suite is skipped on DRAFT pull requests, starts when a draft is marked
 * ready, and no longer runs on a push to `main` (the merge queue already runs it on the same commit). Reads the real
 * `.github/workflows/test.yml`; no Actions run and no database.
 *
 * The jobs' `if:` expressions are EVALUATED against the three event shapes rather than only compared as text, so a
 * guard that also skipped a queue entry (`merge_group` has no `github.event.pull_request`) fails here.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

type Job = { if?: unknown };
type Workflow = { on: Record<string, { types?: string[] } | null>; jobs: Record<string, Job> };
const wf = parse(readFileSync(join(process.cwd(), '.github', 'workflows', 'test.yml'), 'utf8')) as Workflow;

type Event = { name: 'pull_request' | 'merge_group'; draft?: boolean };
/**
 * Whether GitHub would run a job with this `if:`. Understands only the terms these guards use and throws on any other,
 * so a new term cannot be silently mis-evaluated. A missing `if:` runs. `merge_group` carries no pull_request, so
 * `draft` is null there, and GitHub's `null != true` is true (as it is in JavaScript).
 */
const runs = (condition: unknown, event: Event): boolean => {
  if (condition === undefined) return true;
  const js = String(condition)
    .replaceAll('always()', 'true')
    .replaceAll('github.event_name', JSON.stringify(event.name))
    .replaceAll('github.event.pull_request.draft', JSON.stringify(event.draft ?? null));
  const rest = js.replace(/'[a-z_]+'|"[a-z_]+"|\b(true|false|null)\b|==|!=|&&|\|\||[()\s]/g, '');
  if (rest !== '') throw new Error(`unknown term in a job if: ${String(condition)}`);
  return Boolean(new Function(`return (${js});`)());
};

const JOBS = ['node-regressions', 'test-shard', 'test'];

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
    expect(Object.keys(wf.jobs).sort()).toEqual([...JOBS].sort());
  });

  it.each(JOBS)('%s is skipped on a draft pull request', (job) => {
    expect(runs(wf.jobs[job].if, { name: 'pull_request', draft: true })).toBe(false);
  });

  it.each(JOBS)('%s runs on a ready pull request', (job) => {
    expect(runs(wf.jobs[job].if, { name: 'pull_request', draft: false })).toBe(true);
  });

  it.each(JOBS)('%s runs on every merge queue entry', (job) => {
    expect(runs(wf.jobs[job].if, { name: 'merge_group' })).toBe(true);
  });
});
