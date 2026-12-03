/** #5906: guarded main pushes; all commands are fake and no remote is contacted. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { pushTrain, guardedPushArgs, PUSH_STATE_FILE } from './merge-train-push.mjs';

const roots: string[] = [];
afterEach(() => { for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true }); });
const base = 'a'.repeat(40), head = 'b'.repeat(40), prHead = 'c'.repeat(40);
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'push5906-')); roots.push(dir);
  const state = { repo: 'hadron-memory/hadron-server', base, head, worktree: dir, historical: false, diagnostic: false, merged: [{ number: 42, head: prHead, ref: 'worker/feature', commit: head }], dropped: [] };
  const result = { version: 1, repo: state.repo, baseMain: base, batchHead: head, historical: false, diagnostic: false, suite: 'PASS', wallSeconds: 10, failures: [], flaky: [], reason: null, maxWorkers: 12, testSlot: false, prs: [{ number: 42, head: prHead }], dropped: [] };
  const save = () => { writeFileSync(join(dir, 'merge-train-build.json'), JSON.stringify(state)); writeFileSync(join(dir, 'merge-train-test.json'), JSON.stringify(result)); };
  save();
  let main = base;
  let clean = true;
  let merged = true;
  let closed = true;
  let fetched = false;
  const run = vi.fn((cmd: string, args: string[]) => {
    const ok = (s = '') => ({ code: 0, stdout: s, stderr: '' });
    if (cmd === 'git') {
      const a = args.slice(2);
      if (a[0] === 'rev-parse' && a[1] === '--absolute-git-dir') return ok(dir);
      if (a[0] === 'rev-parse' && a[1] === 'HEAD') return ok(head);
      if (a[0] === 'rev-parse') return ok(main);
      if (a[0] === 'status') return ok(clean ? '' : ' M source.ts');
      if (a[0] === 'fetch') { fetched = true; return ok(); }
      if (a[0] === 'merge-base') return ok();
      if (a[0] === 'push') { main = head; return ok(); }
    }
    if (cmd === 'gh') {
      if (args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ url: 'https://github.com/hadron-memory/hadron-server/issues/7' }], pageInfo: { hasNextPage: false } } } } } }));
      if (args[1]?.includes('/pulls/')) return ok(JSON.stringify({ number: 42, merged, head: { sha: prHead }, merge_commit_sha: head }));
      if (args[1]?.includes('/issues/')) return ok(JSON.stringify({ state: closed ? 'closed' : 'open' }));
    }
    throw new Error(`unexpected command ${cmd} ${args.join(' ')}`);
  });
  const row: any = { number: 42, status: 'ELIGIBLE', head: prHead, migration: false, receipt: null, reasons: [] };
  const checkReady = vi.fn(() => row);
  const options = { worktree: dir, operator: 'Operator', run, checkReady, now: () => new Date('2026-12-03T08:28:00Z') };
  return { dir, state, result, row, options, run, save, setMain: (s: string) => { main = s; }, setClean: (v: boolean) => { clean = v; }, setMerged: (v: boolean) => { merged = v; }, setClosed: (v: boolean) => { closed = v; }, fetched: () => fetched };
}
const pushes = (f: ReturnType<typeof fixture>) => f.run.mock.calls.filter(([cmd, args]) => cmd === 'git' && args[2] === 'push');

describe('#5906 guarded push', () => {
  it('defaults to no-push after checking guards and never writes a verified receipt', async () => {
    const f = fixture(); const r = await pushTrain(f.options);
    expect(r.status).toBe('DRY_RUN'); expect(pushes(f)).toHaveLength(0);
    expect(existsSync(join(f.dir, PUSH_STATE_FILE))).toBe(false); expect(f.fetched()).toBe(true);
  });
  it.each(['08:15:00', '08:27:59'])('refuses the blocked UTC window at %s even with --push', async clock => {
    const f = fixture(); await expect(pushTrain({ ...f.options, push: true, now: () => new Date(`2026-12-03T${clock}Z`) })).rejects.toThrow(/window/i); expect(pushes(f)).toHaveLength(0);
  });
  it('refuses moved main even when it remains an ancestor of the batch', async () => {
    const f = fixture(); f.setMain('d'.repeat(40)); await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/main.*moved|rebuild/i); expect(pushes(f)).toHaveLength(0);
  });
  it('refuses a failed ancestry read', async () => {
    const f = fixture(); const old = f.run.getMockImplementation()!;
    f.run.mockImplementation((cmd, args) => cmd === 'git' && args[2] === 'merge-base' ? { code: 1, stdout: '', stderr: '' } : old(cmd, args));
    await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/descend|ancestor/i); expect(pushes(f)).toHaveLength(0);
  });
  it.each(['batchHead', 'baseMain', 'repo', 'suite', 'historical', 'diagnostic', 'prs', 'failures', 'reason', 'maxWorkers', 'testSlot'])('refuses a stale or unusable result: %s', async field => {
    const f = fixture(); const values: Record<string, unknown> = { batchHead: 'd'.repeat(40), baseMain: 'd'.repeat(40), repo: 'other/repo', suite: 'FAIL', historical: true, diagnostic: true, prs: [], failures: [{}], reason: 'setup failed', maxWorkers: 4, testSlot: true };
    (f.result as any)[field] = values[field]; f.save();
    await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/result|test|suite/i); expect(pushes(f)).toHaveLength(0);
  });
  it('refuses a dirty checkout or a historical build', async () => {
    const f = fixture(); f.setClean(false); await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/worktree|checkout|clean/i);
    f.setClean(true); f.state.historical = true; f.save(); await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/historical/i); expect(pushes(f)).toHaveLength(0);
  });
  it('refuses a changed or unready PR and a migration missing its valid receipt', async () => {
    const f = fixture(); f.row.head = 'd'.repeat(40); await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/head|ready/i);
    f.row.head = prHead; f.row.status = 'HELD'; f.row.reasons = [{ code: 'PREFLIGHT_NO_RECEIPT' }]; f.row.migration = true;
    await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/receipt|HELD|ready/i); expect(pushes(f)).toHaveLength(0);
  });
  it('fails closed on the unresolved manual main-migration baseline', async () => {
    const f = fixture(); f.row.migration = true; f.row.receipt = 'https://github.com/example/receipt'; f.row.manualCheck = 'main-migration check: by hand until #5914';
    await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/migration|5914|manual/i); expect(pushes(f)).toHaveLength(0);
  });
  it('requires an operator and refuses force options or positive refspecs', async () => {
    const f = fixture(); await expect(pushTrain({ ...f.options, operator: null, push: true })).rejects.toThrow(/operator/i);
    for (const argv of [['--force'], ['--force-with-lease'], ['--force=true'], ['+HEAD:main'], ['--mirror'], ['--delete']]) expect(() => guardedPushArgs(f.dir, head, argv)).toThrow();
  });
  it('pushes the tested immutable SHA without force, verifies PR and closing issue, then saves a receipt', async () => {
    const f = fixture(); const r = await pushTrain({ ...f.options, push: true });
    expect(r).toMatchObject({ status: 'PUSHED', verified: true, batchHead: head });
    expect(pushes(f)[0][1]).toEqual(['-C', f.dir, 'push', 'origin', `${head}:refs/heads/main`]);
    const receipt = JSON.parse(readFileSync(join(f.dir, PUSH_STATE_FILE), 'utf8'));
    expect(receipt).toMatchObject({ version: 1, repo: f.state.repo, batchHead: head, baseMain: base, verified: true, prs: [{ number: 42, head: prHead, mergeCommit: head, closedIssues: ['https://github.com/hadron-memory/hadron-server/issues/7'] }] });
  });
  it.each(['PR', 'issue'])('does not save a successful receipt when post-push %s verification fails', async which => {
    const f = fixture(); if (which === 'PR') f.setMerged(false); else f.setClosed(false);
    await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/verif|merged|closed/i);
    expect(pushes(f)).toHaveLength(1); expect(existsSync(join(f.dir, PUSH_STATE_FILE))).toBe(false);
  });
});

// The expensive eligibility reads must not turn the initial time/main sample into permission to push later.
it('rechecks the clock after all remote/readiness reads', async () => {
  const f = fixture(); let calls = 0;
  await expect(pushTrain({ ...f.options, push: true, now: () => new Date(`2026-12-03T08:${++calls <= 2 ? '14' : '15'}:00Z`) })).rejects.toThrow(/window/i);
  expect(pushes(f)).toHaveLength(0);
});
it('rechecks main after the last readiness read', async () => {
  const f = fixture(); let calls = 0;
  f.options.checkReady.mockImplementation(() => { if (++calls === 2) f.setMain('d'.repeat(40)); return f.row; });
  await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/main.*moved|rebuild/i); expect(pushes(f)).toHaveLength(0);
});
it('dispatches the push CLI with explicit no-push default and rejects a force flag', async () => {
  // @ts-expect-error plain .mjs module
  const { main } = await import('./merge-train.mjs');
  const run = vi.fn(() => ({ code: 0, stdout: '{}', stderr: '' }));
  expect(main(['push', '--worktree', '/disk/train', '--operator', 'Op'], { run, out: vi.fn(), err: vi.fn() })).toBe(0);
  expect(run.mock.calls[0][1]).toEqual(expect.arrayContaining(['--worktree', '/disk/train', '--no-push']));
  run.mockClear();
  expect(main(['push', '--worktree', '/disk/train', '--operator', 'Op', '--force'], { run, out: vi.fn(), err: vi.fn() })).toBe(2); expect(run).not.toHaveBeenCalled();
});

it('invalidates an older success before a refused attempt', async () => {
  const f = fixture(); writeFileSync(join(f.dir, PUSH_STATE_FILE), JSON.stringify({ verified: true, batchHead: head }));
  f.result.suite = 'FAIL'; f.save();
  await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/result|suite/i);
  expect(existsSync(join(f.dir, PUSH_STATE_FILE))).toBe(false); expect(pushes(f)).toHaveLength(0);
});
it('refuses while the shared test/push lock is held', async () => {
  const f = fixture();
  const { mkdirSync } = await import('node:fs'); mkdirSync(join(f.dir, 'merge-train-test.lock'));
  await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/lock|running/i);
  expect(existsSync(join(f.dir, 'merge-train-test.lock'))).toBe(true); expect(pushes(f)).toHaveLength(0);
});
it('refuses a missing test result and a failed git push without a verified receipt', async () => {
  const f = fixture(); rmSync(join(f.dir, 'merge-train-test.json'));
  await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/test result/i);
  f.save(); const old = f.run.getMockImplementation()!;
  f.run.mockImplementation((cmd, args) => cmd === 'git' && args[2] === 'push' ? { code: 1, stdout: '', stderr: 'non-fast-forward' } : old(cmd, args));
  await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/push/i);
  expect(existsSync(join(f.dir, PUSH_STATE_FILE))).toBe(false);
});
it('independently rejects an ELIGIBLE migration row without a receipt', async () => {
  const f = fixture(); f.row.migration = true; f.row.receipt = null;
  await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/receipt/i); expect(pushes(f)).toHaveLength(0);
});
it('rejects unreadable/truncated closing references before any push', async () => {
  const f = fixture(); const old = f.run.getMockImplementation()!;
  f.run.mockImplementation((cmd, args) => cmd === 'gh' && args[1] === 'graphql' ? { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: true } } } } } }), stderr: '' } : old(cmd, args));
  await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/truncated/i); expect(pushes(f)).toHaveLength(0);
});
