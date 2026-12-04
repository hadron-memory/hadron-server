/**
 * #5204 — a soft-deleted root page (the slug-loc node) leaves no README.md: the #425 removal
 * takes the file out, and the next full push writes no manifest at the deleted page's address.
 * cor:int:010:01 (Decided, answer A): the #425 removal rule has no root-page exception, and the
 * repository has no front page until a new one is written — the manifest is itself a root
 * README.md, the importer loads any root README.md as a node at the slug loc, and the manifest
 * carries no `id`, so writing it re-publishes the deleted page at its old address.
 *
 * Real git against a temp BARE remote, no network (the #2308/#425 harness: `execGit` runs real
 * git with every protocol refused but `file`, and one `insteadOf` rule rewrites the memory's
 * github URL to the bare repo). `gitBranch.js` is NOT mocked. `child_process.execFile` is canned
 * ONLY for the syncGraphFromGithub leg (canned git answers, exactly as
 * nodeDeleteMirror425.test.ts does), while `execFileSync` stays real for this file's own git
 * calls.
 *
 * Scope (change-manager restatement on the coordinator's scope call, 2026-11-30): the
 * soft-deleted root page only; the removal stays with the #425 mechanism, never step 6 of
 * `pushMemoryToGit`; the `existsSync` guard stays (a manifest is never written over an existing
 * README.md); no schema change and no new stored state. Out: hard deletion including a purged
 * tombstone (a follow-up issue), the R12 empty-loc root, compound slugs, and a repository-side
 * removal of README.md followed by repo-wins cleanup.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph, writeFrontmatterNode } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const env = vi.hoisted(() => ({ root: '', bare: '' }));
const TOKEN = 'tok-5204-secret';
const SOURCE = 'https://github.com/acme/repo-5204.git';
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
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENT } }).trim();

let memoryId: string;
let local: string;
let slugLoc = '';
const URN = () => `org5204:repo5204`;

async function setup() {
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-5204-bare-'));
  git(env.bare, 'init', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'hadron-5204-seed-'));
  git(seed, 'init', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-m', 'seed');
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'org5204', graphName: 'repo5204' });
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

/** The #5204 fixture: a live root page at the slug loc (README.md) beside one ordinary node. */
async function seedRootPage() {
  const root = await makeNode(slugLoc);
  const other = await makeNode('docs:a');
  writeFrontmatterNode(join(local, 'README.md'), { id: root.id, name: slugLoc }, `body of ${slugLoc}`);
  writeFrontmatterNode(nodeFilePath(local, 'docs:a', URN()), { id: other.id, name: 'a' }, 'body');
  commitFixtures(['README.md', 'docs/a.md']);
  expect(existsSync(join(local, 'README.md'))).toBe(true);
  return { root, other };
}

/** Soft-delete the root page and let the #425 sweep apply the owed removal (green on main already). */
async function removeRootPageViaSweep(rootId: string) {
  await softDelete(rootId);
  await gitMirrorSweepTick(db, new Date(Date.now() + 60_000));
  expect(existsSync(join(local, 'README.md'))).toBe(false);
  expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'hadron-updates')).not.toContain('README.md');
}

beforeEach(async () => {
  env.root = mkdtempSync(join(tmpdir(), 'hadron-5204-'));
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

describe('#5204 a soft-deleted root page leaves no README.md', () => {
  it('the push after a soft-deleted root page writes no manifest (acceptance 1+2)', async () => {
    await setup();
    const { root } = await seedRootPage();

    await softDelete(root.id);
    const pushed = await pushMemoryToGit(memoryId);

    expect(pushed.error).toBeUndefined();
    // The repository — the branch the push writes — has no README.md: no manifest takes the
    // deleted page's address (red on main: step 6 writes the manifest there).
    expect(existsSync(join(local, 'README.md'))).toBe(false);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('README.md');
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('docs/a.md');
  });

  it('after the removal is applied, the push does not write the manifest back (acceptance 1+2)', async () => {
    await setup();
    const { root } = await seedRootPage();

    // The removal belongs to the #425 mechanism, not step 6 (green on main already; pins the
    // division of labour this change keeps).
    await removeRootPageViaSweep(root.id);

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    expect(existsSync(join(local, 'README.md'))).toBe(false);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('README.md');
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('docs/a.md');
  });

  it('a later repo-wins sync does not re-import the removed page (acceptance 3)', async () => {
    await setup();
    const { root } = await seedRootPage();
    await removeRootPageViaSweep(root.id);
    await pushMemoryToGit(memoryId);

    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } });
    const synced = await syncGraphFromGithub(memory as MemoryWithOrg);

    // Red on main: the manifest the push wrote at the slug loc blocks the whole sync ("Git root
    // README slug is occupied by an API node"). With the fix the sync runs, imports nothing at
    // the slug loc, and the file stays gone.
    expect(synced.error).toBeUndefined();
    expect(await db.node.findFirst({ where: { memoryId, loc: slugLoc, deletedAt: null } })).toBeNull();
    expect(existsSync(join(local, 'README.md'))).toBe(false);
  });

  it('a live root page keeps its README.md untouched (acceptance 4 control)', async () => {
    await setup();
    const { root } = await seedRootPage();

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    const text = readFileSync(join(local, 'README.md'), 'utf-8');
    expect(text).toContain(`id: ${root.id}`);
    expect(text).not.toContain(`urn: ${URN()}`);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('README.md');

    // A second push of the unchanged memory leaves the root page byte-identical.
    const again = await pushMemoryToGit(memoryId);
    expect(again.error).toBeUndefined();
    expect(readFileSync(join(local, 'README.md'), 'utf-8')).toBe(text);
  });

  it('a memory that never had a root page still gets the manifest on a repo with no README.md (acceptance 5 control)', async () => {
    await setup();
    const other = await makeNode('docs:a');
    writeFrontmatterNode(nodeFilePath(local, 'docs:a', URN()), { id: other.id, name: 'a' }, 'body');
    commitFixtures(['docs/a.md']);

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    expect(readFileSync(join(local, 'README.md'), 'utf-8')).toContain(`urn: ${URN()}`);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('README.md');
  });

  it('a soft-deleted non-root node does not suppress the manifest (the tombstone check is pinned to the root loc)', async () => {
    await setup();
    const other = await makeNode('docs:a');
    writeFrontmatterNode(nodeFilePath(local, 'docs:a', URN()), { id: other.id, name: 'a' }, 'body');
    commitFixtures(['docs/a.md']);
    // No live root page, and a tombstone that is NOT at the slug loc: only a deleted root
    // page suppresses the manifest, so this memory still gets one. Without the `loc: rootLoc`
    // filter the tombstone query matches any deleted node and this manifest vanishes
    // (mutant survived the whole focused suite at 8c4bbcf7 — blind P2, 2026-11-30).
    const gone = await makeNode('docs:b');
    await softDelete(gone.id);

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    expect(readFileSync(join(local, 'README.md'), 'utf-8')).toContain(`urn: ${URN()}`);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('README.md');
  });

  it("a same-loc tombstone in another memory does not suppress this memory's manifest (the tombstone check is pinned to one memory)", async () => {
    const { org } = await setup();
    const other = await makeNode('docs:a');
    writeFrontmatterNode(nodeFilePath(local, 'docs:a', URN()), { id: other.id, name: 'a' }, 'body');
    commitFixtures(['docs/a.md']);
    // A second memory holds a soft-deleted node AT this memory's slug loc: the tombstone
    // query reads one memory, so this push still writes its manifest. Without the
    // `memoryId` filter the query reaches across memories and the manifest vanishes
    // (mutant survived the whole focused suite at 8c4bbcf7 — blind P2, 2026-11-30).
    const second = await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: 'org5204:other5204', name: 'other5204', class: 'knowledge' },
    });
    const stranger = await createDbNode(db, { memoryId: second.id, loc: slugLoc });
    await softDelete(stranger.id);

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    expect(readFileSync(join(local, 'README.md'), 'utf-8')).toContain(`urn: ${URN()}`);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('README.md');
  });

  it('a README.md already on the write branch is never overwritten by the manifest (the kept existsSync guard)', async () => {
    await setup();
    const other = await makeNode('docs:a');
    writeFrontmatterNode(nodeFilePath(local, 'docs:a', URN()), { id: other.id, name: 'a' }, 'body');
    // The author's own front page sits on the WRITE branch (main); this memory has no root page.
    git(local, 'checkout', 'main');
    writeFileSync(join(local, 'README.md'), '# author front page\n', 'utf-8');
    git(local, 'add', 'docs/a.md', 'README.md');
    git(local, 'commit', '-m', 'fixtures');
    git(local, 'push', env.bare, 'main');

    const pushed = await pushMemoryToGit(memoryId);
    expect(pushed.error).toBeUndefined();
    expect(readFileSync(join(local, 'README.md'), 'utf-8')).toBe('# author front page\n');
  });
});
