/**
 * #5647 (cor:agt:040:05, Holger's rulings of 2026-11-27, section 3: "Yes, they should all be system.") — a boot-prompt
 * SOURCE or RULE is type `system` however it is created or written. #5453 retyped the rows that existed; this pins the
 * writes that come after it, on every surface that writes a node: GraphQL `createNode` / `updateNode`, MCP
 * `hadron_create_node`, and a Git sync (create and update) of a file that carries another type or none.
 *
 * Controls: a node outside the family (no role, the bare `prompt`, an ordinary role) keeps the type it was given, on the
 * same surfaces. The compiled role is not touched here: its own CHECK (`chk_nodes_compiled_boot_prompt_kind`) already
 * refuses any type but `system`, and only a compile writes it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';
import { mkdirSync } from 'fs';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, makeTmpDir, writeFrontmatterNode } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { syncGraphFromGithub, type MemoryWithOrg } from '../../../../../tools/gh/integrations/github/syncGraphFromGithub.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('child_process', () => ({
  execFile: vi.fn((...args: unknown[]) => {
    const argv = args[1] as string[];
    const cb = args[args.length - 1] as (...a: unknown[]) => void;
    if (typeof cb !== 'function') return;
    cb(null, { stdout: argv.includes('ls-remote') ? 'ref: refs/heads/main\tHEAD\n' : argv.includes('rev-list') ? '0\n' : '', stderr: '' });
  }),
}));
vi.mock('../../../../../tools/gh/integrations/github/githubApp.js', () => ({
  getInstallationToken: vi.fn(async () => 'fake-token'),
  toHttpsUrl: vi.fn((source: string) => source),
}));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let mockSources: string;
let cleanup: () => void;
vi.mock('../../../../../shared/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../shared/config.js')>()),
  get GRAPHS_PATH() { return mockSources; },
}));

const M = resolvers.Mutation as any;
/** The source and rule roles, today's and the legacy spellings #5453 still recognises as the family. */
const FAMILY = ['prompt.boot.source', 'prompt.boot.rule', 'prompt.boot.rule.style', 'boot-prompt', 'boot-prompt-rule'];
/** Not boot-prompt parts: they keep the type they were given. */
const OUTSIDE = [null, 'prompt', 'prompt.bootleg', 'guide'];

let orgId: string;
let adminId: string;
let memoryId: string;
let memoryUrn: string;
const ctx = () => ({ db, userId: adminId, roles: ['ADMIN'], clientId: `user:${adminId}` }) as unknown as Context;
const stored = (loc: string) => db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc, memoryId } } });
const slug = (role: string | null) => (role ?? 'none').replace(/[^a-z]/g, '');

beforeEach(async () => {
  ({ dir: mockSources, cleanup } = makeTmpDir());
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'test-org', graphName: 'test/repo' });
  orgId = org.id;
  memoryId = graph.id;
  memoryUrn = graph.urn;
  await db.memory.update({ where: { id: graph.id }, data: { readBranch: 'main' } });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 12345 } });
  adminId = (await db.user.create({ data: { id: generateId(), githubId: 564701, githubUsername: 'bp5647-admin', handle: 'bp5647-admin', roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  mkdirSync(repo(), { recursive: true });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('#5647 GraphQL createNode: a source or rule is created as system', () => {
  it('another type, or none, becomes system for every source and rule role', async () => {
    for (const role of FAMILY) {
      for (const nodeType of ['info', 'reference', undefined]) {
        const loc = `c:${slug(role)}:${nodeType ?? 'none'}`;
        const created = await M.createNode(null, { input: { memoryRef: memoryId, loc, name: loc, content: 'x', role, ...(nodeType ? { nodeType } : {}) } }, ctx());
        expect([role, nodeType, created.nodeType]).toEqual([role, nodeType, 'system']);
        expect((await stored(loc)).nodeType).toBe('system');
      }
    }
  });
  it('control: a node outside the family keeps the type it was given', async () => {
    for (const role of OUTSIDE) {
      const loc = `o:${slug(role)}`;
      await M.createNode(null, { input: { memoryRef: memoryId, loc, name: loc, content: 'x', nodeType: 'reference', ...(role ? { role } : {}) } }, ctx());
      expect([role, (await stored(loc)).nodeType]).toEqual([role, 'reference']);
    }
  });
});

describe('#5647 GraphQL updateNode: a later write keeps it system', () => {
  it('a write that names another type leaves a source system', async () => {
    await M.createNode(null, { input: { memoryRef: memoryId, loc: 'u:src', name: 'S', content: 'x', role: 'prompt.boot.source', nodeType: 'system' } }, ctx());
    await M.updateNode(null, { input: { memoryRef: memoryId, loc: 'u:src', nodeType: 'info', content: 'y' } }, ctx());
    expect(await stored('u:src')).toMatchObject({ nodeType: 'system', content: 'y' });
    // A type the row never took is not a change: the revision records the content only (#5884 blind question).
    const { id } = await stored('u:src');
    expect((await db.nodeRevision.findMany({ where: { nodeId: id } })).map((r) => r.changes)).toEqual([['content']]);
    // And a write that names only another type changes nothing, so it records no revision at all.
    await M.updateNode(null, { input: { memoryRef: memoryId, loc: 'u:src', nodeType: 'reference' } }, ctx());
    expect(await db.nodeRevision.count({ where: { nodeId: id } })).toBe(1);
    expect((await stored('u:src')).nodeType).toBe('system');
  });
  it('a write that gives an ordinary node a rule role makes it system', async () => {
    await M.createNode(null, { input: { memoryRef: memoryId, loc: 'u:plain', name: 'P', content: 'x', nodeType: 'info' } }, ctx());
    await M.updateNode(null, { input: { memoryRef: memoryId, loc: 'u:plain', role: 'prompt.boot.rule' } }, ctx());
    expect(await stored('u:plain')).toMatchObject({ role: 'prompt.boot.rule', nodeType: 'system' });
    // The revision records the type change the role made, not only the role (#5884 local and blind delta P2).
    const { id } = await stored('u:plain');
    expect((await db.nodeRevision.findMany({ where: { nodeId: id } })).map((r) => [...r.changes].sort())).toEqual([['nodeType', 'role']]);
  });
  it('a create that revives a deleted ordinary node with a rule role records the type change (the second diff site)', async () => {
    await M.createNode(null, { input: { memoryRef: memoryId, loc: 'u:revive', name: 'R', content: 'x', nodeType: 'info' } }, ctx());
    const { id } = await stored('u:revive');
    await db.node.update({ where: { id }, data: { deletedAt: new Date(), deletedBy: adminId } });
    await M.createNode(null, { input: { memoryRef: memoryId, loc: 'u:revive', name: 'R', content: 'x', role: 'prompt.boot.rule' } }, ctx());
    expect(await stored('u:revive')).toMatchObject({ id, role: 'prompt.boot.rule', nodeType: 'system', deletedAt: null });
    const changes = (await db.nodeRevision.findMany({ where: { nodeId: id }, orderBy: { createdAt: 'desc' } }))[0]?.changes ?? [];
    expect(changes).toEqual(expect.arrayContaining(['nodeType', 'role']));
  });
  it('control: an ordinary node takes the type a write names', async () => {
    await M.createNode(null, { input: { memoryRef: memoryId, loc: 'u:ord', name: 'O', content: 'x', role: 'prompt', nodeType: 'info' } }, ctx());
    await M.updateNode(null, { input: { memoryRef: memoryId, loc: 'u:ord', nodeType: 'reference' } }, ctx());
    expect((await stored('u:ord')).nodeType).toBe('reference');
  });
});

describe('#5647 MCP hadron_create_node: a source or rule is created as system', () => {
  it('another type becomes system; an ordinary node keeps its type', async () => {
    const srv = createTestableMcpServer({ userId: adminId, roles: ['ADMIN'], clientId: `user:${adminId}` });
    await srv.callToolText('hadron_create_node', { urn: `hrn:node:${memoryUrn}:m:rule`, name: 'R', content: 'x', nodeType: 'info', role: 'prompt.boot.rule' });
    await srv.callToolText('hadron_create_node', { urn: `hrn:node:${memoryUrn}:m:src`, name: 'S', content: 'x', role: 'prompt.boot.source' });
    await srv.callToolText('hadron_create_node', { urn: `hrn:node:${memoryUrn}:m:plain`, name: 'P', content: 'x', nodeType: 'reference', role: 'guide' });
    expect((await stored('m:rule')).nodeType).toBe('system');
    expect((await stored('m:src')).nodeType).toBe('system');
    expect((await stored('m:plain')).nodeType).toBe('reference');
  });
});

function repo() { return join(mockSources, 'test-org', 'test/repo'); }
const graphOf = (): MemoryWithOrg => ({
  id: memoryId, organizationId: orgId, urn: 'test-org:test/repo', name: 'test/repo',
  source: 'git@github.com:test/repo.git', readBranch: 'main', writeBranch: null,
  organization: { id: orgId, name: 'Test Org', urn: 'test-org', githubInstallationId: 12345 },
}) as unknown as MemoryWithOrg;
const sync = async () => expect((await syncGraphFromGithub(graphOf())).error).toBeUndefined();
// NodeMeta does not declare `type`; a mirrored file carries it (loadNodeFromFs reads it into nodeType).
const writeFile = (name: string, meta: Record<string, unknown>, body: string) => writeFrontmatterNode(join(repo(), name), meta as never, body);

describe('#5647 Git sync: a file that carries another type leaves a source or rule system', () => {
  it('a new file creates the node as system', async () => {
    writeFile('src.md', { name: 'Src', type: 'info', role: 'prompt.boot.source' }, 'body');
    writeFile('rule.md', { name: 'Rule', role: 'prompt.boot.rule' }, 'body');
    await sync();
    expect((await stored('src')).nodeType).toBe('system');
    expect((await stored('rule')).nodeType).toBe('system');
  });
  it('a sync of an existing source whose file names another type leaves it system, and records no type change', async () => {
    writeFile('src.md', { name: 'Src', type: 'system', role: 'prompt.boot.source' }, 'body');
    await sync();
    const { id } = await stored('src');
    // The body changes too, so a sync that skipped the file would fail here (#5884 blind P3).
    writeFile('src.md', { id, name: 'Src', type: 'reference', role: 'prompt.boot.source' }, 'edited body');
    await sync();
    expect(await stored('src')).toMatchObject({ nodeType: 'system', content: expect.stringContaining('edited body') });
    // A type the row never took is not a change: the one revision the sync writes records the body, not the type.
    const revs = await db.nodeRevision.findMany({ where: { nodeId: id } });
    expect(revs).toHaveLength(1);
    expect(revs[0].changes).toContain('content');
    expect(revs[0].changes).not.toContain('nodeType');
  });
  it('a file that names the retired compiled type is skipped and reported before the type rule, and its row kept', async () => {
    writeFile('src.md', { name: 'Src', type: 'system', role: 'prompt.boot.source' }, 'body');
    await sync();
    const { id } = await stored('src');
    writeFile('src.md', { id, name: 'Src', type: 'compiled-boot-prompt', role: 'prompt.boot.source' }, 'edited body');
    await sync();
    expect(await stored('src')).toMatchObject({ id, nodeType: 'system', content: expect.not.stringContaining('edited') });
    const report = JSON.parse((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).lastSyncReport ?? '{"entries":[]}');
    expect(report.entries).toContainEqual(expect.objectContaining({ loc: 'src', code: 'PROTECTED_BOOT_PROMPT' }));
  });
  it('a sync that gives an ordinary node a rule role makes it system', async () => {
    writeFile('plain.md', { name: 'Plain', type: 'reference' }, 'body');
    await sync();
    const { id } = await stored('plain');
    writeFile('plain.md', { id, name: 'Plain', type: 'reference', role: 'prompt.boot.rule' }, 'body');
    await sync();
    expect(await stored('plain')).toMatchObject({ role: 'prompt.boot.rule', nodeType: 'system' });
  });
  it('control: an ordinary file keeps its type', async () => {
    writeFile('ord.md', { name: 'Ord', type: 'reference', role: 'prompt' }, 'body');
    await sync();
    expect((await stored('ord')).nodeType).toBe('reference');
  });
});
