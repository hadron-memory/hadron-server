/**
 * #2043 (S6, cor:agt:040:05/:11) — the compiled-node write guard. A compiled node is written only by a
 * compile (withCompileWrite).
 *
 * This file also held the worker-session boot-prompt refusal ("guard B": a worker session never edits a boot
 * prompt). #5453 Ask 5 removed that refusal on every door (Holger, 2026-11-27, decision record
 * hrn:node:hadronmemory.com:hadron-dev-team-shared:decisions:2026-11-27-holger-rulings-to-bo-system-nodes-and-roles,
 * section 4b). Its tests are kept, each restated to the new rule: what was refused to a worker session is now
 * written wherever the session's holder may write the memory (here: an organisation ADMIN in its own memory).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { BOOT_PROMPT_COMPILED_ROLE, BOOT_PROMPT_NODE_TYPE, withCompileWrite } from '../../../lib/bootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

// Pierces the fail-fast merge preflights so a test can reach the in-transaction recheck.
const preflight = vi.hoisted(() => ({ off: false }));
vi.mock('../../../lib/bootPrompt.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/bootPrompt.js')>();
  return {
    ...real,
    assertNoBootPromptMergeCollisions: (...a: Parameters<typeof real.assertNoBootPromptMergeCollisions>) => (preflight.off ? Promise.resolve() : real.assertNoBootPromptMergeCollisions(...a)),
  };
});

let admin: { id: string };
let orgId: string;
let memory: { id: string; urn: string };
let workerId: string;
const asWorker = <T>(fn: () => Promise<T>) => runAsActor({ workerId, agentId: null }, fn);
const ctx = (): Context => ({ db, userId: admin.id, roles: [] });
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) {
    return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message;
  }
};
const source = (loc = 'boot:source') => db.node.create({
  data: { id: generateId(), memoryId: memory.id, loc, name: 'Source', content: 'You are {{worker.name}}.', role: 'boot-prompt' },
});
const compiled = () => withCompileWrite(() => db.node.create({
  data: { id: generateId(), memoryId: memory.id, loc: 'boot:compiled', name: 'Compiled', content: 'You are Basil.', role: BOOT_PROMPT_COMPILED_ROLE, nodeType: BOOT_PROMPT_NODE_TYPE },
}));
const snapshot = async (id: string) => ({
  node: await db.node.findUniqueOrThrow({ where: { id } }),
  revisions: await db.nodeRevision.findMany({ where: { nodeId: id }, orderBy: { id: 'asc' } }),
});

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Boot Org', urn: 'boot.example' } });
  orgId = org.id;
  admin = await db.user.create({ data: { githubId: 204301, githubUsername: 'boot-admin', handle: 'boot-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'boot-memory' }, ctx());
  const app = await db.app.create({ data: { id: generateId(), name: 'Boot App', urn: 'boot.example:app', organizationId: org.id } });
  const agent = await db.agent.create({ data: { id: generateId(), name: 'Boot agent', urn: 'boot.example:agent', organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Iris', slug: 'iris' } })).id;
});

describe('guard A: a generic write never touches a compiled node (#2043)', () => {
  it.each([
    ['updateNode', (id: string) => resolvers.Mutation.updateNode(null, { input: { ref: id, content: 'edited' } }, ctx())],
    ['updateNode role strip', (id: string) => resolvers.Mutation.updateNode(null, { input: { ref: id, role: 'notes' } }, ctx())],
    ['updateNode marker strip', (id: string) => resolvers.Mutation.updateNode(null, { input: { ref: id, nodeType: 'info' } }, ctx())],
    ['deleteNode', (id: string) => resolvers.Mutation.deleteNode(null, { nodeRef: id }, ctx())],
    ['moveNode', (id: string) => resolvers.Mutation.moveNode(null, { sourceRef: id, targetUrn: `hrn:node:${memory.urn}:elsewhere:compiled` }, ctx())],
  ])('%s is refused and changes nothing', async (_name, op) => {
    const c = await compiled();
    const before = await snapshot(c.id);
    expect(await codeOf(op(c.id))).toBe('BOOT_PROMPT_COMPILED_WRITE');
    expect(await snapshot(c.id)).toEqual(before);
  });

  it('mergeNodes is refused with the compiled node as source or as target', async () => {
    const c = await compiled();
    const s = await source('boot:other');
    for (const input of [{ source: c.id, target: s.id }, { source: s.id, target: c.id }]) {
      expect(await codeOf(resolvers.Mutation.mergeNodes(null, { input }, ctx()))).toBe('BOOT_PROMPT_COMPILED_WRITE');
    }
  });

  it('a generic create of a compiled node is refused', async () => {
    expect(await codeOf(resolvers.Mutation.createNode(null, {
      input: { memoryRef: memory.id, loc: 'x:1', name: 'X', role: BOOT_PROMPT_COMPILED_ROLE, nodeType: BOOT_PROMPT_NODE_TYPE },
    }, ctx()))).toBe('BOOT_PROMPT_COMPILED_WRITE');
    expect(await db.node.count({ where: { memoryId: memory.id, loc: 'x:1' } })).toBe(0);
  });

  it('restoreNodeRevision of a compiled node is refused', async () => {
    const c = await compiled();
    await withCompileWrite(() => resolvers.Mutation.updateNode(null, { input: { ref: c.id, content: 'second compile' } }, ctx()));
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: c.id } });
    expect(await codeOf(resolvers.Mutation.restoreNodeRevision(null, { nodeRevRef: rev.id }, ctx()))).toBe('BOOT_PROMPT_COMPILED_WRITE');
  });

  it('the compile seam writes and revises a compiled node', async () => {
    const c = await compiled();
    await withCompileWrite(() => resolvers.Mutation.updateNode(null, { input: { ref: c.id, content: 'recompiled' } }, ctx()));
    expect((await db.node.findUniqueOrThrow({ where: { id: c.id } })).content).toBe('recompiled');
  });

  it('searchReplaceInNodes skips a compiled node and reports it', async () => {
    const c = await compiled();
    await resolvers.Mutation.searchReplaceInNodes(null, {
      input: { nodeRefs: [c.id], fields: ['content'], oldText: 'Basil', newText: 'Eve', dryRun: false },
    }, ctx());
    expect((await db.node.findUniqueOrThrow({ where: { id: c.id } })).content).toBe('You are Basil.');
  });

  it('MCP hadron_update_node and hadron_delete_node on a compiled node are refused', async () => {
    const c = await compiled();
    const mcp = createTestableMcpServer({ userId: admin.id, roles: [], clientId: `user:${admin.id}` });
    const urn = `hrn:node:${memory.urn}:boot:compiled`;
    const upd = await mcp.callToolText('hadron_update_node', { urn, content: 'edited' }).catch((e: Error) => e.message);
    expect(String(upd)).toContain('BOOT_PROMPT_COMPILED_WRITE');
    const del = await mcp.callToolText('hadron_delete_node', { urn }).catch((e: Error) => e.message);
    expect(String(del)).toContain('BOOT_PROMPT_COMPILED_WRITE');
    expect((await db.node.findUniqueOrThrow({ where: { id: c.id } })).deletedAt).toBeNull();
  });
});

describe('the DB backstop (#2043, replaced by #5453: the compiled mark is the role)', () => {
  it('a compiled node stays type system, and the retired node type is refused', async () => {
    const c = await compiled();
    await expect(db.node.update({ where: { id: c.id }, data: { nodeType: 'info' } })).rejects.toThrow(/chk_nodes_compiled_boot_prompt_kind/);
    await expect(db.node.update({ where: { id: c.id }, data: { nodeType: 'compiled-boot-prompt' } })).rejects.toThrow(/chk_nodes_compiled_boot_prompt_kind/);
  });

  it('a role strip is no longer something the database can see: the application guard is what refuses it', async () => {
    // Before #5453 the CHECK kept a family role on the compiled TYPE, so a raw role strip was refused. The role IS
    // the mark now: a row without it is simply not a compiled node, and no CHECK can tell that it used to be one.
    const c = await compiled();
    expect(await codeOf(resolvers.Mutation.updateNode(null, { input: { ref: c.id, role: 'notes' } }, ctx()))).toBe('BOOT_PROMPT_COMPILED_WRITE');
    await db.node.update({ where: { id: c.id }, data: { role: 'notes' } });
  });
});

describe('guard B is gone: a worker session writes a boot prompt source where its holder may (#5453 Ask 5; was #2043, cor:agt:040:11)', () => {
  it('update, role removal, reclassification, create and delete are admitted, each of them refused before #5453', async () => {
    const s = await source();
    const plain = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'n:1', name: 'Plain', content: 'p', role: 'notes' } });
    const admitted = (fn: () => Promise<unknown>) => asWorker(() => codeOf(fn()));
    expect(await admitted(() => resolvers.Mutation.updateNode(null, { input: { ref: s.id, content: 'edit' } }, ctx()))).toBe('NO_ERROR');
    expect((await db.node.findUniqueOrThrow({ where: { id: s.id } })).content).toBe('edit');
    expect(await admitted(() => resolvers.Mutation.updateNode(null, { input: { ref: s.id, role: 'notes' } }, ctx()))).toBe('NO_ERROR');
    expect((await db.node.findUniqueOrThrow({ where: { id: s.id } })).role).toBe('notes');
    expect(await admitted(() => resolvers.Mutation.updateNode(null, { input: { ref: plain.id, role: 'boot-prompt' } }, ctx()))).toBe('NO_ERROR');
    expect((await db.node.findUniqueOrThrow({ where: { id: plain.id } })).role).toBe('boot-prompt');
    expect(await admitted(() => resolvers.Mutation.createNode(null, { input: { memoryRef: memory.id, loc: 'b:2', name: 'B', role: 'boot-prompt' } }, ctx()))).toBe('NO_ERROR');
    expect(await db.node.count({ where: { memoryId: memory.id, loc: 'b:2', role: 'boot-prompt' } })).toBe(1);
    expect(await admitted(() => resolvers.Mutation.deleteNode(null, { nodeRef: plain.id }, ctx()))).toBe('NO_ERROR');
    expect((await db.node.findUniqueOrThrow({ where: { id: plain.id } })).deletedAt).not.toBeNull();
    expect(await db.nodeRevision.count({ where: { nodeId: s.id, editedByWorkerId: workerId } })).toBeGreaterThan(0);
    // controls, unchanged: the manager as themselves.
    expect(await codeOf(resolvers.Mutation.updateNode(null, { input: { ref: s.id, content: 'by the manager' } }, ctx()))).toBe('NO_ERROR');
  });

  it('a worker session replace-text reaches a boot-prompt source; cloneMemory and mergeMemories carry it', async () => {
    const s = await source();
    await asWorker(() => resolvers.Mutation.searchReplaceInNodes(null, {
      input: { nodeRefs: [s.id], fields: ['content'], oldText: 'You', newText: 'We', dryRun: false },
    }, ctx()));
    expect((await db.node.findUniqueOrThrow({ where: { id: s.id } })).content).toBe('We are {{worker.name}}.');
    const target = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'boot-target' }, ctx());
    const clone = await asWorker(() => resolvers.Mutation.cloneMemory(null, { ref: memory.id, targetUrn: `hrn:mem:${memory.urn}-clone` }, ctx())) as { id: string };
    expect(await db.node.count({ where: { memoryId: clone.id, loc: 'boot:source', role: 'boot-prompt' } })).toBe(1);
    expect(await asWorker(() => codeOf(resolvers.Mutation.mergeMemories(null, { input: { source: memory.id, target: target.id } }, ctx()))))
      .toBe('NO_ERROR');
    expect(await db.node.count({ where: { memoryId: target.id, loc: 'boot:source', deletedAt: null } })).toBe(1);
  });
});

describe('controls (#2043)', () => {
  it('boot-prompt is a plain role: any writer creates and edits a source', async () => {
    const s = await source();
    expect(await codeOf(resolvers.Mutation.updateNode(null, { input: { ref: s.id, content: 'edit' } }, ctx()))).toBe('NO_ERROR');
    expect(await codeOf(resolvers.Mutation.createNode(null, { input: { memoryRef: memory.id, loc: 'b:3', name: 'B3', role: 'boot-prompt.worker' } }, ctx()))).toBe('NO_ERROR');
  });

  it('cloneMemory by a non-session caller excludes the compiled node and carries the source', async () => {
    await source();
    await compiled();
    const clone = await resolvers.Mutation.cloneMemory(null, { ref: memory.id, targetUrn: `hrn:mem:${memory.urn}-copy` }, ctx());
    const locs = (await db.node.findMany({ where: { memoryId: clone.id }, select: { loc: true } })).map((n) => n.loc);
    expect(locs).toContain('boot:source');
    expect(locs).not.toContain('boot:compiled');
  });
});

describe('merge and MCP twins (#2043)', () => {
  it('an admin merge carries the source and not the compiled node (Elena rule A)', async () => {
    await source();
    const c = await compiled();
    const target = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'merge-target' }, ctx());
    await resolvers.Mutation.mergeMemories(null, { input: { source: memory.id, target: target.id } }, ctx());
    const locs = (await db.node.findMany({ where: { memoryId: target.id }, select: { loc: true } })).map((n) => n.loc);
    expect(locs).toContain('boot:source');
    expect(locs).not.toContain('boot:compiled');
    expect((await db.node.findUniqueOrThrow({ where: { id: c.id } })).memoryId).toBe(memory.id);
  });

  it('a worker session over MCP: create, update and delete of a boot prompt are admitted (#5453 Ask 5; refused before)', async () => {
    const s = await source();
    const mcp = createTestableMcpServer({ userId: admin.id, roles: [], clientId: `user:${admin.id}` });
    const urn = `hrn:node:${memory.urn}:boot:source`;
    const call = (tool: string, args: Record<string, unknown>) =>
      asWorker(() => mcp.callToolText(tool, args).catch((e: Error) => `ERROR ${e.message}`));
    expect(String(await call('hadron_update_node', { urn, content: 'edit' }))).not.toMatch(/ERROR|BOOT_PROMPT/);
    expect((await db.node.findUniqueOrThrow({ where: { id: s.id } })).content).toBe('edit');
    expect(String(await call('hadron_create_node', { urn: `hrn:node:${memory.urn}:boot:new`, name: 'New', role: 'boot-prompt' })))
      .not.toMatch(/ERROR|BOOT_PROMPT/);
    expect(await db.node.count({ where: { memoryId: memory.id, loc: 'boot:new', role: 'boot-prompt' } })).toBe(1);
    expect(String(await call('hadron_delete_node', { urn }))).not.toMatch(/ERROR|BOOT_PROMPT/);
    expect(await db.node.findFirst({ where: { id: s.id, deletedAt: null } })).toBeNull();
  });
});

describe('merge target collisions (#2043, Ruth P2)', () => {
  it('a merge cannot fold a source node onto a compiled target; a worker session folds onto a boot-prompt target like anyone (#5453 Ask 5)', async () => {
    const target = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'collide-target' }, ctx());
    const tCompiled = await withCompileWrite(() => db.node.create({ data: {
      id: generateId(), memoryId: target.id, loc: 'boot:compiled', name: 'TC', content: 'compiled', role: BOOT_PROMPT_COMPILED_ROLE, nodeType: BOOT_PROMPT_NODE_TYPE,
    } }));
    const tSource = await db.node.create({ data: { id: generateId(), memoryId: target.id, loc: 'boot:source', name: 'TS', content: 'target source', role: 'boot-prompt' } });
    await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'boot:compiled', name: 'S1', content: 'forged over compiled' } });
    const before = await snapshot(tCompiled.id);
    expect(await codeOf(resolvers.Mutation.mergeMemories(null, { input: { source: memory.id, target: target.id } }, ctx())))
      .toBe('BOOT_PROMPT_COMPILED_WRITE');
    expect(await snapshot(tCompiled.id)).toEqual(before);
    expect(await db.node.count({ where: { memoryId: memory.id, loc: 'boot:compiled' } })).toBe(1);
    // worker session: a plain source node colliding with a boot-prompt TARGET source. Refused before #5453; now the
    // fold is an ordinary write of the target's source, as it always was for a non-session caller.
    await db.node.deleteMany({ where: { memoryId: memory.id, loc: 'boot:compiled' } });
    await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'boot:source', name: 'S2', content: 'plain over boot' } });
    expect(await asWorker(() => codeOf(resolvers.Mutation.mergeMemories(null, { input: { source: memory.id, target: target.id } }, ctx()))))
      .toBe('NO_ERROR');
    expect((await db.node.findUniqueOrThrow({ where: { id: tSource.id } })).deletedAt).toBeNull();
    // The compiled target was never folded onto.
    // (A completed merge queues every target node for re-embedding, so the row is compared by what a write would change.)
    expect(await db.node.findUniqueOrThrow({ where: { id: tCompiled.id } })).toMatchObject({ content: 'compiled', role: BOOT_PROMPT_COMPILED_ROLE, revSeq: before.node.revSeq, deletedAt: null });
    expect(await db.nodeRevision.count({ where: { nodeId: tCompiled.id } })).toBe(0);
  });
});

describe('merge batches recheck under their locks (#2043, Jane/Cameron P2)', () => {
  it('with the preflight pierced, the fold batch still refuses a compiled target; a worker session folds onto and relocates a source (#5453 Ask 5)', async () => {
    preflight.off = true;
    try {
      const target = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'late-target' }, ctx());
      // fold: plain source onto a compiled target (refused), and onto a boot-prompt target under a worker session (admitted).
      const tCompiled = await withCompileWrite(() => db.node.create({ data: {
        id: generateId(), memoryId: target.id, loc: 'boot:compiled', name: 'TC', content: 'compiled', role: BOOT_PROMPT_COMPILED_ROLE, nodeType: BOOT_PROMPT_NODE_TYPE,
      } }));
      const tSource = await db.node.create({ data: { id: generateId(), memoryId: target.id, loc: 'boot:source', name: 'TS', content: 'target source', role: 'boot-prompt' } });
      await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'boot:compiled', name: 'S1', content: 'forged' } });
      const before = await snapshot(tCompiled.id);
      expect(await codeOf(resolvers.Mutation.mergeMemories(null, { input: { source: memory.id, target: target.id } }, ctx())))
        .toBe('BOOT_PROMPT_COMPILED_WRITE');
      expect(await snapshot(tCompiled.id)).toEqual(before);
      await db.node.deleteMany({ where: { memoryId: memory.id, loc: 'boot:compiled' } });
      await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'boot:source', name: 'S2', content: 'plain over boot' } });
      expect(await asWorker(() => codeOf(resolvers.Mutation.mergeMemories(null, { input: { source: memory.id, target: target.id } }, ctx()))))
        .toBe('NO_ERROR');
      expect((await db.node.findUniqueOrThrow({ where: { id: tSource.id } })).deletedAt).toBeNull();
      // (A completed merge queues every target node for re-embedding, so the row is compared by what a write would change.)
      expect(await db.node.findUniqueOrThrow({ where: { id: tCompiled.id } })).toMatchObject({ content: 'compiled', role: BOOT_PROMPT_COMPILED_ROLE, revSeq: before.node.revSeq, deletedAt: null });
      expect(await db.nodeRevision.count({ where: { nodeId: tCompiled.id } })).toBe(0);
      // relocate: a boot-prompt source with no counterpart is moved by a worker session's merge, like any other node.
      const again = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'late-source' }, ctx());
      const bp = await db.node.create({ data: { id: generateId(), memoryId: again.id, loc: 'boot:relocate', name: 'Source', content: 'You are {{worker.name}}.', role: 'boot-prompt' } });
      expect(await asWorker(() => codeOf(resolvers.Mutation.mergeMemories(null, { input: { source: again.id, target: target.id } }, ctx()))))
        .toBe('NO_ERROR');
      expect((await db.node.findUniqueOrThrow({ where: { id: bp.id } })).memoryId).toBe(target.id);
    } finally {
      preflight.off = false;
    }
  });
});

describe('subtree move (#2043, Jane P2-1)', () => {
  it('a worker session moves a boot-prompt source and its subtree (#5453 Ask 5; refused before), as the manager and ordinary nodes do', async () => {
    const s = await source();
    const child = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'boot:source:child', name: 'Child', content: 'c' } });
    const plain = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'n:move', name: 'Plain', content: 'p' } });
    const to = (loc: string) => `hrn:node:${memory.urn}:${loc}`;
    expect(await asWorker(() => codeOf(resolvers.Mutation.moveNode(null, { sourceRef: s.id, targetUrn: to('elsewhere:source') }, ctx()))))
      .toBe('NO_ERROR');
    expect((await db.node.findUniqueOrThrow({ where: { id: s.id } })).loc).toBe('elsewhere:source');
    expect((await db.node.findUniqueOrThrow({ where: { id: child.id } })).loc).toBe('elsewhere:source:child');
    expect(await asWorker(() => codeOf(resolvers.Mutation.moveNode(null, { sourceRef: plain.id, targetUrn: to('n:moved') }, ctx())))).toBe('NO_ERROR');
    expect(await codeOf(resolvers.Mutation.moveNode(null, { sourceRef: s.id, targetUrn: to('back:source') }, ctx()))).toBe('NO_ERROR');
  });
});

describe('the invariants file is copied verbatim into its migration (#2043)', () => {
  it('migration carries prisma/boot-prompt-invariants.sql and post-push includes it', () => {
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    const invariants = read('../../../../../../prisma/boot-prompt-invariants.sql');
    const dir = fileURLToPath(new URL('../../../../../../prisma/migrations/', import.meta.url));
    // #5453: the newest migration to carry it is the definition-node one (the 2043 migration holds the text of its time).
    const migration = readdirSync(dir).filter((d) => /_boot_prompt_compiled_check$|_definition_node_roles$/.test(d)).sort().at(-1)!;
    expect(read(`../../../../../../prisma/migrations/${migration}/migration.sql`)).toContain(invariants);
    expect(read('../../../../../../prisma/post-push.sql')).toContain('\\ir boot-prompt-invariants.sql');
  });
});
