/**
 * updateNodeProperties — shallow-merge a JSON patch into a node's structured
 * `properties` (#742), the plaintext analogue of updateNodeData. Covers the
 * merge semantics, node resolution by ID + URN, input validation, write-auth
 * gating, a revision snapshot on write, and — the one thing updateNodeData
 * doesn't do — schema-conformance enforcement on the MERGED result.
 *
 * The encrypted-memory cases live in resolvers.encryption.test.ts (which has the
 * session scaffolding): the merge reads/returns `properties` in the clear
 * (plaintext at rest), but — because the write routes through the session-gated
 * core — an encrypted memory still needs an active session (in-session merge
 * succeeds; no session throws SESSION_EXPIRED).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { PrismaClient } from '../../../../../generated/prisma/index.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { clearNodeWrittenLocalHandlers, registerNodeWrittenLocalHandler } from '../../../lib/events/nodeWritten.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

let org: { id: string };
let admin: { id: string };
let member: { id: string };
let memory: { id: string; urn: string };

function ctx(overrides: Partial<Context> = {}): Context {
  return { db, roles: ['ADMIN'], userId: admin.id, ...overrides };
}

function twoConnectionDb(): PrismaClient {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('connection_limit', '2');
  return new PrismaClient({ datasourceUrl: url.toString() });
}

async function makeNode(loc: string, properties: unknown | null, objectType?: string) {
  return db.node.create({
    data: { id: generateId(), memoryId: memory.id, loc, name: loc, properties: properties as never, ...(objectType ? { objectType } : {}) } as never,
  });
}

const call = (nodeRef: string, properties: unknown, c: Context = ctx()) =>
  (resolvers.Mutation as any).updateNodeProperties({}, { nodeRef, properties }, c);

const updateMemory = (input: Record<string, unknown>) => (resolvers.Mutation as any).updateMemory(null, input, ctx());

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'unp-org', urn: 'unp-org' } });
  admin = await db.user.create({ data: { githubId: 8901, githubUsername: 'unp-admin', roles: ['ADMIN'] } });
  member = await db.user.create({ data: { githubId: 8902, githubUsername: 'unp-member', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'unp-mem' }, ctx());
});

describe('updateNodeProperties — merge semantics', () => {
  it('merges new keys into existing properties, preserving untouched keys', async () => {
    const node = await makeNode('n1', { a: 1, b: 2 });
    const res = await call(node.id, { c: 3 });
    expect(res.properties).toEqual({ a: 1, b: 2, c: 3 });
  });

  it('the patch wins on key collision', async () => {
    const node = await makeNode('n2', { a: 1, b: 2 });
    const res = await call(node.id, { b: 99 });
    expect(res.properties).toEqual({ a: 1, b: 99 });
  });

  it('uses the patch verbatim when the node has no prior properties', async () => {
    const node = await makeNode('n3', null);
    const res = await call(node.id, { hello: 'world' });
    expect(res.properties).toEqual({ hello: 'world' });
  });

  it('replaces a nested value wholesale (shallow, not deep, merge)', async () => {
    const node = await makeNode('n4', { nested: { x: 1, y: 2 }, top: 'keep' });
    const res = await call(node.id, { nested: { z: 3 } });
    expect(res.properties).toEqual({ nested: { z: 3 }, top: 'keep' });
  });

  it('persists the merge (re-read returns merged properties)', async () => {
    const node = await makeNode('n5', { a: 1 });
    await call(node.id, { b: 2 });
    const reread = await db.node.findUnique({ where: { id: node.id } });
    expect(reread!.properties).toEqual({ a: 1, b: 2 });
  });

  it('concurrent merges of distinct keys do not lose each other (atomic under the advisory lock)', async () => {
    const node = await makeNode('conc', { base: 0 });
    // Both patch different keys concurrently; without per-node serialization one
    // would clobber the other (read-modify-write race). Both must survive.
    await Promise.all([call(node.id, { x: 1 }), call(node.id, { y: 2 })]);
    const reread = await db.node.findUnique({ where: { id: node.id } });
    expect(reread!.properties).toEqual({ base: 0, x: 1, y: 2 });
  });

  it('completes a burst on distinct nodes with a two-connection pool (#1279)', async () => {
    const nodes = await Promise.all(['pool-a', 'pool-b', 'pool-c'].map((loc) => makeNode(loc, { base: loc })));
    const limitedDb = twoConnectionDb();
    try {
      const results = await Promise.all(nodes.map((node, index) => call(node.id, { patched: index }, ctx({ db: limitedDb }))));
      for (const [index, result] of results.entries()) {
        expect(result.properties).toEqual({ base: nodes[index]!.loc, patched: index });
      }
    } finally {
      await limitedDb.$disconnect();
    }
  });

  it('dispatches effects after commit on the pooled client (#1279)', async () => {
    const node = await makeNode('effects', { before: true });
    await db.memory.update({ where: { id: memory.id }, data: { vectorIndexEnabled: true } });
    let observed: unknown;
    registerNodeWrittenLocalHandler('pool-regression', async (event) => {
      if (event.nodeId !== node.id) return;
      const committed = await db.node.findUniqueOrThrow({ where: { id: node.id } });
      observed = committed.properties;
    });
    const limitedDb = twoConnectionDb();
    try {
      await call(node.id, { after: true }, ctx({ db: limitedDb }));
      await vi.waitFor(() => expect(observed).toEqual({ before: true, after: true }));
      await vi.waitFor(async () => {
        const stamped = await db.node.findUniqueOrThrow({ where: { id: node.id } });
        expect(stamped.embeddingPendingAt).not.toBeNull();
        expect(await db.usageEvent.count({ where: { nodeId: node.id, type: 'write' } })).toBe(1);
      });
    } finally {
      clearNodeWrittenLocalHandlers();
      await limitedDb.$disconnect();
    }
  });

  it('leaves `data` untouched (properties and data are distinct columns)', async () => {
    const node = await db.node.create({
      data: { id: generateId(), memoryId: memory.id, loc: 'n5b', name: 'n5b', properties: { a: 1 } as never, data: { keep: true } as never },
    });
    const res = await call(node.id, { b: 2 });
    expect(res.properties).toEqual({ a: 1, b: 2 });
    expect(res.data).toEqual({ keep: true });
  });
});

describe('updateNodeProperties — per-host skill declarations under `exports` (#1227)', () => {
  const claude = { name: 'hadron-x', description: 'Use when X.', enable: true };
  const codex = { name: 'hadron-x', description: 'Use when X, in Codex.', enable: true };

  it('writing one host keeps the sibling host (was: silently deleted)', async () => {
    const node = await makeNode('exp1', { exports: { claudeSkill: claude }, other: 1 });
    const res = await call(node.id, { exports: { codexSkill: codex } });
    expect(res.properties).toEqual({ exports: { claudeSkill: claude, codexSkill: codex }, other: 1 });
  });

  it('a partial host patch flips one field and keeps the host\'s other fields', async () => {
    const node = await makeNode('exp2', { exports: { claudeSkill: claude, codexSkill: codex } });
    const res = await call(node.id, { exports: { claudeSkill: { enable: false } } });
    expect(res.properties).toEqual({ exports: { claudeSkill: { ...claude, enable: false }, codexSkill: codex } });
  });

  it('null removes one host and persists', async () => {
    const node = await makeNode('exp3', { exports: { claudeSkill: claude, codexSkill: codex } });
    await call(node.id, { exports: { codexSkill: null } });
    const reread = await db.node.findUnique({ where: { id: node.id } });
    expect(reread!.properties).toEqual({ exports: { claudeSkill: claude } });
  });

  it('a host literally named __proto__ is refused and the node is unchanged (#1278 review, #5733)', async () => {
    // The merge keeps a new `__proto__` host as data (exportsMerge.test.ts),
    // but Prisma's Json writer drops an own `__proto__` key, so it could never
    // be stored. Before #5733 the resolver dropped it silently; since #5733 the
    // node write core refuses it with JSON_KEY_RESERVED, naming the path, and
    // writes nothing: the sibling host survives untouched.
    const node = await makeNode('exp5', { exports: { claudeSkill: claude } });
    await expect(
      call(node.id, JSON.parse('{"exports": {"__proto__": {"name": "x-y", "description": "d"}}}')),
    ).rejects.toMatchObject({
      extensions: { code: 'JSON_KEY_RESERVED', path: 'properties.exports.__proto__' },
    });
    const reread = await db.node.findUnique({ where: { id: node.id } });
    expect(reread!.properties).toEqual({ exports: { claudeSkill: claude } });
    expect(Object.getPrototypeOf((reread!.properties as Record<string, unknown>).exports)).toBe(Object.prototype);
  });

  it('concurrent writes to DIFFERENT hosts both land (why the merge is server-side)', async () => {
    const node = await makeNode('exp4', { exports: { claudeSkill: claude } });
    await Promise.all([
      call(node.id, { exports: { codexSkill: codex } }),
      call(node.id, { exports: { claudeSkill: { enable: false } } }),
    ]);
    const reread = await db.node.findUnique({ where: { id: node.id } });
    expect(reread!.properties).toEqual({ exports: { claudeSkill: { ...claude, enable: false }, codexSkill: codex } });
  });
});

describe('updateNodeProperties — resolution + validation', () => {
  it('resolves the node by fully-qualified URN', async () => {
    const node = await makeNode('byurn', { a: 1 });
    const res = await call(`hrn:node:${memory.urn}:byurn`, { b: 2 });
    expect(res.properties).toEqual({ a: 1, b: 2 });
  });

  it('throws NODE_NOT_FOUND for an unknown node id', async () => {
    await expect(call(generateId(), { a: 1 })).rejects.toThrow(/not found/i);
  });

  it('rejects a non-object patch (array)', async () => {
    const node = await makeNode('n6', { a: 1 });
    await expect(call(node.id, [1, 2, 3])).rejects.toThrow(/must be a JSON object/i);
  });

  it('rejects a scalar patch', async () => {
    const node = await makeNode('n7', { a: 1 });
    await expect(call(node.id, 42)).rejects.toThrow(/must be a JSON object/i);
  });
});

describe('updateNodeProperties — auth + versioning', () => {
  it('a caller without write access is refused; properties unchanged', async () => {
    const node = await makeNode('n8', { a: 1 });
    await expect(call(node.id, { b: 2 }, ctx({ roles: ['READER'], userId: member.id }))).rejects.toThrow();
    const reread = await db.node.findUnique({ where: { id: node.id } });
    expect(reread!.properties).toEqual({ a: 1 });
  });

  it('records an explicit reason in the revision snapshot (revLabel)', async () => {
    const node = await makeNode('n9', { a: 1 });
    await (resolvers.Mutation as any).updateNodeProperties({}, { nodeRef: node.id, properties: { b: 2 }, reason: 'patch stage' }, ctx());
    const versions = await db.nodeRevision.findMany({ where: { nodeId: node.id } });
    expect(versions[0]!.revLabel).toBe('patch stage');
    expect(versions[0]!.editedBy).toBe(admin.id);
  });
});

describe('updateNodeProperties — schema conformance (the one thing updateNodeData does not do)', () => {
  const schema = { objectTypes: { competitor: { fields: { name: { type: 'text', required: true }, stage: { type: 'text' } } } } };

  it('accepts a conforming merge on a schema-governed collection', async () => {
    await updateMemory({ ref: memory.id, schema });
    const node = await makeNode('c1', { name: 'Letta', stage: 'seed' }, 'competitor');
    // A field-update merge that still satisfies the schema succeeds; `name` (not
    // in the patch) is preserved, so the required field survives the merge.
    const ok = await call(node.id, { stage: 'series-a' });
    expect(ok.properties).toEqual({ name: 'Letta', stage: 'series-a' });
  });

  it('rejects a merge that violates the schema (wrong type on the merged result)', async () => {
    await updateMemory({ ref: memory.id, schema: { objectTypes: { competitor: { fields: { name: { type: 'number', required: true } } } } } });
    const node = await makeNode('c2', { name: 42 }, 'competitor');
    // Merge a non-numeric name → violates the number type on the merged result.
    await expect(call(node.id, { name: 'not-a-number' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    // The rejected write left properties untouched.
    const reread = await db.node.findUnique({ where: { id: node.id } });
    expect(reread!.properties).toEqual({ name: 42 });
  });

  it('an unschema’d memory accepts any properties merge', async () => {
    const node = await makeNode('free', { a: 1 });
    const res = await call(node.id, { b: 2 });
    expect(res.properties).toEqual({ a: 1, b: 2 });
  });
});
