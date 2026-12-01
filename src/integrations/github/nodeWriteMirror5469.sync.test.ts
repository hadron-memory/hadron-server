/**
 * #5478 item 4 (follow-up to #5469/#5471): the sync import footprint.
 *
 * A `syncGraphFromGithub` import of a node into a mirrored, unencrypted memory writes the node, so the WRITE-capture
 * trigger leaves a PENDING WRITE obligation for it. When the repo file already equals the node's serialization, the due
 * sweep tick must push NO commit (the mirror skips a no-change commit through `git status --porcelain`) and must clear
 * the row. Real git against a temp BARE remote, no network (the #425 / #5469 harness); only `execFile` is canned, for
 * the sync leg's git answers, exactly as nodeDeleteMirror425.test.ts does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { db } from '../db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph, writeFrontmatterNode } from '../../test/helpers.js';
import { generateId } from '../../lib/id.js';

const env = vi.hoisted(() => ({ root: '', bare: '' }));
const TOKEN = 'tok-5478-secret';
const SOURCE = 'https://github.com/acme/repo-5478.git';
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
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';
import { memoryLocalPath } from './gitMirrorCheckout.js';
import { writeNodeToGit } from './writeNodeToGit.js';

const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENT } }).trim();

let memoryId: string;
let local: string;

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

async function setup() {
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-5478-bare-'));
  git(env.bare, 'init', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'hadron-5478-seed-'));
  git(seed, 'init', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-m', 'seed');
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'org5478', graphName: 'repo5478' });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 4242 } });
  // The sync reads the write branch, so what it imports is exactly what the obligation will find on the remote.
  await db.memory.update({ where: { id: graph.id }, data: { source: SOURCE, readBranch: 'hadron-updates' } });
  memoryId = graph.id;
  local = memoryLocalPath(org.urn, graph.urn);
  mkdirSync(dirname(local), { recursive: true });
  execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', `url.${env.bare}.insteadOf=${SOURCE}`, 'clone', SOURCE, local], { stdio: 'ignore' });
}

const rows = () => db.gitMirrorObligation.findMany({ where: { memoryId } });
const headOf = (branch: string) => git(env.bare, 'rev-parse', branch);

describe('#5478 a sync import owes a WRITE; an equal repo file makes the sweep push nothing', () => {
  it('the import leaves one PENDING WRITE row, and the due sweep keeps the remote head and clears the row', async () => {
    await setup();
    // 1. Put the node's own serialization on the write branch: write it through the ordinary mirror (the canonical file),
    //    then drop the node and every row it left, so the later sync is an import of an unknown id.
    // The root and the node both go through the ordinary mirror writer, so both files are the canonical serialization.
    const root = await createDbNode(db, { id: generateId(), loc: '', memoryId, name: 'root', content: 'root' });
    await writeNodeToGit({ ...(await db.node.findUniqueOrThrow({ where: { id: root.id } })), outgoingEdges: [] }, '', null, memoryId);
    const id = generateId();
    const created = await createDbNode(db, { id, loc: 'docs:a', memoryId, name: 'a', content: 'body of a' });
    await writeNodeToGit({ ...(await db.node.findUniqueOrThrow({ where: { id: created.id } })), outgoingEdges: [] }, '', null, memoryId);
    const file = join(local, 'docs', 'a.md');
    const canonical = readFileSync(file, 'utf8');
    expect(git(env.bare, 'show', 'hadron-updates:docs/a.md')).toBe(canonical.trimEnd());
    await db.node.delete({ where: { id } });
    await db.gitMirrorObligation.deleteMany({ where: { memoryId } });
    expect(await rows()).toEqual([]);

    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'hadron-updates').split('\n').sort()).toEqual(['README.md', 'docs/a.md']);

    // 2. The sync imports the node from the file.
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } });
    const result = await syncGraphFromGithub(memory as MemoryWithOrg);
    expect(result.error).toBeUndefined();
    const imported = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'docs:a', deletedAt: null } });
    expect(imported.id).toBe(id);
    // 3. The import wrote the node, so the capture left a WRITE obligation for it.
    expect((await rows()).filter(r => r.nodeId === id)).toEqual([
      expect.objectContaining({ nodeId: id, kind: 'WRITE', branch: 'hadron-updates', state: 'PENDING' }),
    ]);
    // The repo file is exactly the node's serialization: the mirror has nothing to change.
    const before = headOf('hadron-updates');
    expect(readFileSync(file, 'utf8')).toBe(canonical);

    // 4. A due sweep tick pushes no commit and clears the row.
    await gitMirrorSweepTick(db, new Date(Date.now() + 60_000));
    expect(headOf('hadron-updates')).toBe(before);
    expect((await rows()).filter(r => r.nodeId === id)).toEqual([]);
  });
});
