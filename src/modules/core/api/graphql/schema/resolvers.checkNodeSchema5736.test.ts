/**
 * #5736 — `checkNodeSchema(nodeRef)`: one node checked against its memory's declared schema.
 *
 * Red on main for one reason each: neither the query nor the shared per-node verdict exists. Each pin also carries the
 * assertion that must hold once it does (acceptance 1-6 of the issue).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { validateMemoryNodes } from '../../../lib/memoryValidation.js';
import { judgeNodeSchema, checkNodeSchemaById } from '../../../lib/memoryValidation.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const server = new ApolloServer<Context>({ typeDefs, resolvers });

const SCHEMA = { objectTypes: { task: { fields: { title: { type: 'text', required: true } } } } };
const CHECK = `query($ref: ID!) { checkNodeSchema(nodeRef: $ref) { nodeId nodeLoc nodeUrn status violation notApplicableReason } }`;

let org: { id: string; urn: string };
let member: { id: string };
let stranger: { id: string };
let mem: { id: string; urn: string };

const userCtx = (userId: string): Context => ({ db, userId, roles: ['READER'] } as Context);

async function gql(ref: string, contextValue: Context) {
  const res = await server.executeOperation({ query: CHECK, variables: { ref } }, { contextValue });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as {
    data?: { checkNodeSchema: Record<string, unknown> | null } | null;
    errors?: Array<{ message: string; extensions?: Record<string, unknown> }>;
  };
}
const refusal = (r: Awaited<ReturnType<typeof gql>>) => JSON.stringify(r.errors?.map((e) => ({ message: e.message, code: e.extensions?.code })) ?? null);

const mkNode = (loc: string, data: Record<string, unknown> = {}, memoryId = mem.id) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'body', ...data } as never });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'cns', urn: `cns-${generateId().slice(-8)}` } });
  member = await db.user.create({ data: { id: generateId(), handle: `m-${generateId().slice(-8)}` } as never });
  stranger = await db.user.create({ data: { id: generateId(), handle: `s-${generateId().slice(-8)}` } as never });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: member.id, role: 'READER' } });
  mem = await db.memory.create({
    data: {
      id: generateId(), organizationId: org.id, urn: `${org.urn}:mem`, name: 'mem', class: 'knowledge',
      visibility: 'ORGANIZATION', schema: SCHEMA,
    } as never,
  });
});

describe('#5736 1. one node loaded', () => {
  it('reads one node: no node.findMany runs, and every node row read is the asked node', async () => {
    const a = await mkNode('a', { objectType: 'task', properties: { title: 't' } });
    await mkNode('b', { objectType: 'task', properties: {} });
    await mkNode('c', { objectType: 'task', properties: {} });
    const seen: unknown[] = [];
    const many = vi.spyOn(db.node, 'findMany');
    const first = vi.spyOn(db.node, 'findFirst');
    const unique = vi.spyOn(db.node, 'findUnique');
    try {
      const r = await gql(a.id, userCtx(member.id));
      expect(r.errors).toBeUndefined();
      expect(r.data?.checkNodeSchema).toMatchObject({ nodeId: a.id, status: 'CONFORMS' });
      for (const spy of [first, unique]) {
        for (const p of spy.mock.results) {
          const row = await p.value;
          if (row) seen.push(row);
        }
      }
      // Asserted BEFORE the spies are restored: mockRestore clears the call history, which would make this vacuous (blind P2, local F1).
      expect(many, 'no whole-memory node scan runs').not.toHaveBeenCalled();
    } finally {
      many.mockRestore(); first.mockRestore(); unique.mockRestore();
    }
    expect(seen.length).toBeGreaterThan(0);
    for (const row of seen as Array<{ id: string }>) expect(row.id).toBe(a.id);
  });
});

describe('#5736 2. the cap cannot lose it', () => {
  it('a violating node past validateMemory(limit: 1000) is still VIOLATES with its sentence', async () => {
    await db.node.createMany({
      data: Array.from({ length: 1001 }, (_, i) => ({
        id: generateId(), memoryId: mem.id, loc: `n${String(i).padStart(4, '0')}`, name: `n${i}`, content: 'b',
        objectType: 'task', properties: {},
      })) as never,
    });
    const capped = await resolvers.Query.validateMemory(null, { memoryRef: mem.id, limit: 1000 }, userCtx(member.id));
    expect(capped.totalFindings).toBe(1001);
    expect(capped.findings).toHaveLength(1000);
    const listed = new Set(capped.findings.map((f: { nodeId: string }) => f.nodeId));
    const all = await validateMemoryNodes(db, mem.id, 2000);
    const lost = all.findings.find((f) => !listed.has(f.nodeId));
    expect(lost).toBeDefined();
    const r = await gql(lost!.nodeId, userCtx(member.id));
    expect(r.data?.checkNodeSchema).toMatchObject({ nodeId: lost!.nodeId, status: 'VIOLATES', violation: lost!.detail, notApplicableReason: null });
  });
});

describe('#5736 3. a check that did not run is not conformance', () => {
  it('no memory schema: NOT_APPLICABLE / NO_MEMORY_SCHEMA, violation null', async () => {
    await db.memory.update({ where: { id: mem.id }, data: { schema: null as never } });
    const n = await mkNode('x', { objectType: 'task', properties: {} });
    const r = await gql(n.id, userCtx(member.id));
    expect(r.data?.checkNodeSchema).toMatchObject({ status: 'NOT_APPLICABLE', notApplicableReason: 'NO_MEMORY_SCHEMA', violation: null });
  });

  it('a schema with a null or blank objectType: NOT_APPLICABLE / NO_OBJECT_TYPE; both missing: NO_MEMORY_SCHEMA wins', async () => {
    const plain = await mkNode('plain', {});
    const blank = await mkNode('blank', { objectType: '  ' });
    for (const n of [plain, blank]) {
      const r = await gql(n.id, userCtx(member.id));
      expect(r.data?.checkNodeSchema).toMatchObject({ status: 'NOT_APPLICABLE', notApplicableReason: 'NO_OBJECT_TYPE', violation: null });
    }
    await db.memory.update({ where: { id: mem.id }, data: { schema: null as never } });
    const both = await gql(plain.id, userCtx(member.id));
    expect(both.data?.checkNodeSchema).toMatchObject({ status: 'NOT_APPLICABLE', notApplicableReason: 'NO_MEMORY_SCHEMA' });
  });

  it('control: a conforming object node is CONFORMS with no violation and no reason', async () => {
    const n = await mkNode('ok', { objectType: 'task', properties: { title: 'x' } });
    const r = await gql(n.id, userCtx(member.id));
    expect(r.data?.checkNodeSchema).toMatchObject({ status: 'CONFORMS', violation: null, notApplicableReason: null, nodeLoc: 'ok' });
    expect(typeof r.data?.checkNodeSchema?.nodeUrn).toBe('string');
  });

  it('an encrypted memory is checked, as validateMemory checks it', async () => {
    await db.memory.update({ where: { id: mem.id }, data: { isEncrypted: true } });
    const n = await mkNode('enc', { objectType: 'task', properties: {} });
    const r = await gql(n.id, userCtx(member.id));
    expect(r.data?.checkNodeSchema).toMatchObject({ status: 'VIOLATES' });
  });

  it('one verdict: judgeNodeSchema is what validateMemoryNodes records as its SCHEMA finding', async () => {
    const n = await mkNode('v', { objectType: 'task', properties: {} });
    const verdict = judgeNodeSchema(SCHEMA as never, 'task', {});
    expect(verdict.status).toBe('VIOLATES');
    const report = await validateMemoryNodes(db, mem.id);
    expect(report.findings.find((f) => f.nodeId === n.id && f.kind === 'SCHEMA')?.detail).toBe((verdict as { violation: string }).violation);
  });
});

describe('#5736 4. no existence oracle', () => {
  it('for a stranger an existing node answers as a missing ref and as a deleted node: the same serialized error', async () => {
    const live = await mkNode('live', { objectType: 'task', properties: {} });
    const dead = await mkNode('dead', { objectType: 'task', properties: {} });
    await db.node.update({ where: { id: dead.id }, data: { deletedAt: new Date() } });
    const ctx = userCtx(stranger.id);
    const existing = refusal(await gql(live.id, ctx));
    expect(existing).toContain('NODE_NOT_FOUND');
    expect(refusal(await gql(generateId(), ctx))).toBe(existing);
    expect(refusal(await gql(dead.id, ctx))).toBe(existing);
    // And for a reader a deleted node and a missing ref read the same.
    expect(refusal(await gql(dead.id, userCtx(member.id)))).toBe(existing);
  });
});

describe('#5736 5. the read gate is reused', () => {
  it('a member reader is served; a non-member and an App key with no access get the refusal of item 4', async () => {
    const n = await mkNode('g', { objectType: 'task', properties: { title: 't' } });
    expect((await gql(n.id, userCtx(member.id))).data?.checkNodeSchema).toMatchObject({ status: 'CONFORMS' });
    const refused = refusal(await gql(generateId(), userCtx(stranger.id)));
    expect(refusal(await gql(n.id, userCtx(stranger.id)))).toBe(refused);
    const otherOrg = await db.organization.create({ data: { id: generateId(), name: 'o2', urn: `o2-${generateId().slice(-8)}` } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: otherOrg.id, name: 'App', urn: `${otherOrg.urn}:app` } as never });
    const key = await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k' } });
    const keyCtx = { db, appId: app.id, appKeyId: key.id, roles: [], clientId: `app:${app.id}` } as unknown as Context;
    expect(refusal(await gql(n.id, keyCtx))).toBe(refused);
  });

  it('a branch-only grantee (a pure App key reading one branch) is refused as validateMemory refuses them the memory', async () => {
    const { insertGrantUnguarded, DB_NOW, raw } = await import('../../../../platform/lib/grants/grantFixtures3668.js');
    const { upsertPlatformActions } = await import('../../../../platform/lib/grants/actions.js');
    await upsertPlatformActions(db);
    const otherOrg = await db.organization.create({ data: { id: generateId(), name: 'o3', urn: `o3-${generateId().slice(-8)}` } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: otherOrg.id, name: 'App', urn: `${otherOrg.urn}:app` } as never });
    const key = await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k' } });
    await db.$executeRawUnsafe(`INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), key.id, member.id);
    await insertGrantUnguarded({ appId: app.id, userId: member.id } as never, {
      user_id: null, grantee_app_id: app.id, issuer_user_id: member.id, action: 'memory.read', action_values: { memory: mem.id, branch: 'docs' },
      activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: member.id,
    } as never);
    const inBranch = await mkNode('docs:api', { objectType: 'task', properties: {} });
    const keyCtx = { db, appId: app.id, appKeyId: key.id, roles: [], clientId: `app:${app.id}` } as unknown as Context;
    // Positive control: the same key DOES read the branch through a branch-aware read, so the grant fixture is effective.
    const point = await server.executeOperation({ query: 'query($r: ID!) { node(ref: $r) { id } }', variables: { r: inBranch.id } }, { contextValue: keyCtx });
    expect(point.body.kind === 'single' ? point.body.singleResult.data : null).toEqual({ node: { id: inBranch.id } });
    const refused = refusal(await gql(generateId(), keyCtx));
    expect(refused).toContain('NODE_NOT_FOUND');
    expect(refusal(await gql(inBranch.id, keyCtx))).toBe(refused);
  });

  it('a historical ambiguous URN with no readable claimant answers NODE_NOT_FOUND', async () => {
    const hiddenOrg = await db.organization.create({ data: { id: generateId(), name: 'hid', urn: `hid-${generateId().slice(-8)}` } });
    const hiddenMem = await db.memory.create({
      data: { id: generateId(), organizationId: hiddenOrg.id, urn: `${hiddenOrg.urn}:m`, name: 'h', class: 'knowledge', visibility: 'ORGANIZATION', schema: SCHEMA } as never,
    });
    const one = await mkNode('one', {}, hiddenMem.id);
    const two = await mkNode('two', {}, hiddenMem.id);
    const old = `${mem.urn}:shared-old`;
    await db.urnAlias.createMany({ data: [one.id, two.id].map((entityId) => ({
      urn: old, entityType: 'NODE' as const, entityId, reason: 'RENAME' as const, replacedByUrn: `${hiddenMem.urn}:one`,
    })) });
    const r = await gql(`hrn:node:${old}`, userCtx(stranger.id));
    expect(refusal(r)).toBe(refusal(await gql(generateId(), userCtx(stranger.id))));
    expect(refusal(r)).toContain('NODE_NOT_FOUND');
  });
});

describe('#5736 6. parity with validateMemory', () => {
  it('violation equals the SCHEMA finding detail of validateMemory for the node', async () => {
    const bad = await mkNode('bad', { objectType: 'task', properties: { title: 5, extra: 1 } });
    const bad2 = await mkNode('bad2', { objectType: 'task', properties: {} });
    const report = await resolvers.Query.validateMemory(null, { memoryRef: mem.id }, userCtx(member.id));
    for (const n of [bad, bad2]) {
      const finding = report.findings.find((f: { kind: string; nodeId: string }) => f.kind === 'SCHEMA' && f.nodeId === n.id);
      const r = await gql(n.id, userCtx(member.id));
      if (finding) expect(r.data?.checkNodeSchema?.violation).toBe(finding.detail);
      else expect(r.data?.checkNodeSchema?.status).toBe('CONFORMS');
    }
    expect(report.findings.some((f: { kind: string }) => f.kind === 'SCHEMA')).toBe(true);
  });
});

describe('#5736 the lib read refuses on its own', () => {
  it('checkNodeSchemaById answers null for a deleted node and for a refused gate, and runs the gate before judging', async () => {
    const live = await mkNode('lib-live', { objectType: 'task', properties: {} });
    const dead = await mkNode('lib-dead', { objectType: 'task', properties: {} });
    await db.node.update({ where: { id: dead.id }, data: { deletedAt: new Date() } });
    expect(await checkNodeSchemaById(db, dead.id, async () => true)).toBeNull();
    const gate = vi.fn(async () => false);
    expect(await checkNodeSchemaById(db, live.id, gate)).toBeNull();
    expect(gate).toHaveBeenCalledWith(mem.id);
    expect((await checkNodeSchemaById(db, live.id, async () => true))?.verdict.status).toBe('VIOLATES');
  });
});
