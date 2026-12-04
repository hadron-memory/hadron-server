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
  let prMergeCommit = head;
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
      if (a[0] === 'merge-base') return a[2] === head && a[3] === base ? { code: 1, stdout: '', stderr: '' } : ok();
      if (a[0] === 'push') { main = head; return ok(); }
    }
    if (cmd === 'gh') {
      if (args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ url: 'https://github.com/hadron-memory/hadron-server/issues/7' }], pageInfo: { hasNextPage: false } } } } } }));
      if (args[1]?.includes('/pulls/')) return ok(JSON.stringify({ number: 42, merged, head: { sha: prHead }, merge_commit_sha: prMergeCommit, merged_at: '2026-12-03T08:28:00Z' }));
      if (args[1]?.includes('/issues/')) return ok(JSON.stringify({ state: closed ? 'closed' : 'open' }));
    }
    throw new Error(`unexpected command ${cmd} ${args.join(' ')}`);
  });
  const row: any = { number: 42, status: 'ELIGIBLE', head: prHead, migration: false, receipt: null, reasons: [] };
  const checkReady = vi.fn((_run: unknown, _repo: string, _number: number) => row);
  const options = { worktree: dir, operator: 'Operator', run, checkReady, now: () => new Date('2026-12-03T08:28:00Z'), wait: vi.fn(async (_ms: number) => {}) };
  return { dir, state, result, row, options, run, save, setMain: (s: string) => { main = s; }, setClean: (v: boolean) => { clean = v; }, setMergeCommit: (v: string) => { prMergeCommit = v; }, setMerged: (v: boolean) => { merged = v; }, setClosed: (v: boolean) => { closed = v; }, fetched: () => fetched };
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
  it('requires an operator and refuses force options or positive refspecs', async () => {
    const f = fixture(); await expect(pushTrain({ ...f.options, operator: null, push: true })).rejects.toThrow(/operator/i);
    expect(guardedPushArgs(head)).toEqual(['push', 'origin', `${head}:refs/heads/main`]);
    for (const badHead of ['+HEAD:main', '--force', 'HEAD', '']) expect(() => guardedPushArgs(badHead)).toThrow();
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
  const f = fixture(); let late = false; let refsRead = false;
  const old = f.run.getMockImplementation()!;
  f.run.mockImplementation((cmd, args) => {
    if (cmd === 'gh' && args[1] === 'graphql') refsRead = true;
    if (cmd === 'git' && args[2] === 'status' && refsRead) late = true;
    return old(cmd, args);
  });
  await expect(pushTrain({ ...f.options, push: true, now: () => new Date(`2026-12-03T08:${late ? '15' : '14'}:00Z`) })).rejects.toThrow(/window/i);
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

it('invalidates an older receipt immediately before an actual failed push', async () => {
  const f = fixture(); writeFileSync(join(f.dir, PUSH_STATE_FILE), JSON.stringify({ verified: true, batchHead: 'f'.repeat(40) }));
  const old = f.run.getMockImplementation()!;
  f.run.mockImplementation((cmd, args) => cmd === 'git' && args[2] === 'push' ? { code: 1, stdout: '', stderr: 'non-fast-forward' } : old(cmd, args));
  await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/PUSH OUTCOME UNCONFIRMED/);
  expect(existsSync(join(f.dir, PUSH_STATE_FILE))).toBe(false); expect(pushes(f)).toHaveLength(1);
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


describe('#5906 review regression pins', () => {
  it('rejects HELD at the same head even without a migration', async () => {
    const f = fixture(); f.row.status = 'HELD';
    await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/ready|HELD/i);
    expect(pushes(f)).toHaveLength(0);
  });
  it.each(['fetch', 'remote ancestry', 'PR head', 'merge ancestry', 'merge SHA'])('refuses post-push %s failure with an explicit published warning', async guard => {
    const f = fixture(); f.setMergeCommit('e'.repeat(40)); const old = f.run.getMockImplementation()!;
    f.run.mockImplementation((cmd, args) => {
      const afterPush = pushes(f).length > 0;
      if (afterPush && cmd === 'git' && ((guard === 'fetch' && args[2] === 'fetch') ||
          (guard === 'remote ancestry' && args[2] === 'merge-base' && args[4] === head) ||
          (guard === 'merge ancestry' && args[2] === 'merge-base' && args[4] === 'e'.repeat(40)))) return { code: 1, stdout: '', stderr: 'verification refused' };
      const r = old(cmd, args);
      if (cmd === 'gh' && args[1]?.includes('/pulls/')) {
        const pr = JSON.parse(r.stdout);
        if (guard === 'PR head') pr.head.sha = 'f'.repeat(40);
        if (guard === 'merge SHA') pr.merge_commit_sha = 'invalid';
        return { ...r, stdout: JSON.stringify(pr) };
      }
      return r;
    });
    await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/PUSH SUCCEEDED/);
    expect(pushes(f)).toHaveLength(1); expect(existsSync(join(f.dir, PUSH_STATE_FILE))).toBe(false);
    expect(existsSync(join(f.dir, 'merge-train-test.lock'))).toBe(false);
  });
  it('preserves a success receipt on a subsequent dry-run or failed pre-push guard', async () => {
    const f = fixture(); await pushTrain({ ...f.options, push: true });
    const before = readFileSync(join(f.dir, PUSH_STATE_FILE), 'utf8');
    await expect(pushTrain(f.options)).rejects.toThrow(/main.*moved|already|verify/i);
    expect(readFileSync(join(f.dir, PUSH_STATE_FILE), 'utf8')).toBe(before);
    expect(existsSync(join(f.dir, 'merge-train-test.lock'))).toBe(false);
  });
  it('polls pending PR and issue state without repeating the push', async () => {
    const f = fixture(); const old = f.run.getMockImplementation()!; let prs = 0, issues = 0;
    f.run.mockImplementation((cmd, args) => {
      const r = old(cmd, args);
      if (cmd === 'gh' && args[1]?.includes('/pulls/') && ++prs === 1) return { ...r, stdout: JSON.stringify({ ...JSON.parse(r.stdout), merged: false, merge_commit_sha: null }) };
      if (cmd === 'gh' && args[1]?.includes('/issues/') && ++issues === 1) return { ...r, stdout: JSON.stringify({ state: 'open' }) };
      return r;
    });
    await expect(pushTrain({ ...f.options, push: true })).resolves.toMatchObject({ verified: true });
    expect(pushes(f)).toHaveLength(1); expect(f.options.wait).toHaveBeenCalled();
  });
  it('reports an exhausted pending verification separately and bounds the retries', async () => {
    const f = fixture(); f.setMerged(false);
    await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/PUSH SUCCEEDED.*pending/i);
    expect(pushes(f)).toHaveLength(1); expect(f.options.wait.mock.calls.length).toBeGreaterThan(0);
    expect(f.options.wait.mock.calls.length).toBeLessThanOrEqual(4);
  });
  it('recovers a receipt with --verify-only without pushing or requiring pre-push readiness/window', async () => {
    const f = fixture(); f.setMain(head); f.row.status = 'HELD';
    const r = await pushTrain({ ...f.options, verifyOnly: true, now: () => new Date('2026-12-03T08:20:00Z') });
    expect(r).toMatchObject({ verified: true, recovered: true, pushedAt: '2026-12-03T08:28:00.000Z' });
    expect(pushes(f)).toHaveLength(0); expect(f.options.checkReady).not.toHaveBeenCalled();
    expect(existsSync(join(f.dir, PUSH_STATE_FILE))).toBe(true);
  });
  it('recognizes a nonzero push that actually landed, verifies it, and records the anomalous exit', async () => {
    const f = fixture(); const old = f.run.getMockImplementation()!;
    f.run.mockImplementation((cmd, args) => {
      const r = old(cmd, args);
      return cmd === 'git' && args[2] === 'push' ? { ...r, code: 1, stderr: 'connection dropped after update' } : r;
    });
    const r = await pushTrain({ ...f.options, push: true });
    expect(r).toMatchObject({ verified: true, pushExitCode: 1 }); expect(pushes(f)).toHaveLength(1);
  });
  it('reports an unconfirmed push outcome with scrubbed useful diagnostics', async () => {
    const f = fixture(); const old = f.run.getMockImplementation()!;
    f.run.mockImplementation((cmd, args) => cmd === 'git' && args[2] === 'push' ? { code: 1, stdout: '', stderr: 'ruleset rejected https://user:pass@github.com/org/repo?token=secret ghp_123456 Authorization: Bearer abcdef' } : old(cmd, args));
    let message = ''; try { await pushTrain({ ...f.options, push: true }); } catch (e) { message = String(e); }
    expect(message).toMatch(/PUSH.*UNCONFIRMED|PUSH.*UNKNOWN/); expect(message).toContain('ruleset rejected');
    for (const secret of ['user:pass', 'token=secret', 'ghp_123456', 'Bearer abcdef']) expect(message).not.toContain(secret);
    expect(existsSync(join(f.dir, PUSH_STATE_FILE))).toBe(false);
    expect(existsSync(join(f.dir, 'merge-train-test.lock'))).toBe(false);
  });
  it('releases its lock on success and a guard failure, and tolerates a stale foreign staging directory', async () => {
    const f = fixture(); const { mkdirSync } = await import('node:fs');
    mkdirSync(join(f.dir, 'merge-train-push-receipt'));
    await pushTrain({ ...f.options, push: true });
    expect(existsSync(join(f.dir, 'merge-train-test.lock'))).toBe(false);
    expect(existsSync(join(f.dir, 'merge-train-push-receipt'))).toBe(true);
    const g = fixture(); g.row.status = 'HELD';
    await expect(pushTrain({ ...g.options, push: true })).rejects.toThrow();
    expect(existsSync(join(g.dir, 'merge-train-test.lock'))).toBe(false);
  });
  it('verifies every PR and closing issue in a multi-PR batch with distinct merge commits', async () => {
    const f = fixture(); const second = { number: 43, head: 'd'.repeat(40), ref: 'worker/second', commit: head };
    f.state.merged[0].commit = 'e'.repeat(40); f.state.merged.push(second);
    f.result.prs.push({ number: 43, head: second.head }); f.save();
    const old = f.run.getMockImplementation()!;
    f.options.checkReady.mockImplementation((_r, _repo, n) => n === 42 ? f.row : { ...f.row, number: 43, head: second.head });
    f.run.mockImplementation((cmd, args) => {
      const r = old(cmd, args);
      if (cmd === 'gh' && args[1] === 'graphql' && args.includes('number=43')) return { ...r, stdout: JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ url: 'https://github.com/hadron-memory/hadron-server/issues/8' }], pageInfo: { hasNextPage: false } } } } } }) };
      if (cmd === 'gh' && args[1]?.includes('/pulls/')) return { ...r, stdout: JSON.stringify({ merged: true, head: { sha: args[1].endsWith('/43') ? second.head : prHead }, merge_commit_sha: args[1].endsWith('/43') ? head : 'e'.repeat(40), merged_at: '2026-12-03T08:28:00Z' }) };
      return r;
    });
    const r = await pushTrain({ ...f.options, push: true });
    expect(r.prs).toEqual([{ number: 42, head: prHead, mergeCommit: 'e'.repeat(40), closedIssues: ['https://github.com/hadron-memory/hadron-server/issues/7'] }, { number: 43, head: second.head, mergeCommit: head, closedIssues: ['https://github.com/hadron-memory/hadron-server/issues/8'] }]);
    expect(pushes(f)).toHaveLength(1);
  });
});

it('pins the module CLI default, explicit push, verify-only, conflicts, absolute paths and unknown args', async () => {
  // @ts-expect-error plain .mjs module
  const { cli } = await import('./merge-train-push.mjs');
  const execute = vi.fn(async (_opts: unknown) => ({ verified: false })); const out = vi.fn(), err = vi.fn();
  const prefix = ['--worktree', '/disk/train', '--operator', 'Op'];
  for (const [mode, expected] of [[[], { push: false, verifyOnly: false }], [['--push'], { push: true, verifyOnly: false }], [['--verify-only'], { push: false, verifyOnly: true }]] as const) {
    expect(await cli([...prefix, ...mode], { execute, out, err })).toBe(0); expect(execute.mock.calls.at(-1)?.[0]).toMatchObject(expected);
  }
  for (const flags of [['--force'], ['+HEAD:main'], ['--push', '--no-push'], ['--push', '--verify-only'], ['--no-push', '--verify-only'], ['--unknown']]) {
    execute.mockClear(); expect(await cli([...prefix, ...flags], { execute, out, err })).toBe(2); expect(execute).not.toHaveBeenCalled();
  }
  expect(await cli(['--worktree', 'relative', '--operator', 'Op'], { execute, out, err })).toBe(2);
});
it('pins main push and verify-only passthrough and flag conflict refusal', async () => {
  // @ts-expect-error plain .mjs module
  const { main } = await import('./merge-train.mjs');
  const run = vi.fn((_command: string, _args: string[]) => ({ code: 0, stdout: '{}', stderr: '' })); const err = vi.fn();
  for (const mode of ['--push', '--verify-only']) {
    expect(main(['push', '--worktree', '/disk/train', '--operator', 'Op', mode], { run, out: vi.fn(), err })).toBe(0);
    expect(run.mock.calls.at(-1)?.[1]).toContain(mode);
  }
  run.mockClear(); expect(main(['push', '--worktree', '/disk/train', '--push', '--no-push'], { run, out: vi.fn(), err })).toBe(2); expect(run).not.toHaveBeenCalled();
});
it('reports an unreadable post-push clock with recovery guidance and no receipt', async () => {
  const f = fixture();
  await expect(pushTrain({ ...f.options, push: true, now: () => pushes(f).length ? new Date('bad') : new Date('2026-12-03T08:28:00Z') })).rejects.toThrow(/PUSH SUCCEEDED.*verify-only.*clock/i);
  expect(pushes(f)).toHaveLength(1); expect(existsSync(join(f.dir, PUSH_STATE_FILE))).toBe(false);
});
it.each(['../..', './repo', 'owner/..'])('rejects path components in the repository: %s', async repo => {
  const f = fixture(); f.state.repo = repo; f.result.repo = repo; f.save();
  await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/repository/i); expect(pushes(f)).toHaveLength(0);
});

describe('#5906 composed with #5914 receipt/Main-SHA collector', () => {
  // Use the production default list->collect->classify->judgePreflight chain, not an injected ELIGIBLE row.
  function migrationWorld(kind = 'valid') {
    const f = fixture(); const old = f.run.getMockImplementation()!;
    const repo = f.state.repo, url = `https://github.com/${repo}/pull/42`;
    const dir = '20261201000000_composition', sql = 'SELECT 1;\n';
    const build = { id: 'build', handle: 'AT1', parentTaskId: 'root', status: 'STARTED', properties: {} };
    const completion = { id: 'completion', handle: 'AT1.1', parentTaskId: build.id, status: 'STARTED', assignee: { id: 'cm', name: 'Manager' }, properties: {} };
    const merge = { id: 'merge', handle: 'AT1.1.1', parentTaskId: completion.id, status: 'PENDING', createdBy: completion.assignee, assignee: { name: 'Operator' }, properties: {} };
    const ok = (x: unknown) => ({ code: 0, stdout: JSON.stringify(x), stderr: '' });
    f.run.mockImplementation((cmd, args) => {
      if (cmd === 'gh') {
        const path = args[1];
        if (path === `repos/${repo}/pulls/42` && args.includes('--jq')) return ok({ draft: false, head: prHead, ref: 'worker/feature', state: 'clean', prState: 'open' });
        if (path === `repos/${repo}/pulls/42/files?per_page=100`) return ok({ f: `prisma/migrations/${dir}/migration.sql` });
        if (path === `repos/${repo}/issues/42/comments?per_page=100`) return ok({ id: 1, assoc: 'MEMBER', url: `${url}#issuecomment-1`, createdAt: kind === 'stale' ? '2026-11-29T08:00:00Z' : '2026-12-03T08:00:00Z', body: `PROD PREFLIGHT RECEIPT — PASS\nPR: hadron-server#42 at ${prHead}\n${kind === 'missing Main' ? '' : `Main: ${kind === 'invalid Main' ? 'abcd' : base}\n`}Migrations: ${dir} sha256 ${kind === 'changed hash' ? 'f'.repeat(64) : 'b4e0497804e46e0a0b0b8c31975b062152d551bac49c3c2e80932567b4085dcd'}` });
        if (path?.startsWith(`repos/${repo}/contents/`)) return kind === 'unreadable hash' ? { code: 1, stdout: '', stderr: 'unreadable' } : ok({ encoding: 'base64', content: Buffer.from(sql).toString('base64') });
        if (path === `repos/${repo}/compare/main...${base}`) return ok({ status: kind === 'off main' ? 'ahead' : 'behind', base, date: kind === 'postdated Main' ? '2026-12-03T08:10:00Z' : '2026-11-28T07:00:00Z' });
        if (path === `repos/${repo}/git/trees/main:prisma/migrations`) return ok({ truncated: false, dirs: kind === 'new migration' ? ['old', 'new'] : ['old'] });
        if (path === `repos/${repo}/git/trees/${base}:prisma/migrations`) return ok({ truncated: false, dirs: ['old'] });
      }
      if (cmd === 'hadron') {
        if (args[1] === 'task' && args[2] === 'list') return ok({ tasks: args.includes('--parent') ? [completion] : args.includes('--source') ? [] : [build, completion, merge], hasMore: false });
        if (args[1] === 'events') {
          const type = args[args.indexOf('--type') + 1];
          return ok({ events: [{ type, payload: { head: prHead, pullRequest: url } }], hasMore: false });
        }
        if (args[1] === 'pr') return ok({ ready: kind !== 'not ready', head: prHead, slots: [] });
      }
      return old(cmd, args);
    });
    return f;
  }
  it('accepts a migration through the real collector with a valid Main receipt and no manualCheck field', async () => {
    const f = migrationWorld();
    const r = await pushTrain({ ...f.options, checkReady: undefined, push: true });
    expect(r.verified).toBe(true); expect(pushes(f)).toHaveLength(1);
    expect(f.run.mock.calls.some(([cmd, args]) => cmd === 'gh' && args[1].includes('/compare/main...'))).toBe(true);
  });
  it.each([
    ['missing Main', 'PREFLIGHT_MAIN_SHA_INVALID'], ['invalid Main', 'PREFLIGHT_MAIN_SHA_INVALID'],
    ['off main', 'PREFLIGHT_MAIN_SHA_INVALID'], ['postdated Main', 'PREFLIGHT_MAIN_SHA_INVALID'],
    ['new migration', 'PREFLIGHT_MAIN_MIGRATION'], ['changed hash', 'PREFLIGHT_HASH_CHANGED'],
    ['stale', 'PREFLIGHT_RECEIPT_STALE'], ['unreadable hash', 'DATA_UNAVAILABLE'], ['not ready', 'NOT_READY'],
  ])('refuses %s through real list/collector before push', async (kind, reason) => {
    const f = migrationWorld(kind);
    await expect(pushTrain({ ...f.options, checkReady: undefined, push: true })).rejects.toThrow(reason);
    expect(pushes(f)).toHaveLength(0);
  });
});
