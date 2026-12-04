import { gitMirrorSweepTick } from '../../jobs/sweepGitMirrorObligations.js';
import { takeAttemptSeq } from './mirrorObligations.js';
import { mirrorNodeMoveToGit } from './mirrorNodeMove.js';
import { syncGraphFromGithub } from './syncGraphFromGithub.js';
/** #3507: real Git file-transport export, with no GitHub/network dependency. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

// Track real unlinks: the bulk loop can otherwise delete a live child then rewrite it later, masking the destructive operation.
vi.mock('fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, rmSync: vi.fn(fs.rmSync) };
});

vi.mock('./githubApp.js', () => ({ getInstallationToken: vi.fn(async () => 'fixture-token'), toHttpsUrl: (source: string) => source }));

const SOURCE = 'https://github.com/synthetic/data3507.git';
const env = vi.hoisted(() => ({ root: '', bare: '' }));
vi.mock('../../../../shared/config.js', async (original) => ({
  ...(await original<typeof import('../../../../shared/config.js')>()),
  get GRAPHS_PATH() { return env.root; },
}));
vi.mock('./execGit.js', () => ({
  execGit: vi.fn(async (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => ({
    stdout: execFileSync('git', [
      '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
      '-c', `url.${env.bare}.insteadOf=https://github.com/synthetic/data3507.git`, ...args.map(a => a.replace('https://x-access-token:fixture-token@github.com/', 'https://github.com/')),
    ], { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    stderr: '',
  })),
}));
import { writeNodeToGit, writeNodeFile } from './writeNodeToGit.js';
import { readNodeFileId } from './nodeFrontmatter.js';
import { pushMemoryToGit } from './pushMemoryToGit.js';
import { disableMirrorWriteCapture } from '../../../../shared/test/disableMirrorWriteCapture.js';
disableMirrorWriteCapture(); // #5469: these suites seed their own obligation rows

const IDENT = { GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENT }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let memoryId: string;
beforeEach(async () => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  env.root = mkdtempSync(join(tmpdir(), 'hadron-3507-'));
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-3507-bare-'));
  const seed = mkdtempSync(join(tmpdir(), 'hadron-3507-seed-'));
  try {
    git(env.bare, 'init', '--bare', '-b', 'main');
    git(seed, 'init', '-b', 'main');
    writeFileSync(join(seed, '.gitkeep'), '');
    git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'seed');
    git(seed, 'push', env.bare, 'main');
  } finally { rmSync(seed, { recursive: true, force: true }); }
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Export fixture', urn: 'data3507-org', githubInstallationId: 123 } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, name: 'Export', urn: 'data3507-org:fixture', class: 'knowledge', source: SOURCE, readBranch: 'main', writeBranch: 'main' } });
  memoryId = memory.id;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(env.root, { recursive: true, force: true });
  rmSync(env.bare, { recursive: true, force: true });
});


const parent = async () => db.node.create({ data: { id: generateId(), memoryId, loc: 'a', name: 'a', content: 'parent' } });
const checkout = () => join(env.root, 'data3507-org', 'fixture');
const legacyPath = () => join(checkout(), 'a', 'README.md');
const incremental = (node: Awaited<ReturnType<typeof parent>>) => writeNodeToGit({ ...node, tags: [], outgoingEdges: [] }, 'synthetic/data3507', null, memoryId);
const mirror = (node: Awaited<ReturnType<typeof parent>>) => writeNodeFile(checkout(), { ...node, tags: [], outgoingEdges: [] }, undefined, false);

for (const route of ['incremental', 'bulk'] as const) {
  it(`${route}: preserves a live a:README file when writing a`, async () => {
    const a = await parent();
    const child = await db.node.create({ data: { id: generateId(), memoryId, loc: 'a:README', name: 'child', content: 'live child' } });
    // Both nodes are mirrored before the parent is written again.
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    // Re-mirror the child even on broken main, then observe the parent update.
    mirror(child);
    const before = readFileSync(legacyPath(), 'utf8');
    vi.mocked(rmSync).mockClear();
    if (route === 'bulk') {
      expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
      expect(git(env.bare, 'show', 'refs/heads/main:a/README.md')).toBe(before.trim());
    } else await incremental(a);
    expect(existsSync(legacyPath())).toBe(true);
    expect(readFileSync(legacyPath(), 'utf8')).toBe(before);
    expect(readNodeFileId(legacyPath())).toBe(child.id);
    expect(rmSync).not.toHaveBeenCalledWith(legacyPath(), { force: true });
  });

  for (const ownership of ['own', 'missing-id', 'malformed'] as const) {
    it(`${route}: removes ${ownership} legacy README when no live child owns the loc`, async () => {
      const a = await parent();
      expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
      mkdirSync(join(checkout(), 'a'), { recursive: true });
      const body = ownership === 'own' ? `---\nid: ${a.id}\n---\nlegacy\n`
        : ownership === 'missing-id' ? '---\nname: human\n---\nhand-authored\n' : '---\nid: [broken\n---\nunknown\n';
      writeFileSync(legacyPath(), body);
      if (route === 'bulk') expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
      else await incremental(a);
      expect(existsSync(legacyPath())).toBe(false);
    });
  }
}

// Xan control ruling / Rico P2: preserving a stale legacy parent can roll back the live row on repo-wins sync.
for (const route of ['incremental', 'bulk'] as const) {
 for (const ownership of ['missing-id', 'foreign-id'] as const) {
  it(`${route}: sync after writing keeps the edited row over a stale ${ownership} legacy README`, async () => {
   let foreignId: string | undefined;
   if (ownership === 'foreign-id') {
    const own = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    const foreign = await db.memory.create({ data: { organizationId: own.organizationId, name: 'Foreign', urn: 'data3507-org:foreign', class: 'knowledge' } });
    const child = await db.node.create({ data: { memoryId: foreign.id, loc: 'server:README', name: 'Foreign child', content: 'foreign' } });
    foreignId = child.id;
   }
   const seed = mkdtempSync(join(tmpdir(), 'hadron-3507-roundtrip-'));
   try {
    git(seed, 'clone', env.bare, '.');
    mkdirSync(join(seed, 'server'), { recursive: true });
    writeFileSync(join(seed, 'README.md'), `---\nid: ${generateId()}\nname: Root\n---\nroot\n`);
    writeFileSync(join(seed, 'server', 'README.md'), `---\n${foreignId ? 'id: ' + foreignId + '\n' : ''}name: Server\n---\nstale repo text\n`);
    git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'legacy parent'); git(seed, 'push', 'origin', 'main');
   } finally { rmSync(seed, { recursive: true, force: true }); }
   const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } });
   expect((await syncGraphFromGithub(memory)).error).toBeUndefined();
   const row = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'server' } });
   const edited = await db.node.update({ where: { id: row.id }, data: { content: 'edited in hadron' } });
   if (route === 'bulk') expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
   else await incremental(edited);
   expect((await syncGraphFromGithub(memory)).error).toBeUndefined();
   expect((await db.node.findUniqueOrThrow({ where: { id: row.id } })).content?.trim()).toBe('edited in hadron');
   expect(existsSync(join(checkout(), 'server', 'README.md'))).toBe(false);
   if (foreignId) expect((await db.node.findUniqueOrThrow({ where: { id: foreignId } })).content).toBe('foreign');
  });
 }
 it(`${route}: a soft-deleted README child does not preserve a stale legacy file`, async () => {
  const a = await parent();
  await db.node.create({ data: { memoryId, loc: 'a:README', name: 'retired child', deletedAt: new Date() } });
  expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
  mkdirSync(join(checkout(), 'a'), { recursive: true });
  writeFileSync(legacyPath(), '---\nname: old\n---\nstale\n');
  if (route === 'bulk') expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
  else await incremental(a);
  expect(existsSync(legacyPath())).toBe(false);
 });
}

for (const route of ['move', 'retry'] as const) {
 it(`${route}: the shared writer carries same-memory live-child protection`, async () => {
  const a = await parent();
  const child = await db.node.create({ data: { memoryId, loc: 'a:README', name: 'child', content: 'live child' } });
  expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
  const before = readFileSync(legacyPath(), 'utf8');
  await db.node.update({ where: { id: a.id }, data: { content: 'updated by ' + route } });
  vi.mocked(rmSync).mockClear();
  if (route === 'move') await mirrorNodeMoveToGit(db, { srcMemoryId: memoryId, destMemoryId: memoryId, moved: [{ id: a.id, previousLoc: 'old-a' }] });
  else {
   await db.gitMirrorObligation.create({ data: { memoryId, nodeId: a.id, kind: 'WRITE', removeLoc: '', branch: 'main', state: 'FAILED', errorClass: 'PUSH_FAILED', attempts: 1, attemptSeq: await takeAttemptSeq(db), lastAttemptAt: new Date(Date.now() - 86400000) } });
   expect(await gitMirrorSweepTick(db)).toBe(1);
   expect(await db.gitMirrorObligation.count({ where: { memoryId, nodeId: a.id } })).toBe(0);
  }
  expect(readFileSync(join(checkout(), 'a.md'), 'utf8')).toContain('updated by ' + route);
  expect(git(env.bare, 'show', 'refs/heads/main:a.md')).toContain('updated by ' + route);
  expect(existsSync(legacyPath())).toBe(true);
  expect(readFileSync(legacyPath(), 'utf8')).toBe(before);
  expect(readNodeFileId(legacyPath())).toBe(child.id);
  expect(rmSync).not.toHaveBeenCalledWith(legacyPath(), { force: true });
 });
}

// #3517: real destination checkout / due WRITE route, not a mocked child lookup.
for (const route of ['move', 'retry'] as const) {
 for (const childState of ['none', 'foreign', 'deleted'] as const) {
  it(`3517 ${route} ${childState}: removes stale README only in the actual destination`, async () => {
   const destination = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
   const source = await db.memory.create({ data: {
    organizationId: destination.organizationId, name: 'Source', urn: 'data3507-org:source',
    class: 'knowledge', source: SOURCE, readBranch: 'main', writeBranch: 'main',
   } });
   const a = await db.node.create({ data: { memoryId: route === 'move' ? source.id : memoryId, loc: route === 'move' ? 'old-a' : 'a', name: 'parent', content: 'before' } });
   // Clone/export both real memories before seeding the stale destination file.
   expect((await pushMemoryToGit(source.id)).error).toBeUndefined();
   expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
   expect(existsSync(join(env.root, 'data3507-org', 'source', '.git'))).toBe(true);
   expect(existsSync(join(checkout(), '.git'))).toBe(true);
   const other = childState === 'none' ? null : await db.node.create({ data: {
    memoryId: childState === 'foreign' ? source.id : memoryId,
    loc: 'a:README', name: 'other child', content: 'untouched child',
    deletedAt: childState === 'deleted' ? new Date() : null,
   } });
   const otherBefore = other && await db.node.findUniqueOrThrow({ where: { id: other.id } });
   const content = `3517 updated ${route} ${childState}`;
   await db.node.update({ where: { id: a.id }, data: { memoryId, loc: 'a', content } });
   mkdirSync(join(checkout(), 'a'), { recursive: true });
   writeFileSync(legacyPath(), '---\nname: stale id-less\n---\nstale destination bytes\n');
   expect(existsSync(legacyPath())).toBe(true);
   if (route === 'move') {
    expect(source.id).not.toBe(memoryId);
    await mirrorNodeMoveToGit(db, { srcMemoryId: source.id, destMemoryId: memoryId, moved: [{ id: a.id, previousLoc: 'old-a' }] });
   } else {
    await db.gitMirrorObligation.create({ data: {
     memoryId, nodeId: a.id, kind: 'WRITE', removeLoc: '', branch: 'main',
     state: 'FAILED', errorClass: 'PUSH_FAILED', attempts: 1,
     attemptSeq: await takeAttemptSeq(db), lastAttemptAt: new Date(Date.now() - 86400000),
    } });
    expect(await db.gitMirrorObligation.count({ where: { kind: 'REMOVE' } })).toBe(0);
    expect(await gitMirrorSweepTick(db)).toBe(1);
    expect(await db.gitMirrorObligation.count({ where: { memoryId, nodeId: a.id, kind: 'WRITE' } })).toBe(0);
   }
   expect(readFileSync(join(checkout(), 'a.md'), 'utf8')).toContain(content);
   expect(readNodeFileId(join(checkout(), 'a.md'))).toBe(a.id);
   expect(git(env.bare, 'show', 'refs/heads/main:a.md')).toContain(content);
   expect(existsSync(legacyPath())).toBe(false);
   expect(git(checkout(), 'ls-tree', '--name-only', 'HEAD', 'a/README.md')).toBe('');
   if (other) expect(await db.node.findUniqueOrThrow({ where: { id: other.id } })).toEqual(otherBefore);
  }, 30_000);
 }
}

it('3517 writer requires a typed decision but preserves JavaScript omission and arity', async () => {
 const a = await parent();
 const payload = { ...a, tags: [], outgoingEdges: [] };
 // Compile-only negative: this branch never executes.
 if (false) {
  // @ts-expect-error #3517: typed callers must explicitly decide live-child ownership.
  writeNodeFile(checkout(), payload, undefined);
 }
 expect(writeNodeFile.length).toBe(3);
 expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
 mkdirSync(join(checkout(), 'a'), { recursive: true });
 writeFileSync(legacyPath(), '---\nname: stale\n---\nlegacy\n');
 // Simulate an untyped JS caller: no new runtime refusal is introduced.
 const javascriptCall = writeNodeFile as unknown as (path: string, node: typeof payload) => boolean;
 expect(javascriptCall(checkout(), payload)).toBe(true);
 expect(existsSync(legacyPath())).toBe(false);
 expect(readNodeFileId(join(checkout(), 'a.md'))).toBe(a.id);
});
