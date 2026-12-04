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
 * calls. Two consequences the fixture absorbs: the memory is a SINGLE-BRANCH mirror
 * (`writeBranch = 'main'` — push, #425 sweep and sync all work on `main`), and because the
 * canned fetch never lands a remote commit on the checkout, a test that edits the repository
 * by hand fast-forwards the checkout to the bare `main` itself (`ffToBareMain`), exactly what a
 * real fetch + checkout of the read branch would produce. Seeded rows carry `ownerRepo`, the
 * provenance the importer stamps on every synced row — the repo-wins cleanup only prunes
 * repo-owned rows (syncGraphFromGithub's `cleanupWhere`).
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
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph, writeFrontmatterNode } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const env = vi.hoisted(() => ({ root: '', bare: '', temps: [] as string[] }));
const TOKEN = 'tok-5640-secret';
const SOURCE = 'https://github.com/acme/repo-5640.git';
vi.mock('./githubApp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./githubApp.js')>()),
  getInstallationToken: vi.fn(async () => TOKEN),
}));
vi.mock('../../../../shared/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../shared/config.js')>();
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
import { syncGraphFromGithub, runRepoWinsCleanup, type MemoryWithOrg } from './syncGraphFromGithub.js';

const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENT } }).trim();

let memoryId: string;
let local: string;
let slugLoc = '';
const URN = () => `org5640:repo5640`;
/** extractOwnerRepo(SOURCE) — the provenance the importer stamps on every synced row. */
const OWNER_REPO = 'acme/repo-5640';

async function setup() {
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-5640-bare-'));
  git(env.bare, 'init', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'hadron-5640-seed-'));
  env.temps.push(seed); // #5798 item 4: removed in afterEach even when a step below throws
  git(seed, 'init', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-m', 'seed');
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'org5640', graphName: 'repo5640' });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 4242 } });
  // A single-branch mirror: the push (writeBranch ?? 'main' in pushMemoryToGit), the #425 sweep
  // (writeBranch ?? 'hadron-updates' in withMirrorCheckout) and the sync all work on `main`.
  await db.memory.update({ where: { id: graph.id }, data: { source: SOURCE, writeBranch: 'main' } });
  memoryId = graph.id;
  slugLoc = graph.urn.split(':').slice(1).join(':');
  local = memoryLocalPath(org.urn, graph.urn);
  mkdirSync(dirname(local), { recursive: true });
  execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', `url.${env.bare}.insteadOf=${SOURCE}`, 'clone', SOURCE, local], { stdio: 'ignore' });
  return { org, graph };
}

/** Commit the fixture files on `main` — the one branch this single-branch mirror uses. */
const commitFixtures = (files: string[]) => {
  git(local, 'add', ...files);
  git(local, 'commit', '-m', 'fixtures');
  git(local, 'push', env.bare, 'main');
};

/** Land a commit an editor pushed to the bare `main` on the checkout (gitSync's fetch is canned). */
const ffToBareMain = () => {
  git(local, 'fetch', env.bare, 'main');
  git(local, 'merge', '--ff-only', 'FETCH_HEAD');
};

const makeNode = (loc: string, extra: Record<string, unknown> = {}) =>
  createDbNode(db, { id: generateId(), loc, memoryId, name: loc || 'root', ownerRepo: OWNER_REPO, ...extra });
const softDelete = (id: string) => db.node.update({ where: { id }, data: { deletedAt: new Date() } });

/** The memory's root_page_removed_at flag (#5640): a Date while the deletion is remembered, else null. */
const flagOf = async () =>
  (await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { rootPageRemovedAt: true } })).rootPageRemovedAt;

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
  expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('README.md');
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
  for (const dir of env.temps.splice(0)) rmSync(dir, { recursive: true, force: true });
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
    // Condition 2: only a slug-loc delete stamps the flag (kills a capture that drops its loc check).
    expect(await flagOf()).toBeNull();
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

describe('#5640 controls: the flag is stamped only by a removal of the front page', () => {
  it('a soft-deleted NON-root node leaves the flag unset (condition 2)', async () => {
    await setup();
    await seedRootPage();
    const other = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'docs:a' } });
    await softDelete(other.id);
    expect(await flagOf()).toBeNull();
  });

  it('a live node and a tombstone cannot share the slug loc, so a purge never stamps the flag beside a live root page (blind P2 1)', async () => {
    await setup();
    const { root } = await seedRootPage();
    await softDelete(root.id);
    // (loc, memory_id) is unique over soft-deleted rows too: a new live root page at the slug loc
    // is refused while the tombstone exists, so the purge-with-a-live-root state is unreachable.
    await expect(makeNode(slugLoc)).rejects.toThrow(/Unique constraint/);
    // And a purge of the pre-ship tombstone (no flag yet) records the removal: no live root exists.
    await db.memory.update({ where: { id: memoryId }, data: { rootPageRemovedAt: null } });
    await db.node.delete({ where: { id: root.id } });
    expect(await flagOf()).not.toBeNull();
  });
});

describe('#5640 a root page hard-deleted DURING a push (local F1)', () => {
  it('the flag is read in the node snapshot, so the manifest is not written', async () => {
    await setup();
    // A root page that was never mirrored: no README.md in the checkout, so only the flag can
    // keep step 6 from writing the manifest.
    const root = await makeNode(slugLoc);
    expect(existsSync(join(local, 'README.md'))).toBe(false);

    // Fire the hard delete right after the push's early memory load (the one that includes the
    // organization), and hand the push that stale row.
    const realFind = db.memory.findUnique.bind(db.memory);
    let fired = false;
    vi.spyOn(db.memory, 'findUnique').mockImplementation(((args: { include?: unknown }) => {
      const result = realFind(args as never);
      if (!fired && args.include) {
        fired = true;
        return result.then(async (row: unknown) => {
          await db.node.delete({ where: { id: root.id } });
          return row;
        });
      }
      return result;
    }) as never);

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    expect(fired).toBe(true);
    expect(await flagOf()).not.toBeNull();
    expect(existsSync(join(local, 'README.md'))).toBe(false);
  });
});

describe('#5640 condition 1, leg a: a repository-side removal is not a Hadron deletion', () => {
  it('repo-wins cleanup of a LIVE root row leaves the flag unset; the push writes the manifest as on main', async () => {
    await setup();
    await seedRootPage();
    // An explicit read branch is the cleanup's own review decision (the #1566 first-sync guard).
    await db.memory.update({ where: { id: memoryId }, data: { readBranch: 'main' } });
    // Land the tree on the branch the sync reads, exactly as a real mirror had.
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();

    // The author removes README.md in the repository (the branch the sync reads).
    const editor = mkdtempSync(join(tmpdir(), 'hadron-5640-author-'));
    git(editor, 'clone', env.bare, '.');
    git(editor, 'rm', 'README.md');
    git(editor, 'commit', '-m', 'author removes README.md');
    git(editor, 'push', env.bare, 'main');
    rmSync(editor, { recursive: true, force: true });
    ffToBareMain();

    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } });
    const synced = await syncGraphFromGithub(memory as MemoryWithOrg);
    expect(synced.error).toBeUndefined();
    // The cleanup hard-deleted the live root row under the hadron.repo_wins_cleanup marker, so
    // the capture never stamped the flag (scope guard 2).
    expect(await db.node.findFirst({ where: { memoryId, loc: slugLoc } })).toBeNull();
    expect(await flagOf()).toBeNull();

    // The push then writes the manifest back, exactly as on main — out of scope, unchanged.
    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    const text = readFileSync(join(local, 'README.md'), 'utf-8');
    expect(text).toContain(`urn: ${URN()}`);
    expect(text).not.toContain('id:');
  });
});

describe('#5640 condition 1, leg b: a flag set in Hadron survives the cleanup purging the tombstone', () => {
  it('soft delete stamps the flag; the sync purge keeps it; the push writes no manifest', async () => {
    await setup();
    const { root } = await seedRootPage();
    await db.memory.update({ where: { id: memoryId }, data: { readBranch: 'main' } });
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();

    await softDelete(root.id);
    await applyRemovalViaSweep();
    // The soft delete stamped the flag (the capture trigger); #5204's tombstone leg already
    // keeps this push manifest-free, and it takes README.md off main with it.
    expect(await flagOf()).not.toBeNull();
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();

    // The repo-wins sync purges the tombstone (its file is gone from the tree and cleanupWhere
    // does not filter on deleted_at) under the repo_wins_cleanup marker — the flag SURVIVES.
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } });
    const synced = await syncGraphFromGithub(memory as MemoryWithOrg);
    expect(synced.error).toBeUndefined();
    expect(await db.node.findFirst({ where: { memoryId, loc: slugLoc } })).toBeNull();
    expect(await flagOf()).not.toBeNull();

    // And the no-manifest state outlasts the row: the next push writes nothing at the address.
    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    expect(existsSync(join(local, 'README.md'))).toBe(false);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('README.md');
  });
});

describe('#5640 condition 3: a memory hard delete whose cascade removes the root page still succeeds', () => {
  it('the cascade delete reaches the capture with no memory row and aborts nothing', async () => {
    await setup();
    await seedRootPage();

    await db.memory.delete({ where: { id: memoryId } });
    expect(await db.node.count({ where: { memoryId } })).toBe(0);
  });

  it('the capture event fires for the root row during the cascade (#5798 item 4: not only that the delete succeeded)', async () => {
    await setup();
    await seedRootPage();
    // A throwaway trigger on the capture's own event (AFTER DELETE ON nodes, the capture's exact WHEN) counts the rows it sees, so
    // the pin proves the capture trigger was reached for the root row, not merely that the cascade did not abort.
    await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS t5798_capture_events (loc text)');
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION t5798_count_capture() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN INSERT INTO t5798_capture_events VALUES (OLD.loc); RETURN NULL; END $f$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER t5798_count_capture AFTER DELETE ON nodes FOR EACH ROW WHEN (OLD.loc <> '' AND strpos(OLD.loc, ':') = 0)
      EXECUTE FUNCTION t5798_count_capture()`);
    try {
      await db.memory.delete({ where: { id: memoryId } });
      const seen = await db.$queryRawUnsafe<Array<{ loc: string }>>('SELECT loc FROM t5798_capture_events');
      expect(seen.map((r) => r.loc)).toContain(slugLoc);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS t5798_count_capture ON nodes');
      await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS t5798_count_capture()');
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS t5798_capture_events');
    }
  });
});

describe('#5640 condition 4 / acceptance 4: a live node at the slug loc clears the flag again', () => {
  it('restoring the tombstone clears the flag; the push writes the root node\'s own file back', async () => {
    await setup();
    const { root } = await seedRootPage();
    await db.memory.update({ where: { id: memoryId }, data: { readBranch: 'main' } });
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();

    await softDelete(root.id);
    await applyRemovalViaSweep();
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expect(await flagOf()).not.toBeNull();

    // The restore: the tombstone comes back live at the slug loc — the capture never fires
    // (deleted_at NULL-ward), the clear trigger does.
    await db.node.update({ where: { id: root.id }, data: { deletedAt: null } });
    expect(await flagOf()).toBeNull();

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    const text = readFileSync(join(local, 'README.md'), 'utf-8');
    expect(text).toContain(`id: ${root.id}`);
    expect(text).not.toContain(`urn: ${URN()}`);
  });

  it('a repo-wins import of a root README.md clears the flag (the restore leg of condition 1)', async () => {
    await setup();
    await seedRootPage();
    await db.memory.update({ where: { id: memoryId }, data: { readBranch: 'main' } });
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();

    // Hard delete in Hadron: the flag is stamped, the sweep removes the file, the push leaves
    // the address empty.
    const root = await db.node.findFirstOrThrow({ where: { memoryId, loc: slugLoc } });
    await db.node.delete({ where: { id: root.id } });
    await applyRemovalViaSweep();
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expect(await flagOf()).not.toBeNull();

    // The author writes a root README.md (the manifest shape: no id) on the branch the sync
    // reads; the import lands a LIVE node at the slug loc and the clear trigger runs even
    // though the same transaction's cleanup is marked repo_wins_cleanup.
    const editor = mkdtempSync(join(tmpdir(), 'hadron-5640-author-'));
    git(editor, 'clone', env.bare, '.');
    writeFileSync(join(editor, 'README.md'), `---\nurn: ${URN()}\nname: restored\ndescription: back\ntags: []\n---\n\nrestored body\n`, 'utf-8');
    git(editor, 'add', 'README.md');
    git(editor, 'commit', '-m', 'author restores the front page');
    git(editor, 'push', env.bare, 'main');
    rmSync(editor, { recursive: true, force: true });
    ffToBareMain();

    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } });
    const synced = await syncGraphFromGithub(memory as MemoryWithOrg);
    expect(synced.error).toBeUndefined();
    expect(await db.node.findFirst({ where: { memoryId, loc: slugLoc, deletedAt: null } })).not.toBeNull();
    expect(await flagOf()).toBeNull();
  });
});

/**
 * #5798 item 4: the gaps the #5727 seats named. Each pins behaviour #5727 already has (Vera's FIT condition b: the
 * compound-slug and empty-loc cases are built-as behaviour, not a rule); the proof is a mutant per guard.
 */
describe('#5798 item 4: what never stamps the flag, and a refused push', () => {
  /** A memory with no git source, no checkout: these legs are database-only. */
  async function dbOnlyMemory(urnTail: string) {
    const { graph } = await createDbOrgAndGraph(db, { orgName: 'o5798', graphName: urnTail });
    memoryId = graph.id;
    return graph;
  }

  it('a compound-slug memory never stamps the flag (no single-atom slug, so no root page)', async () => {
    await dbOnlyMemory('team:repo');
    const atTail = await makeNode('repo');
    const atWhole = await makeNode('team:repo');
    await softDelete(atTail.id);
    await db.node.delete({ where: { id: atWhole.id } });
    expect(await flagOf()).toBeNull();
  });

  it('an empty-loc root (R12) never stamps the flag', async () => {
    await dbOnlyMemory('r5798e');
    const emptyRoot = await makeNode('');
    await softDelete(emptyRoot.id);
    await db.node.delete({ where: { id: emptyRoot.id } });
    expect(await flagOf()).toBeNull();
  });

  it('a memory with no source: the push refuses and the flag is untouched', async () => {
    const graph = await dbOnlyMemory('r5798s');
    const root = await makeNode(graph.urn.split(':')[1]!);
    await softDelete(root.id);
    const stamped = await flagOf();
    expect(stamped).not.toBeNull();
    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBe('Memory has no git source configured');
    expect(await flagOf()).toEqual(stamped);
  });

  it('a repo-wins purge of a tombstone while the flag is clear leaves it clear (the #5727 N1 limit)', async () => {
    const graph = await dbOnlyMemory('r5798p');
    // A tombstone that never stamped (inserted already deleted: the soft-delete trigger fires on UPDATE only).
    const tomb = await makeNode(graph.urn.split(':')[1]!, { deletedAt: new Date() });
    expect(await flagOf()).toBeNull();
    await db.$transaction((tx) => runRepoWinsCleanup(tx, { id: tomb.id }));
    expect(await db.node.findUnique({ where: { id: tomb.id } })).toBeNull();
    expect(await flagOf()).toBeNull();
  });
});

/**
 * #5798 item 5: a memory URN rename moves the slug loc without any node event, so the flag follows node events at the
 * slug loc the memory has AT THAT EVENT. CHARACTERISATION tests, on purpose: they document behaviour as built (Vera's
 * FIT condition c: no behaviour change), not a rule. A later change to what a URN rename does to the root page (a
 * ruling for Holger) is expected to update them. The comment at step 6 of pushMemoryToGit.ts says the same.
 */
describe('#5798 item 5: the flag across a memory URN rename (as built)', () => {
  it('a rename onto a slug loc a live node already holds fires no node event: a set flag stays set', async () => {
    const { graph } = await createDbOrgAndGraph(db, { orgName: 'o5798r', graphName: 'old' });
    memoryId = graph.id;
    const oldRoot = await makeNode('old');
    await makeNode('new');
    await softDelete(oldRoot.id);
    expect(await flagOf()).not.toBeNull();
    await db.memory.update({ where: { id: memoryId }, data: { urn: 'o5798r:new' } });
    // The live node at `new` is now at the memory's slug loc, but no node row changed, so nothing cleared the flag.
    expect(await flagOf()).not.toBeNull();
  });

  it('a root deleted under its old slug after a rename without a loc rewrite never stamps', async () => {
    const { graph } = await createDbOrgAndGraph(db, { orgName: 'o5798q', graphName: 'old' });
    memoryId = graph.id;
    const oldRoot = await makeNode('old');
    await db.memory.update({ where: { id: memoryId }, data: { urn: 'o5798q:new' } });
    await softDelete(oldRoot.id);
    expect(await flagOf()).toBeNull();
  });
});
