/**
 * #5640 — the no-manifest state outlasts the tombstone: after a root page is deleted in Hadron,
 * HARD (or its soft-deleted tombstone is purged), the next push must not write the manifest back
 * at the deleted page's address. cor:int:010:01 (Decided, answer A): when a memory's root page is
 * deleted, its README.md is removed from the repository like any other deleted node's file, "so
 * the next sync does not bring it back; the repository has no front page until a new one is
 * written" — no time limit, so the suppression must outlast the tombstone row that #5204 checks.
 *
 * Mechanism (the coordinator's scope call, issue comment 7290239688): one nullable
 * `memories.root_page_removed_at`, kept by triggers in prisma/git-mirror-obligation-invariants.sql
 * (the same file and shape as the #425 captures), with step 6 of `pushMemoryToGit` skipping the
 * manifest while it is set; the #5204 tombstone check stays. A repository-side removal of
 * README.md followed by repo-wins cleanup is OUT of scope (scope guard 2), so the sync's own
 * cleanup marks its transaction (`hadron.repo_wins_cleanup`) and the capture trigger ignores
 * those deletes. No backfill: a root page purged before this ships is a stated limit.
 *
 * Real git against a temp BARE remote, no network (the #2308/#425/#5204 harness: `execGit` runs
 * real git with every protocol refused but `file`, and one `insteadOf` rule rewrites the memory's
 * github URL to the bare repo). `gitBranch.js` is NOT mocked. `child_process.execFile` is canned
 * ONLY for the syncGraphFromGithub leg, while `execFileSync` stays real for this file's own git
 * calls.
 *
 * Scope: both acceptance legs (hard delete; purged tombstone), the repo-wins cleanup legs of the
 * coordinator's condition 1, the restore legs (acceptance 4), the memory-delete cascade
 * (condition 3), and the live-root control (acceptance 5). Out (scope guards 2-3, unchanged from
 * #5204): a repository-side README.md removal outside the sync's own cleanup, the R12 empty-loc
 * root, compound slugs, and the marker file in the customer's repository (not approved).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { db } from '../db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph, writeFrontmatterNode } from '../../test/helpers.js';
import { generateId } from '../../lib/id.js';

const env = vi.hoisted(() => ({ root: '', bare: '' }));
const TOKEN = 'tok-5640-secret';
const SOURCE = 'https://github.com/acme/repo-5640.git';
vi.mock('./githubApp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./githubApp.js')>()),
  getInstallationToken: vi.fn(async () => TOKEN),
}));
vi.mock('../../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../config.js')>();
  return { ...real, get GRAPHS_PATH() { return env.root; } };
});
// Only execFile is canned (syncGraphFromGithub's git leg); execFileSync stays real for this file.
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  return {
    ...real,
    execFile: vi.fn((...args: unknown[]) => {
      const argv = args[1] as string[];
      const cb = args[args.length - 1] as Function;
      if (typeof cb !== 'function') return;
      cb(null, {
        stdout: argv.includes('ls-remote') ? 'ref: refs/heads/main\tHEAD\n' : argv.includes('rev-list') ? '0\n' : '',
        stderr: '',
      });
    }),
  };
});
vi.mock('./execGit.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./execGit.js')>();
  return {
    ...real,
    execGit: vi.fn(async (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
      const stdout = execFileSync('git', [
        '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
        '-c', `url.${env.bare}.insteadOf=${SOURCE}`,
        '-c', `url.${env.bare}.insteadOf=${SOURCE.replace('https://github.com/', `https://x-access-token:${TOKEN}@github.com/`)}`,
        ...args,
      ], { ...options, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { stdout, stderr: '' };
    }),
  };
});

import { gitMirrorSweepTick } from '../../jobs/sweepGitMirrorObligations.js';
import { pushMemoryToGit } from './pushMemoryToGit.js';
import { nodeFilePath } from './nodeFrontmatter.js';
import { memoryLocalPath } from './gitMirrorCheckout.js';
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENT } }).trim();

let memoryId: string;
let local: string;
let slugLoc = '';
const URN = () => `org5640:repo5640`;

async function setup() {
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-5640-bare-'));
  git(env.bare, 'init', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'hadron-5640-seed-'));
  git(seed, 'init', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-m', 'seed');
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'org5640', graphName: 'repo5640' });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 4242 } });
  await db.memory.update({ where: { id: graph.id }, data: { source: SOURCE } });
  memoryId = graph.id;
  slugLoc = graph.urn.split(':').slice(1).join(':');
  local = memoryLocalPath(org.urn, graph.urn);
  mkdirSync(dirname(local), { recursive: true });
  execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', `url.${env.bare}.insteadOf=${SOURCE}`, 'clone', SOURCE, local], { stdio: 'ignore' });
  return { org, graph };
}

/** Put the fixture files on the write branch only, the way a real mirror write did (#425's harness). */
const commitFixtures = (files: string[]) => {
  git(local, 'checkout', '-b', 'hadron-updates');
  git(local, 'add', ...files);
  git(local, 'commit', '-m', 'fixtures');
  git(local, 'push', env.bare, 'hadron-updates');
};

const makeNode = (loc: string, extra: Record<string, unknown> = {}) =>
  createDbNode(db, { id: generateId(), loc, memoryId, name: loc || 'root', ...extra });
const softDelete = (id: string) => db.node.update({ where: { id }, data: { deletedAt: new Date() } });

/** The fixture: a live root page at the slug loc (README.md) beside one ordinary node. */
async function seedRootPage() {
  const root = await makeNode(slugLoc);
  const other = await makeNode('docs:a');
  writeFrontmatterNode(join(local, 'README.md'), { id: root.id, name: slugLoc }, `body of ${slugLoc}`);
  writeFrontmatterNode(nodeFilePath(local, 'docs:a', URN()), { id: other.id, name: 'a' }, 'body');
  commitFixtures(['README.md', 'docs/a.md']);
  expect(existsSync(join(local, 'README.md'))).toBe(true);
  return { root, other };
}

/** Let the #425 sweep apply the owed removal of the deleted root page's file. */
async function applyRemovalViaSweep() {
  await gitMirrorSweepTick(db, new Date(Date.now() + 60_000));
  expect(existsSync(join(local, 'README.md'))).toBe(false);
  expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'hadron-updates')).not.toContain('README.md');
}

beforeEach(async () => {
  env.root = mkdtempSync(join(tmpdir(), 'hadron-5640-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await cleanDb(db);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(env.root, { recursive: true, force: true });
  if (env.bare) rmSync(env.bare, { recursive: true, force: true });
});

describe('#5640 a HARD-deleted root page leaves no README.md', () => {
  it('hard delete, sweep applies the removal, re-push: no manifest at the deleted address (acceptance 1)', async () => {
    await setup();
    const { root } = await seedRootPage();

    // The hard delete fires the #425 capture trigger (AFTER DELETE, OLD.loc <> ''), exactly as the
    // deleteNode door's `tx.node.deleteMany` does (resolvers.mutation.node.ts).
    await db.node.delete({ where: { id: root.id } });
    await applyRemovalViaSweep();

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    // Red on main: step 6 finds no root node and no README.md on disk, so the manifest is written
    // back — the same re-publication the Decided rule exists to prevent.
    expect(existsSync(join(local, 'README.md'))).toBe(false);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('README.md');
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('docs/a.md');
  });
});

describe('#5640 a PURGED tombstone leaves no README.md', () => {
  it('soft delete, sweep, purge the tombstone row, re-push: no manifest (acceptance 2)', async () => {
    await setup();
    const { root } = await seedRootPage();

    await softDelete(root.id);
    await applyRemovalViaSweep();
    // The purge: the tombstone row goes. #5204's soft-deleted-row check has nothing left to find.
    await db.node.delete({ where: { id: root.id } });

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    // Red on main: the manifest is written back once the tombstone is gone.
    expect(existsSync(join(local, 'README.md'))).toBe(false);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('README.md');
  });

  it('after the no-manifest push, a repo-wins sync imports no front page at the deleted address (acceptance 3)', async () => {
    await setup();
    const { root } = await seedRootPage();

    await softDelete(root.id);
    await applyRemovalViaSweep();
    await db.node.delete({ where: { id: root.id } });
    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();

    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } });
    const synced = await syncGraphFromGithub(memory as MemoryWithOrg);

    // Red on main: the manifest the push wrote is loaded by the importer as a new node at the
    // deleted page's address (the manifest carries no `id`). With the fix the push writes no
    // manifest, so the sync imports nothing and the file stays gone.
    expect(synced.error).toBeUndefined();
    expect(await db.node.findFirst({ where: { memoryId, loc: slugLoc, deletedAt: null } })).toBeNull();
    expect(existsSync(join(local, 'README.md'))).toBe(false);
  });
});

describe('#5640 controls', () => {
  it('a live root page keeps its README.md untouched (acceptance 5)', async () => {
    await setup();
    const { root } = await seedRootPage();

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    const text = readFileSync(join(local, 'README.md'), 'utf-8');
    expect(text).toContain(`id: ${root.id}`);
    expect(text).not.toContain(`urn: ${URN()}`);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('README.md');
  });

  it('a hard-deleted NON-root node still owes its own file removal, and the root README.md stays (acceptance 5)', async () => {
    await setup();
    const { root } = await seedRootPage();

    const other = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'docs:a' } });
    await db.node.delete({ where: { id: other.id } });
    await gitMirrorSweepTick(db, new Date(Date.now() + 60_000));
    expect(existsSync(nodeFilePath(local, 'docs:a', URN()))).toBe(false);

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    // The root page is live: README.md stays the root node's own frontmatter file (id, no urn —
    // never the manifest, which carries the memory's urn and no id).
    const text = readFileSync(join(local, 'README.md'), 'utf-8');
    expect(text).toContain(`id: ${root.id}`);
    expect(text).not.toContain(`urn: ${URN()}`);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('README.md');
  });
});
