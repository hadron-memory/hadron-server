/**
 * hadron-server#5904 (slice 2 of #5901): `merge-train build`.
 *
 * `build <n>...` makes a throwaway worktree from fresh `origin/main` under a short on-disk TMPDIR, then `git merge --no-ff`
 * of each PR head fetched from `pull/<n>/head`, with the message `Merge pull request #<n> from <owner>/<head ref>`. A PR
 * that conflicts is dropped and named; the rest continue. It prints the batch head and the dropped list, never touches a
 * worktree it did not create, and refuses a TMPDIR that would push the test suite's Postgres socket path past its limit.
 *
 * These tests run real `git` against throwaway repositories: a bare "origin" whose `refs/pull/<n>/head` refs stand in
 * for GitHub's, and a clone the operator runs from. Only `gh` (the head label for the merge message) is faked.
 *
 * The dry-run anchor (#5901 gate delta 4: train 3 batch 6, `341d38318`, #5812 #5832 #5879) needs the real repository and
 * the network, so it runs only with MERGE_TRAIN_ANCHOR=1 from a hadron-server checkout; the PR gives the command.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as train from './merge-train.mjs';

const REPO = 'hadron-memory/hadron-server';

const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Merge Train Test', GIT_AUTHOR_EMAIL: 'train@example.invalid',
  GIT_COMMITTER_NAME: 'Merge Train Test', GIT_COMMITTER_EMAIL: 'train@example.invalid',
  // The operator's own git config (signing, hooks) must not reach the fixture repos.
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
const saved: Record<string, string | undefined> = {};
beforeAll(() => { for (const [k, v] of Object.entries(GIT_ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterAll(() => { for (const k of Object.keys(GIT_ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A short, on-disk scratch root for this file (the build's TMPDIR must stay short). */
let root: string;
beforeEach(() => {
  // Orca's /tmp is tmpfs; choose disk-backed scratch without requiring the whole suite to set TMPDIR.
  for (const dir of [tmpdir(), homedir()]) {
    try {
      train.checkTmpdir(dir);
      if (Buffer.byteLength(dir) + 18 > train.TMPDIR_MAX_BYTES) continue;
      root = mkdtempSync(join(dir, 'mt5904-'));
      return;
    } catch { /* try the next scratch root */ }
  }
  throw new Error('test needs a short disk-backed temporary or home directory');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

interface Fixture { origin: string; clone: string; tmp: string; heads: Record<number, string>; base: string }

/**
 * origin/main has a.txt; PR 1 adds b.txt, PR 2 adds c.txt, PR 3 rewrites a.txt's line (conflicts with PR 4, which
 * rewrites the same line differently), PR 5 adds d.txt. Each PR head is published as refs/pull/<n>/head on origin.
 */
function fixture(): Fixture {
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const clone = join(root, 'clone');
  const tmp = join(root, 't');
  mkdirSync(tmp);
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  spawnSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'base');
  const base = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main');
  const heads: Record<number, string> = {};
  const pr = (n: number, file: string, text: string) => {
    git(seed, 'switch', '-q', '-c', `pr${n}`, base);
    writeFileSync(join(seed, file), text);
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', `pr ${n}`);
    heads[n] = git(seed, 'rev-parse', 'HEAD');
    git(seed, 'push', '-q', 'origin', `HEAD:refs/pull/${n}/head`);
  };
  pr(1, 'b.txt', 'bee\n');
  pr(2, 'c.txt', 'sea\n');
  pr(3, 'a.txt', 'three\n');
  pr(4, 'a.txt', 'four\n');
  pr(5, 'd.txt', 'dee\n');
  spawnSync('git', ['clone', '-q', origin, clone]);
  return { origin, clone, tmp, heads, base };
}

/** Real git; `gh` answers each PR's head label (GitHub's `owner:ref`) and head SHA from the fixture. */
function runner(fx: Fixture, opts: { ghFails?: number[]; ghHead?: Record<number, string> } = {}) {
  const calls: { cmd: string; args: string[] }[] = [];
  const run = (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    if (cmd === 'gh') {
      const n = Number(/pulls\/(\d+)$/.exec(args[1] ?? '')?.[1]);
      if (opts.ghFails?.includes(n)) return { code: 1, stdout: '', stderr: 'HTTP 404' };
      return { code: 0, stdout: JSON.stringify({ label: `hadron-memory:topic/pr-${n}`, head: opts.ghHead?.[n] ?? fx.heads[n] ?? null }), stderr: '' };
    }
    return train.spawnRunner(cmd, args);
  };
  return { run, calls };
}

const build = (fx: Fixture, prs: (number | string)[], extra: Record<string, unknown> = {}, r = runner(fx)) =>
  train.build(r.run, { repo: REPO, repoDir: fx.clone, tmpdir: fx.tmp, prs: prs.map((p) => train.parsePrSpec(String(p))), operator: 'test', checkReady: (_r: unknown, _repo: string, n: number) => ({ status: 'ELIGIBLE', head: fx.heads[n] }), ...extra });

const files = (dir: string, ref: string) => git(dir, 'ls-tree', '--name-only', ref).split('\n').sort();

describe('#5904 build: a clean batch', () => {
  it('merges each PR head --no-ff onto fresh origin/main, in the order given, with GitHub\'s merge message', () => {
    const fx = fixture();
    // origin/main moves after the operator's clone: the build must start from the FRESH main, not the stale ref.
    const seed = join(root, 'seed');
    git(seed, 'switch', '-q', 'main');
    writeFileSync(join(seed, 'z.txt'), 'zed\n');
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'main moved');
    git(seed, 'push', '-q', 'origin', 'main');
    const fresh = git(seed, 'rev-parse', 'HEAD');

    const out = build(fx, [1, 2, 5]);
    expect(out.base).toBe(fresh);
    expect(out.merged.map((m: { number: number }) => m.number)).toEqual([1, 2, 5]);
    expect(out.dropped).toEqual([]);
    const wt = out.worktree;
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(out.head);
    expect(files(wt, 'HEAD')).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt', 'z.txt']);
    // First-parent chain: three --no-ff merges on top of the fresh base, second parents are the PR heads.
    const chain = git(wt, 'log', '--first-parent', '--format=%P|%s', `${fresh}..HEAD`).split('\n').reverse();
    expect(chain.map((l) => l.split('|')[1])).toEqual([
      'Merge pull request #1 from hadron-memory/topic/pr-1',
      'Merge pull request #2 from hadron-memory/topic/pr-2',
      'Merge pull request #5 from hadron-memory/topic/pr-5',
    ]);
    expect(chain.map((l) => l.split('|')[0].split(' ')[1])).toEqual([fx.heads[1], fx.heads[2], fx.heads[5]]);
    expect(git(wt, 'status', '--porcelain')).toBe('');
  });

  it('prints the worktree, the base, the batch head and the dropped list (text and JSON)', () => {
    const fx = fixture();
    const lines: string[] = [];
    const r = runner(fx);
    const code = train.main(['build', '3', '4', '1', '--repo', REPO, '--operator', 'test', '--no-push'], { run: r.run, out: (s: string) => lines.push(s), err: (s: string) => lines.push(s), cwd: fx.clone, env: { TMPDIR: fx.tmp }, checkReady: (_r: unknown, _repo: string, n: number) => ({ status: 'ELIGIBLE', head: fx.heads[n] }) });
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toMatch(/^worktree /m);
    expect(text).toMatch(/^batch head [0-9a-f]{40}$/m);
    expect(text).toMatch(/^merged: #3 #1$/m);
    expect(text).toMatch(/^dropped: #4 CONFLICT/m);

    const json: string[] = [];
    expect(train.main(['build', '1', '--operator', 'test', '--json'], { run: r.run, out: (s: string) => json.push(s), err: (s: string) => json.push(s), cwd: fx.clone, env: { TMPDIR: fx.tmp }, checkReady: (_r: unknown, _repo: string, n: number) => ({ status: 'ELIGIBLE', head: fx.heads[n] }) })).toBe(0);
    const parsed = JSON.parse(json.join('\n'));
    expect(parsed).toMatchObject({ base: fx.base, merged: [{ number: 1, head: fx.heads[1] }], dropped: [] });
    expect(parsed.head).toMatch(/^[0-9a-f]{40}$/);
  });

  it('--no-ff: a PR whose head descends from the base still gets a merge commit, never a fast-forward', () => {
    const fx = fixture();
    const out = build(fx, [1]);
    expect(out.base).toBe(fx.base);
    expect(out.head).not.toBe(fx.heads[1]);
    expect(git(out.worktree, 'log', '-1', '--format=%P')).toBe(`${fx.base} ${fx.heads[1]}`);
  });

  it('records what it built in the worktree\'s own git dir, outside the merged tree', () => {
    const fx = fixture();
    const out = build(fx, [1, 2]);
    const state = JSON.parse(readFileSync(join(git(out.worktree, 'rev-parse', '--absolute-git-dir'), train.BUILD_STATE_FILE), 'utf8'));
    expect(state).toMatchObject({ repo: REPO, base: out.base, head: out.head, worktree: out.worktree });
    expect(state.merged.map((m: { number: number }) => m.number)).toEqual([1, 2]);
    expect(git(out.worktree, 'status', '--porcelain')).toBe('');
  });
});

describe('#5904 build: a conflicting PR is dropped and named, the rest continue', () => {
  it('CONFLICT: PR 4 conflicts with PR 3 and is dropped; 1 and 5 still merge after it; the worktree is left clean', () => {
    const fx = fixture();
    const out = build(fx, [3, 4, 1, 5]);
    expect(out.merged.map((m: { number: number }) => m.number)).toEqual([3, 1, 5]);
    expect(out.dropped).toEqual([expect.objectContaining({ number: 4, reason: 'CONFLICT' })]);
    expect(out.dropped[0].detail).toMatch(/a\.txt/);
    expect(readFileSync(join(out.worktree, 'a.txt'), 'utf8')).toBe('three\n');
    expect(files(out.worktree, 'HEAD')).toEqual(['a.txt', 'b.txt', 'd.txt']);
    expect(git(out.worktree, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(git(out.worktree, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'))).toBe(false);
    // No commit of PR 4 is in the batch.
    expect(spawnSync('git', ['-C', out.worktree, 'merge-base', '--is-ancestor', fx.heads[4], 'HEAD']).status).toBe(1);
  });

  it('every PR conflicting leaves the batch head at the base', () => {
    const fx = fixture();
    const first = build(fx, [3]);
    // A second build from a base that already has PR 3's line: PR 4 conflicts and nothing merges.
    const out = build(fx, [4], { base: first.head, historical: true });
    expect(out.merged).toEqual([]);
    expect(out.dropped.map((d: { reason: string }) => d.reason)).toEqual(['CONFLICT']);
    expect(out.head).toBe(first.head);
  });

  it('FETCH_FAILED and PR_UNREADABLE: a PR whose head cannot be fetched or read is dropped, the rest continue', () => {
    const fx = fixture();
    const out = build(fx, [1, 77, 2, 5], {}, runner(fx, { ghFails: [5] }));
    expect(out.merged.map((m: { number: number }) => m.number)).toEqual([1, 2]);
    expect(out.dropped.map((d: { number: number; reason: string }) => [d.number, d.reason])).toEqual([[77, 'FETCH_FAILED'], [5, 'PR_UNREADABLE']]);
  });

  it('HEAD_MOVED: <n>@<sha> pins the head the operator verified; a PR whose pull head is now another commit is dropped', () => {
    const fx = fixture();
    const out = build(fx, [`1@${fx.heads[1]}`, `2@${fx.heads[5]}`]);
    expect(out.merged.map((m: { number: number }) => m.number)).toEqual([1]);
    expect(out.dropped).toEqual([expect.objectContaining({ number: 2, reason: 'HEAD_MOVED' })]);
  });

  it('HEAD_MOVED: GitHub\'s head for the PR must be the commit fetched from pull/<n>/head', () => {
    const fx = fixture();
    const out = build(fx, [1, 2], {}, runner(fx, { ghHead: { 2: fx.heads[5] } }));
    expect(out.merged.map((m: { number: number }) => m.number)).toEqual([1]);
    expect(out.dropped).toEqual([expect.objectContaining({ number: 2, reason: 'HEAD_MOVED' })]);
  });
});

describe('#5904 merge outcomes', () => {
  it('does not claim the same PR twice or an ancestor already in the base as a new merge', () => {
    const fx = fixture();
    const repeated = build(fx, [1, 1, 2]);
    expect(repeated.merged.map((m: {number: number}) => m.number)).toEqual([1, 2]);
    expect(repeated.dropped).toContainEqual(expect.objectContaining({ number: 1, reason: 'ALREADY_INCLUDED' }));
    const inBase = build(fx, [1], { base: fx.heads[1], historical: true });
    expect(inBase.merged).toEqual([]);
    expect(inBase.dropped).toContainEqual(expect.objectContaining({ number: 1, reason: 'ALREADY_INCLUDED' }));
    // A distinct earlier PR can contain this PR's head without having the same PR number.
    const seed = join(root, 'seed');
    git(seed, 'switch', '-q', '-c', 'contains-pr1', fx.heads[1]);
    writeFileSync(join(seed, 'extra.txt'), 'extra\n');
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'contains PR 1');
    fx.heads[7] = git(seed, 'rev-parse', 'HEAD');
    git(seed, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
    const included = build(fx, [7, 1]);
    expect(included.merged.map((m: {number: number}) => m.number)).toEqual([7]);
    expect(included.dropped).toContainEqual(expect.objectContaining({ number: 1, reason: 'ALREADY_INCLUDED' }));
  });
  it('stops loudly when a clean merge fails its commit hook, rather than reporting a conflict', () => {
    const fx = fixture();
    const hooks = join(root, 'hooks');
    mkdirSync(hooks);
    const hook = join(hooks, 'commit-msg');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    git(fx.clone, 'config', 'core.hooksPath', hooks);
    expect(() => build(fx, [1])).toThrow(/failed without a conflict/);
  });
});

describe('#5904 build: the TMPDIR and the worktree', () => {
  it('refuses a TMPDIR whose path would push the Postgres socket past its limit, before creating anything', () => {
    const fx = fixture();
    const long = join(fx.tmp, 'x'.repeat(train.TMPDIR_MAX_BYTES));
    mkdirSync(long, { recursive: true });
    expect(() => build(fx, [1], { tmpdir: long })).toThrow(/TMPDIR .*socket/);
    expect(readdirSync(long)).toEqual([]);
    expect(git(fx.clone, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  });

  it('accepts a TMPDIR exactly at the limit, and counts bytes, not characters', () => {
    const fx = fixture();
    const room = train.TMPDIR_MAX_BYTES - fx.tmp.length - 1;
    if (room < 2) return; // the scratch root itself is too long to probe the boundary here
    const exact = join(fx.tmp, 'y'.repeat(room));
    mkdirSync(exact);
    expect(Buffer.byteLength(exact)).toBe(train.TMPDIR_MAX_BYTES);
    expect(build(fx, [1], { tmpdir: exact }).merged).toHaveLength(1);
    const multi = join(fx.tmp, 'é'.repeat(Math.ceil(room / 2)) + 'é');
    mkdirSync(multi);
    expect(Buffer.byteLength(multi)).toBeGreaterThan(train.TMPDIR_MAX_BYTES);
    expect(() => build(fx, [1], { tmpdir: multi })).toThrow(/TMPDIR/);
  });

  it('refuses an unset, relative or missing TMPDIR rather than falling back to /tmp', () => {
    const fx = fixture();
    expect(() => build(fx, [1], { tmpdir: undefined })).toThrow(/TMPDIR/);
    expect(() => build(fx, [1], { tmpdir: '' })).toThrow(/TMPDIR/);
    expect(() => build(fx, [1], { tmpdir: 'relative/dir' })).toThrow(/TMPDIR/);
    expect(() => build(fx, [1], { tmpdir: join(fx.tmp, 'missing') })).toThrow(/TMPDIR/);
  });

  it('never touches a worktree it did not create: each build makes a new one, and an existing one is left as it was', () => {
    const fx = fixture();
    const a = build(fx, [1]);
    writeFileSync(join(a.worktree, 'operator-note.txt'), 'mine\n');
    const b = build(fx, [2]);
    expect(b.worktree).not.toBe(a.worktree);
    expect(b.worktree.startsWith(fx.tmp)).toBe(true);
    expect(git(a.worktree, 'rev-parse', 'HEAD')).toBe(a.head);
    expect(readFileSync(join(a.worktree, 'operator-note.txt'), 'utf8')).toBe('mine\n');
  });

  it('a git failure that is not a conflict stops the build loudly; nothing is reported as merged', () => {
    const fx = fixture();
    expect(() => build(fx, [1], { base: 'f'.repeat(40), historical: true })).toThrow(/base/);
  });

  it('a merge that fails WITHOUT a conflict (no MERGE_HEAD) is not dropped as one: the build stops and says so', () => {
    const fx = fixture();
    const r = runner(fx);
    const failing = (cmd: string, args: string[]) =>
      cmd === 'git' && args.includes('merge') && args.includes(fx.heads[2])
        ? { code: 128, stdout: '', stderr: 'fatal: refusing to merge for a reason that is not a conflict' }
        : r.run(cmd, args);
    expect(() => build(fx, [1, 2, 5], {}, { run: failing, calls: r.calls })).toThrow(/#2 failed without a conflict/);
  });
});

describe('#5904 scratch path safety', () => {
  it('refuses a short symlink whose resolved path exceeds the socket budget', () => {
    const parent = mkdtempSync(join(root, 'long-'));
    const longDir = join(parent, 'x'.repeat(70));
    mkdirSync(longDir);
    const alias = join(root, 'alias');
    symlinkSync(longDir, alias);
    expect(() => train.checkTmpdir(alias)).toThrow(/bytes/);
  });
  it.skipIf(!existsSync('/dev/shm'))('refuses a tmpfs scratch root', () => {
    expect(() => train.checkTmpdir('/dev/shm')).toThrow(/disk/);
  });
});

describe('#5904 current-head readiness', () => {
  it('drops held, unavailable and changed-head PRs and continues only eligible ones', () => {
    const fx = fixture();
    const checkReady = (_r: unknown, _repo: string, n: number) => {
      if (n === 1) return { status: 'HELD', head: fx.heads[n] };
      if (n === 2) throw new Error('unavailable');
      if (n === 3) return { status: 'ELIGIBLE', head: 'f'.repeat(40) };
      return { status: 'ELIGIBLE', head: fx.heads[n] };
    };
    const out = build(fx, [1, 2, 3, 5], { checkReady });
    expect(out.merged.map((m: {number: number}) => m.number)).toEqual([5]);
    expect(out.dropped.map((d: {reason: string}) => d.reason)).toEqual(['NOT_READY', 'NOT_READY', 'HEAD_MOVED']);
    expect(out.historical).toBe(false);
  });
  it('refuses live builds without an operator and historical builds without an explicit base', () => {
    const fx = fixture();
    expect(() => build(fx, [1], { operator: null })).toThrow(/operator/);
    expect(() => build(fx, [1], { historical: true })).toThrow(/base/);
    expect(() => build(fx, [1], { base: fx.base })).toThrow(/historical/);
  });
});

describe('#5904 default readiness path', () => {
  it('uses list facts to merge an eligible live PR and drops it when readiness is revoked', () => {
    const fx = fixture();
    const gitRunner = runner(fx);
    let allowed = true;
    const run = (cmd: string, args: string[]) => {
      const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
      const url = `https://github.com/${REPO}/pull/1`;
      if (cmd === 'git') return gitRunner.run(cmd, args);
      if (cmd === 'gh') {
        if (args[1]?.includes('/files?') || args[1]?.includes('/comments?')) return { code: 0, stdout: '', stderr: '' };
        if (args[1]?.endsWith('/pulls/1')) {
          return args.includes('{label: .head.label, head: .head.sha}')
            ? ok({ label: 'example:pr-1', head: fx.heads[1] })
            : ok({ draft: false, head: fx.heads[1], ref: 'pr-1', state: 'clean', prState: 'open' });
        }
      }
      if (cmd === 'hadron' && args[1] === 'task' && args[2] === 'list') {
        const tasks = args.includes('--parent')
          ? [{ id: 'c', handle: 'C', parentTaskId: 'b', status: 'STARTED', assignee: {id:'owner'}, properties:{} }]
          : [{ id:'b', handle:'B', parentTaskId:'root', properties:{} }, { id:'m', handle:'M', parentTaskId:'c', status:'PENDING', createdBy:{id:'owner'}, assignee:{name:'test'}, properties:{} }];
        return ok({ tasks, hasMore:false });
      }
      if (cmd === 'hadron' && args[1] === 'events') {
        const type = args[args.indexOf('--type') + 1];
        return ok({events: type === 'pr.frozen' ? (args[args.indexOf('--task') + 1] === 'b' ? [{payload:{head:fx.heads[1], pullRequest:url}}] : []) : [{type:'pr.ready',payload:{head:fx.heads[1]}}], hasMore:false});
      }
      if (cmd === 'hadron' && args[1] === 'pr') return ok({ready:allowed, slots:[]});
      throw new Error(`unexpected command ${cmd} ${args.join(' ')}`);
    };
    const options = {repo:REPO, repoDir:fx.clone, tmpdir:fx.tmp, prs:[train.parsePrSpec('1')], operator:'test'};
    expect(train.list(run, {repo:REPO, prs:[1], operator:'test'})[0].reasons).toEqual([]);
    const initial = train.build(run, options);
    expect(initial.dropped).toEqual([]);
    expect(initial.merged).toHaveLength(1);
    allowed = false;
    const refused = train.build(run, options);
    expect(refused.merged).toHaveLength(0);
    expect(refused.dropped).toContainEqual(expect.objectContaining({reason:'NOT_READY'}));
  });
});

describe('#5904 build: the command line', () => {
  it('needs at least one PR, takes <n> or <n>@<40-hex sha>, accepts --no-push and refuses --push (build never pushes)', () => {
    const err: string[] = [];
    const io = { run: () => ({ code: 0, stdout: '', stderr: '' }), out: () => {}, err: (s: string) => err.push(s), cwd: root, env: { TMPDIR: root } };
    expect(train.main(['build'], io)).toBe(2);
    expect(train.main(['build', '12x'], io)).toBe(2);
    expect(train.main(['build', '12@abc'], io)).toBe(2);
    expect(train.main(['build', '12', '--push'], io)).toBe(2);
    expect(train.main(['build', '12', '--operator', 'test', '--pr', '5'], io)).toBe(2);
    expect(train.main(['build', '12'], io)).toBe(2);
    expect(train.main(['build', '12', '--historical', '--base', 'abc'], io)).toBe(2);
    expect(train.main(['build', '12', '--historical', '--no-push'], io)).toBe(2);
    expect(train.parsePrSpec('12')).toEqual({ number: 12, head: null });
    expect(train.parsePrSpec(`12@${'a'.repeat(40)}`)).toEqual({ number: 12, head: 'a'.repeat(40) });
  });

  it('never runs git push', () => {
    const fx = fixture();
    const r = runner(fx);
    build(fx, [3, 4, 1], {}, r);
    expect(r.calls.filter((c) => c.cmd === 'git' && c.args.includes('push'))).toEqual([]);
  });
});

/**
 * #5954 × #5904: the exit-7 retry is for reads only. `build`'s git commands are writes (worktree, merge, abort), so a
 * git command that exits 7 is tried once and never repeated; only the readiness check inside `build` (which goes
 * through `list`) retries.
 */
describe("#5954 build: a git write that exits 7 is not retried; the gh head read retries like list's reads", () => {
  it('a merge --no-ff that exits 7 runs once and stops loudly', () => {
    const fx = fixture();
    const inner = runner(fx);
    const merges: string[][] = [];
    const run = (cmd: string, args: string[]) => {
      if (cmd === 'git' && args.includes('merge') && args.includes('--no-ff')) {
        merges.push(args);
        return { code: 7, stdout: '', stderr: 'fatal: transient' };
      }
      return inner.run(cmd, args);
    };
    expect(() => build(fx, [1], {}, { run, calls: inner.calls })).toThrow(/failed without a conflict \(exit 7\)/);
    expect(merges).toHaveLength(1);
  });

  /** `fx`'s runner, except that the first `codes.length` `gh api pulls/<n>` head reads exit with those codes. */
  function flakyGh(fx: Fixture, codes: number[]) {
    const inner = runner(fx);
    const gh: string[][] = [];
    const run = (cmd: string, args: string[]) => {
      if (cmd === 'gh') {
        gh.push(args);
        if (gh.length <= codes.length) return { code: codes[gh.length - 1], stdout: '', stderr: 'Error: unavailable (HTTP 503)' };
      }
      return inner.run(cmd, args);
    };
    return { r: { run, calls: inner.calls }, gh };
  }

  it('the gh head read is a read: exit 7 twice, then an answer, merges the PR after two waits', () => {
    const fx = fixture();
    const { r, gh } = flakyGh(fx, [7, 7]);
    const waits: number[] = [];
    const out = build(fx, [1], { wait: (ms: number) => { waits.push(ms); } }, r);
    expect(out.dropped).toEqual([]);
    expect(out.merged.map((m: { number: number }) => m.number)).toEqual([1]);
    expect(gh).toHaveLength(3);
    expect(waits).toHaveLength(2);
  });

  it('exit 7 on every try drops the PR as PR_UNREADABLE after exactly three gh calls, and the note says so truly', () => {
    const fx = fixture();
    const { r, gh } = flakyGh(fx, [7, 7, 7, 7]);
    const waits: number[] = [];
    const out = build(fx, [1], { wait: (ms: number) => { waits.push(ms); } }, r);
    expect(out.merged).toEqual([]);
    expect(out.dropped).toContainEqual(expect.objectContaining({ number: 1, reason: 'PR_UNREADABLE', detail: expect.stringMatching(/exited 7 \(transport error after 3 tries; run again\)/) }));
    expect(gh).toHaveLength(3);
    expect(waits).toHaveLength(2);
  });

  it('any other gh exit is final: one call, no wait', () => {
    const fx = fixture();
    const { r, gh } = flakyGh(fx, [1]);
    const waits: number[] = [];
    const out = build(fx, [1], { wait: (ms: number) => { waits.push(ms); } }, r);
    expect(out.dropped).toContainEqual(expect.objectContaining({ number: 1, reason: 'PR_UNREADABLE' }));
    expect(gh).toHaveLength(1);
    expect(waits).toEqual([]);
  });
});

/**
 * #5901 gate delta 4: reproduce train 3 batch 6 from its parent. Opt-in (real repository, network, gh):
 *   MERGE_TRAIN_ANCHOR=1 TMPDIR=<short dir> pnpm -s vitest run scripts/merge-train5904.test.ts -t anchor
 */
describe.runIf(process.env.MERGE_TRAIN_ANCHOR === '1')('#5904 build: the dry-run anchor', () => {
  it('anchor: #5812 #5832 #5879 from 341d38318~3 give 341d38318\'s tree', () => {
    const cwd = process.cwd();
    const r = (c: string, a: string[]) => train.spawnRunner(c, a);
    const batch = git(cwd, 'rev-parse', '341d38318^{commit}');
    const parent = git(cwd, 'rev-parse', `${batch}~3`);
    const out = train.build(r, { repo: REPO, repoDir: cwd, tmpdir: process.env.TMPDIR, base: parent, historical: true, prs: [5812, 5832, 5879].map((n) => ({ number: n, head: null })) });
    try {
      expect(out.dropped).toEqual([]);
      expect(out.historical).toBe(true);
      expect(git(out.worktree, 'rev-parse', 'HEAD^{tree}')).toBe(git(cwd, 'rev-parse', `${batch}^{tree}`));
      console.log(`anchor: base ${parent}, batch ${batch}, built ${out.head}, tree ${git(out.worktree, 'rev-parse', 'HEAD^{tree}')}`);
    } finally {
      spawnSync('git', ['-C', cwd, 'worktree', 'remove', '--force', out.worktree]);
    }
  }, 30_000);
});

describe('#5905 diagnostic subset builds', () => {
  it('rebuilds the pinned subset and empty baseline at the original base, marking both non-pushable', () => {
    const fx = fixture();
    const r = runner(fx);
    const checkReady = vi.fn((_r: unknown, _repo: unknown, n: number) => ({ status: 'ELIGIBLE', head: fx.heads[n] }));
    const opts = { repo: REPO, repoDir: fx.clone, tmpdir: fx.tmp, base: fx.base, operator: 'Maren', diagnostic: true, checkReady };
    const one = train.build(r.run, { ...opts, prs: [{ number: 1, head: fx.heads[1] }] });
    expect(one).toMatchObject({ base: fx.base, diagnostic: true, merged: [{ number: 1, head: fx.heads[1] }], dropped: [] });
    expect(checkReady).toHaveBeenCalledOnce();
    const empty = train.build(r.run, { ...opts, prs: [] });
    expect(empty).toMatchObject({ base: fx.base, head: fx.base, diagnostic: true, merged: [], dropped: [] });
  });
  it('checks eligibility during a live diagnostic build', () => {
    const fx = fixture();
    const r = runner(fx);
    const out = train.build(r.run, { repo: REPO, repoDir: fx.clone, tmpdir: fx.tmp, base: fx.base, operator: 'Maren', diagnostic: true, prs: [{ number: 1, head: fx.heads[1] }], checkReady: () => ({ status: 'HELD' }) });
    expect(out.merged).toEqual([]);
    expect(out.dropped).toEqual([expect.objectContaining({ number: 1, reason: 'NOT_READY' })]);
  });
});

describe('#5905 built-worktree test handoff', () => {
  it('tests a real built worktree with a stub suite and records its exact head', async () => {
    const fx = fixture();
    const r = runner(fx);
    const built = train.build(r.run, { repo: REPO, repoDir: fx.clone, tmpdir: fx.tmp, base: fx.base, historical: true, prs: [{ number: 1, head: fx.heads[1] }] });
    // @ts-expect-error — plain .mjs module without declarations
    const { testCommand } = await import('./merge-train-test.mjs');
    const trainApi = { ...train, spawnRunner: r.run };
    const runnerStub = vi.fn(async (_command: string, _args: string[], opts: {cwd:string; report?:string}) => ({
      code: 0,
      unhandledReport: opts.report ? '{"version":1,"unhandledErrors":0}' : undefined,
      report: opts.report ? JSON.stringify({ numTotalTests: 1, numFailedTests: 0, numFailedTestSuites: 0, testResults: [{ name: `${opts.cwd}/a.test.ts`, status: 'passed' }] }) : undefined,
    }));
    const output = vi.fn(), errors = vi.fn();
    expect(await testCommand({ worktree: built.worktree, tmpdir: fx.tmp, train: trainApi, commandRunner: runnerStub, out: output, err: errors })).toBe(0);
    const gitDir = git(built.worktree, 'rev-parse', '--absolute-git-dir');
    const result = JSON.parse(readFileSync(join(gitDir, 'merge-train-test.json'), 'utf8'));
    expect(result).toMatchObject({ batchHead: built.head, baseMain: fx.base, historical: true, diagnostic: false, suite: 'PASS' });
    expect(existsSync(join(gitDir, 'merge-train-test.lock'))).toBe(false);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe('#5905 real test CLI with stub executables', () => {
  it('dispatches the test command and writes a non-pushable historical result', () => {
    const fx = fixture();
    const r = runner(fx);
    const built = train.build(r.run, { repo: REPO, repoDir: fx.clone, tmpdir: fx.tmp, base: fx.base, historical: true, prs: [{ number: 1, head: fx.heads[1] }] });
    const bin = join(root, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh
if [ "$1" = vitest ]; then
  shift
  while [ "$#" -gt 0 ]; do
    if [ "$1" = --outputFile ]; then shift; report="$1"; fi
    shift
  done
  printf '{"numTotalTests":1,"numFailedTests":0,"numFailedTestSuites":0,"testResults":[{"name":"%s/a.test.ts","status":"passed","assertionResults":[{"status":"passed","fullName":"a"}]}]}' "$PWD" > "$report"
  printf '{"version":1,"unhandledErrors":0}' > "$HADRON_TRAIN_UNHANDLED_FILE"
fi
exit 0
`, { mode: 0o755 });
    writeFileSync(join(bin, 'tsc-slot'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const script = join(process.cwd(), 'scripts/merge-train.mjs');
    const child = spawnSync(process.execPath, [script, 'test', '--worktree', built.worktree, '--workers', '4'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: fx.tmp } });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({ suite: 'PASS', historical: true, diagnostic: false, batchHead: built.head, maxWorkers: 4 });
    const dir = git(built.worktree, 'rev-parse', '--absolute-git-dir');
    expect(JSON.parse(child.stdout).resultFile).toBe(join(dir, 'merge-train-test.json'));
    expect(JSON.parse(readFileSync(join(dir, 'merge-train-test.json'), 'utf8'))).toMatchObject({ suite: 'PASS', historical: true, diagnostic: false });
    writeFileSync(join(dir, 'merge-train-build.json'), JSON.stringify({ ...built, head: 'f'.repeat(40) }));
    const moved = spawnSync(process.execPath, [script, 'test', '--worktree', built.worktree, '--workers', '4'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: fx.tmp } });
    expect(moved.status).toBe(1);
    expect(JSON.parse(readFileSync(join(dir, 'merge-train-test.json'), 'utf8'))).toMatchObject({ suite: 'ERROR', batchHead: 'f'.repeat(40) });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// #5958: scratch failures are cleaned up only when that is safe, failures name the worktree, and the merge-parent guard
// is pinned. Each test wraps the real runner and fails ONE git call; the scratch dirs live under this file's `root`.
// ---------------------------------------------------------------------------------------------------------------------

type Run = (cmd: string, args: string[]) => { code: number; stdout: string; stderr: string };
const gitArgs = (args: string[]) => (args[0] === '-C' ? args.slice(2) : args);
const isGit = (cmd: string, args: string[], ...want: string[]) =>
  cmd === 'git' && want.every((w, i) => gitArgs(args)[i] === w);
/** The scratch worktrees `build` made in the fixture's TMPDIR. */
const scratch = (fx: Fixture) => readdirSync(fx.tmp).filter((d) => d.startsWith('mt-')).map((d) => join(fx.tmp, d));
const registered = (fx: Fixture) => git(fx.clone, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
const thrown = (f: () => unknown): Error => { try { f(); } catch (e) { return e as Error; } throw new Error('expected a throw'); };

describe('#5958 item 1: a failed worktree add', () => {
  it('removes the fresh, EMPTY, unregistered scratch directory it created, and still reports the git failure', () => {
    const fx = fixture();
    const r = runner(fx);
    const run: Run = (cmd, args) => (isGit(cmd, args, 'worktree', 'add') ? { code: 1, stdout: '', stderr: 'fatal: injected add failure' } : r.run(cmd, args));
    const e = thrown(() => build(fx, [1], {}, { run, calls: r.calls }));
    expect(e.message).toMatch(/adding the worktree .*injected add failure/);
    expect(scratch(fx)).toEqual([]);
    expect(registered(fx)).toBe(1);
  });

  it('preserves a directory git REGISTERED before failing, and names its path and who must remove it', () => {
    const fx = fixture();
    const r = runner(fx);
    // The add happens, then git reports failure: a registered, populated worktree is left.
    const run: Run = (cmd, args) => {
      if (!isGit(cmd, args, 'worktree', 'add')) return r.run(cmd, args);
      r.run(cmd, args);
      return { code: 1, stdout: '', stderr: 'fatal: injected late failure' };
    };
    const e = thrown(() => build(fx, [1], {}, { run, calls: r.calls }));
    const [left] = scratch(fx);
    expect(left).toBeDefined();
    expect(existsSync(join(left, 'a.txt'))).toBe(true);
    expect(registered(fx)).toBe(2);
    expect(e.message).toContain(`left ${left} in place`);
    expect(e.message).toMatch(/registered/);
    expect(e.message).toContain(`\`git -C '${fx.clone}' worktree remove --force '${left}'\``);
  });

  it('preserves an EMPTY directory git lists as registered: registration alone protects it (#6098 blind P3)', () => {
    const fx = fixture();
    const r = runner(fx);
    let made = '';
    const run: Run = (cmd, args) => {
      if (isGit(cmd, args, 'worktree', 'add')) { made = gitArgs(args)[4]; return { code: 1, stdout: '', stderr: 'fatal: injected add failure' }; }
      if (isGit(cmd, args, 'worktree', 'list')) {
        const real = r.run(cmd, args);
        return { ...real, stdout: `${real.stdout}worktree ${made}\0HEAD ${'0'.repeat(40)}\0detached\0\0` };
      }
      return r.run(cmd, args);
    };
    const e = thrown(() => build(fx, [1], {}, { run, calls: r.calls }));
    expect(scratch(fx)).toEqual([made]);
    expect(readdirSync(made)).toEqual([]);
    expect(e.message).toMatch(/\(git registered it\)/);
  });

  it.each([
    ['empty', () => ''],
    ['newline-delimited (no -z)', (real: string) => real.replaceAll('\0', '\n')],
    ['truncated mid-record', (real: string) => real.slice(0, real.length - 5)],
    ['a record that is not a worktree', () => 'bare\0\0'],
    ['a relative worktree path', () => 'worktree rel\0HEAD x\0\0'],
  ])('keeps an empty directory when git exits 0 with an unreadable listing: %s (#6098 blind delta)', (_n, garble) => {
    const fx = fixture();
    const r = runner(fx);
    const run: Run = (cmd, args) => {
      if (isGit(cmd, args, 'worktree', 'add')) return { code: 1, stdout: '', stderr: 'fatal: injected add failure' };
      if (isGit(cmd, args, 'worktree', 'list')) { const real = r.run(cmd, args); return { ...real, stdout: garble(real.stdout) }; }
      return r.run(cmd, args);
    };
    const e = thrown(() => build(fx, [1], {}, { run, calls: r.calls }));
    const [left] = scratch(fx);
    expect(left).toBeDefined();
    expect(readdirSync(left)).toEqual([]);
    expect(e.message).toMatch(/unreadable listing/);
  });

  it('keeps an empty REGISTERED directory whose record lost its separator: a later worktree field is unreadable (#6098 blind delta 2)', () => {
    const fx = fixture();
    const r = runner(fx);
    let made = '';
    const run: Run = (cmd, args) => {
      if (isGit(cmd, args, 'worktree', 'add')) { made = gitArgs(args)[4]; return { code: 1, stdout: '', stderr: 'fatal: injected add failure' }; }
      if (isGit(cmd, args, 'worktree', 'list')) {
        const real = r.run(cmd, args);
        return { ...real, stdout: `${real.stdout.slice(0, -1)}worktree ${made}\0HEAD ${'0'.repeat(40)}\0detached\0\0` };
      }
      return r.run(cmd, args);
    };
    const e = thrown(() => build(fx, [1], {}, { run, calls: r.calls }));
    expect(scratch(fx)).toEqual([made]);
    expect(readdirSync(made)).toEqual([]);
    expect(e.message).toMatch(/unreadable listing/);
  });

  it('parseWorktreeListZ refuses a worktree field anywhere but the start of a record', () => {
    expect(train.parseWorktreeListZ('worktree /repo\0HEAD abc\0detached\0worktree /scratch\0HEAD def\0detached\0\0')).toBeNull();
    expect(train.parseWorktreeListZ('worktree /repo\0HEAD abc\0branch refs/heads/main\0\0worktree /scratch\0HEAD def\0detached\0\0')).toEqual(['/repo', '/scratch']);
  });

  it('parseWorktreeListZ reads every record of a real -z listing', () => {
    const fx = fixture();
    const a = build(fx, [1]);
    const out = spawnSync('git', ['-C', fx.clone, 'worktree', 'list', '--porcelain', '-z'], { encoding: 'utf8' }).stdout;
    expect(train.parseWorktreeListZ(out)).toEqual([git(fx.clone, 'rev-parse', '--show-toplevel'), a.worktree]);
  });

  it('keeps a REAL registered worktree that is empty, under a TMPDIR with a newline (#6098 local F1, Andi\'s reproduction)', () => {
    const fx = fixture();
    const odd = join(root, 'e\nl');
    mkdirSync(odd);
    const r = runner(fx);
    const run: Run = (cmd, args) => {
      if (!isGit(cmd, args, 'worktree', 'add')) return r.run(cmd, args);
      r.run(cmd, args);
      const dir = gitArgs(args)[4];
      for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true });
      return { code: 1, stdout: '', stderr: 'fatal: injected partial add' };
    };
    const e = thrown(() => build(fx, [1], { tmpdir: odd }, { run, calls: r.calls }));
    const [left] = readdirSync(odd).filter((d) => d.startsWith('mt-')).map((d) => join(odd, d));
    expect(left).toBeDefined();
    expect(readdirSync(left)).toEqual([]);
    expect(e.message).toMatch(/\(git registered it\)/);
  });

  it('reads the registration NUL-delimited: a TMPDIR with a newline and a quote is still recognised (#6098 blind P2)', () => {
    const fx = fixture();
    const odd = join(root, 'n\nq\'');
    mkdirSync(odd);
    const r = runner(fx);
    const run: Run = (cmd, args) => {
      if (!isGit(cmd, args, 'worktree', 'add')) return r.run(cmd, args);
      r.run(cmd, args);
      return { code: 1, stdout: '', stderr: 'fatal: injected late failure' };
    };
    const e = thrown(() => build(fx, [1], { tmpdir: odd }, { run, calls: r.calls }));
    const [left] = readdirSync(odd).filter((d) => d.startsWith('mt-')).map((d) => join(odd, d));
    expect(existsSync(join(left, 'a.txt'))).toBe(true);
    expect(e.message).toMatch(/\(git registered it\)/);
    // The printed command is one pasteable shell word per path, the quote escaped.
    expect(e.message).toContain(`worktree remove --force '${left.replaceAll("'", "'\\''")}'`);
    const sh = spawnSync('sh', ['-c', `printf %s ${train.shellQuote(left)}`], { encoding: 'utf8' });
    expect(sh.stdout).toBe(left);
  });

  it('recognises its registration through a symlinked TMPDIR (git lists the resolved path)', () => {
    const fx = fixture();
    const link = join(root, 'tl');
    symlinkSync(fx.tmp, link);
    const r = runner(fx);
    const run: Run = (cmd, args) => {
      if (!isGit(cmd, args, 'worktree', 'add')) return r.run(cmd, args);
      r.run(cmd, args);
      return { code: 1, stdout: '', stderr: 'fatal: injected late failure' };
    };
    const e = thrown(() => build(fx, [1], { tmpdir: link }, { run, calls: r.calls }));
    const [left] = scratch(fx);
    expect(existsSync(join(left, 'a.txt'))).toBe(true);
    expect(e.message).toMatch(/\(git registered it\)/);
  });

  it('preserves an unregistered directory that is NOT empty', () => {
    const fx = fixture();
    const r = runner(fx);
    const run: Run = (cmd, args) => {
      if (!isGit(cmd, args, 'worktree', 'add')) return r.run(cmd, args);
      writeFileSync(join(gitArgs(args)[4], 'partial.txt'), 'x\n');
      return { code: 1, stdout: '', stderr: 'fatal: injected partial add' };
    };
    const e = thrown(() => build(fx, [1], {}, { run, calls: r.calls }));
    const [left] = scratch(fx);
    expect(readFileSync(join(left, 'partial.txt'), 'utf8')).toBe('x\n');
    expect(e.message).toContain(`left ${left} in place`);
    expect(e.message).toMatch(/not empty/);
  });

  it('preserves the directory when it cannot tell whether git registered it', () => {
    const fx = fixture();
    const r = runner(fx);
    const run: Run = (cmd, args) => {
      if (isGit(cmd, args, 'worktree', 'add')) return { code: 1, stdout: '', stderr: 'fatal: injected add failure' };
      if (isGit(cmd, args, 'worktree', 'list')) return { code: 1, stdout: '', stderr: 'fatal: injected list failure' };
      return r.run(cmd, args);
    };
    const e = thrown(() => build(fx, [1], {}, { run, calls: r.calls }));
    const [left] = scratch(fx);
    expect(left).toBeDefined();
    expect(e.message).toContain(`left ${left} in place`);
    expect(e.message).toMatch(/could not check/);
  });
});

describe('#5958 item 2: a git failure after the worktree exists names its path', () => {
  it('a failed rev-parse of the fetched head names the exact scratch worktree, and leaves it registered', () => {
    const fx = fixture();
    const r = runner(fx);
    const run: Run = (cmd, args) =>
      isGit(cmd, args, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}') ? { code: 1, stdout: '', stderr: 'injected failure' } : r.run(cmd, args);
    const e = thrown(() => build(fx, [1], {}, { run, calls: r.calls }));
    const [left] = scratch(fx);
    expect(left).toBeDefined();
    expect(e.message).toContain('reading the fetched head of #1: git rev-parse exited 1: injected failure');
    expect(e.message).toContain(`worktree ${left}`);
    expect(registered(fx)).toBe(2);
  });
});

describe('#5958 item 3: the merge-parent guard', () => {
  // `build` reads the new commit's parents with `git show -s --format=%P <commit>`; each case rewrites that answer.
  const parentsRun = (fx: Fixture, rewrite: (before: string, fetched: string) => string): Run => {
    const r = runner(fx);
    return (cmd, args) => {
      const out = r.run(cmd, args);
      if (!isGit(cmd, args, 'show', '-s', '--format=%P')) return out;
      const [before, fetched] = out.stdout.trim().split(' ');
      return { ...out, stdout: `${rewrite(before, fetched)}\n` };
    };
  };
  const stateFiles = (fx: Fixture) => scratch(fx).filter((w) => existsSync(join(git(w, 'rev-parse', '--absolute-git-dir'), train.BUILD_STATE_FILE)));

  it.each([
    ['wrong first parent', (_b: string, f: string) => `${'e'.repeat(40)} ${f}`],
    ['wrong second parent', (b: string) => `${b} ${'e'.repeat(40)}`],
    ['parents swapped', (b: string, f: string) => `${f} ${b}`],
    ['one parent', (b: string) => b],
    ['three parents', (b: string, f: string) => `${b} ${f} ${'e'.repeat(40)}`],
  ])('%s: the build throws, names the worktree, and reports no merge', (_name, rewrite) => {
    const fx = fixture();
    const run = parentsRun(fx, rewrite);
    const e = thrown(() => build(fx, [1], {}, { run, calls: [] }));
    const [left] = scratch(fx);
    expect(e.message).toBe(`merge of #1 did not create the expected merge commit; worktree ${left}`);
    expect(stateFiles(fx)).toEqual([]);
  });

  it('positive control: the true parents pass through the same wrapper and the merge is reported', () => {
    const fx = fixture();
    const out = build(fx, [1], {}, { run: parentsRun(fx, (b, f) => `${b} ${f}`), calls: [] });
    expect(out.merged).toEqual([expect.objectContaining({ number: 1, head: fx.heads[1] })]);
    expect(stateFiles(fx)).toEqual([out.worktree]);
  });
});
