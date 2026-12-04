/**
 * #5478 item 4 (the rest of #5469, #430) — a `syncGraphFromGithub` import of a node leaves a WRITE obligation (the
 * trigger fires on the import's insert, whoever the writer is), and the sweep that then applies it pushes NO commit when
 * the database's serialization of the node equals the file already in the repo: the mirror skips a change-less write
 * through `git status --porcelain` (`withMirrorCheckout`, gitMirrorCheckout.ts), so an import does not echo itself back as
 * a commit.
 *
 * Same harness as nodeWriteMirror5469.test.ts: real git against a temp BARE remote, no network. `child_process.execFile`
 * is canned ONLY for syncGraphFromGithub's git leg (as nodeDeleteMirror425.test.ts does); `execFileSync` stays real.
 * The repo file is the one the mirror itself wrote, so "the file equals the serialization" holds by construction and the
 * pin fails only if the import or the mirror stops honouring it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const env = vi.hoisted(() => ({ root: '', bare: '' }));
const TOKEN = 'tok-5478-secret';
const SOURCE = 'https://github.com/acme/repo-5478.git';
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
vi.mock('./execGit.js', () => ({
  execGit: vi.fn(async (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
    const stdout = execFileSync('git', [
      '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
      '-c', `url.${env.bare}.insteadOf=${SOURCE}`,
      '-c', `url.${env.bare}.insteadOf=${SOURCE.replace('https://github.com/', `https://x-access-token:${TOKEN}@github.com/`)}`,
      ...args,
    ], { ...options, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { stdout, stderr: '' };
  }),
}));

import { gitMirrorSweepTick } from '../../jobs/sweepGitMirrorObligations.js';
import { memoryLocalPath } from './gitMirrorCheckout.js';
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENT } }).trim();

let memoryId: string;
let local: string;

async function setup() {
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-5478-bare-'));
  git(env.bare, 'init', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'hadron-5478-seed-'));
  git(seed, 'init', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-m', 'seed');
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'org5478', graphName: 'repo5478' });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 4243 } });
  // The sync reads the branch the mirror writes (the 425 resurrection pins' arrangement), so what the import sees is
  // exactly what the mirror pushed.
  await db.memory.update({ where: { id: graph.id }, data: { source: SOURCE, readBranch: 'hadron-updates' } });
  memoryId = graph.id;
  local = memoryLocalPath(org.urn, graph.urn);
  mkdirSync(dirname(local), { recursive: true });
  execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', `url.${env.bare}.insteadOf=${SOURCE}`, 'clone', SOURCE, local], { stdio: 'ignore' });
}

const makeNode = (loc: string, id = generateId()) => createDbNode(db, { id, loc, memoryId, name: loc || 'root' });
const rows = () => db.gitMirrorObligation.findMany({ where: { memoryId }, orderBy: [{ nodeId: 'asc' }] });
const NOW = () => new Date(Date.now() + 60_000);
const remoteHead = () => git(env.bare, 'rev-parse', 'hadron-updates');
const syncNow = async () => {
  const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } });
  return syncGraphFromGithub(memory as MemoryWithOrg);
};

beforeEach(async () => {
  env.root = mkdtempSync(join(tmpdir(), 'hadron-5478-'));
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

describe('#5478 item 4: a sync import owes a WRITE, and applying it commits nothing when the file already matches', () => {
  it('leaves a WRITE obligation for the imported node; the sweep pushes no commit and clears the row', async () => {
    await setup();
    await makeNode('');
    const node = await makeNode('docs:a');
    // The mirror writes both files to hadron-updates, exactly as a real write would.
    await gitMirrorSweepTick(db, NOW());
    expect(await rows()).toEqual([]);
    const published = remoteHead();
    const file = git(env.bare, 'show', 'hadron-updates:docs/a.md');

    // Lose the node from the database (below the writers, with its REMOVE debt), keep the repo file: the sync mints it back.
    await db.node.delete({ where: { id: node.id } });
    await db.gitMirrorObligation.deleteMany({ where: { memoryId } });
    expect(await db.node.findFirst({ where: { id: node.id } })).toBeNull();
    const result = await syncNow();
    expect(result.error).toBeUndefined();
    expect(await db.node.findFirst({ where: { id: node.id, deletedAt: null } })).not.toBeNull();

    // The import's insert fired the capture trigger.
    expect(await rows()).toEqual([
      expect.objectContaining({ nodeId: node.id, kind: 'WRITE', branch: 'hadron-updates', state: 'PENDING' }),
    ]);

    // Applying it changes nothing in the repo: no commit, the file byte for byte as it was, the debt cleared.
    await gitMirrorSweepTick(db, NOW());
    expect(await rows()).toEqual([]);
    expect(remoteHead()).toBe(published);
    expect(git(env.bare, 'show', 'hadron-updates:docs/a.md')).toBe(file);
  });
});
