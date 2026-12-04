/** #2245: `cloneAgent` end to end against the contract (R144-R149, R156, R170-R174, R179, R181). */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

let orgA: { id: string; urn: string };
let orgB: { id: string; urn: string };
let adminA: string;
let adminB: string;
let readerA: string;

const ctxFor = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const clone = (userId: string, args: { source: string; target: string; name?: string; slug?: string }) =>
  (resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>).cloneAgent(null, args, ctxFor(userId));
const codeOf = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { return (e as { extensions?: { code?: string } }).extensions?.code ?? (e as Error).name; }
  return 'NO_ERROR';
};

async function user(tag: string) {
  const id = generateId();
  await db.user.create({ data: { id, email: `${tag}-${id}@x.test`, handle: `${tag}${id.slice(-6)}`.toLowerCase() } });
  return id;
}
const org = async (urn: string) => {
  const id = generateId();
  await db.organization.create({ data: { id, name: urn, urn } });
  return { id, urn };
};
const member = (organizationId: string, userId: string, role: 'ADMIN' | 'READER') => db.orgMember.create({ data: { organizationId, userId, role } });

/** An Agent in `o` with a system memory holding a small graph. */
async function sourceAgent(o: { id: string; urn: string }, visibility: 'PUBLIC' | 'ORGANIZATION' | 'PERSONAL', slug = 'src') {
  const memId = generateId();
  await db.memory.create({ data: { id: memId, organizationId: o.id, urn: `${o.urn}:${slug}-system`, name: `${slug} System`, class: 'system', acceptsUploads: false } as never });
  const id = generateId();
  await db.agent.create({ data: { id, organizationId: o.id, urn: `${o.urn}:${slug}`, name: slug, description: 'd', systemMemoryId: memId, visibility, surfaces: ['mcp'], personaRole: 'tester' } });
  const nid = (loc: string) => db.node.create({ data: { id: generateId(), memoryId: memId, loc, name: loc, nodeType: 'page', content: `see ${o.urn}:${slug}-system:${loc}` } as never });
  const a = await nid('a');
  const b = await nid('b');
  await db.edge.create({ data: { id: generateId(), memoryId: memId, sourceId: a.id, targetId: b.id, loc: 'a/e-b', name: 'e' } as never });
  return { id, memId, urn: `${o.urn}:${slug}` };
}

beforeEach(async () => {
  await cleanDb(db);
  orgA = await org('cl-a');
  orgB = await org('cl-b');
  adminA = await user('adma');
  adminB = await user('admb');
  readerA = await user('rdra');
  await member(orgA.id, adminA, 'ADMIN');
  await member(orgB.id, adminB, 'ADMIN');
  await member(orgA.id, readerA, 'READER');
  await member(orgB.id, readerA, 'ADMIN');
});

describe('cloneAgent: success', () => {
  it('a same-org manager clones an ORGANIZATION agent into a PERSONAL draft with an independent system memory', async () => {
    const src = await sourceAgent(orgA, 'ORGANIZATION');
    const out = await clone(adminA, { source: src.urn, target: orgA.urn, name: 'Copy' });
    expect(out.visibility).toBe('PERSONAL');
    expect(out.urn).toBe('cl-a:copy');
    expect(out.clonedFromAgentRef).toBe(src.urn);
    expect(out.systemMemoryId).not.toBe(src.memId);
    const nodes = await db.node.findMany({ where: { memoryId: out.systemMemoryId }, orderBy: { loc: 'asc' } });
    expect(nodes.map((n) => n.loc)).toEqual(['a', 'b']);
    expect(nodes[0].content).toContain('cl-a:copy-system');
    expect(await db.edge.count({ where: { memoryId: out.systemMemoryId } })).toBe(1);
    // Independence: editing the clone never reaches the source.
    await db.node.update({ where: { id: nodes[0].id }, data: { content: 'changed' } });
    expect((await db.node.findFirstOrThrow({ where: { memoryId: src.memId, loc: 'a' } })).content).not.toBe('changed');
    const audit = await db.agentCloneAudit.findMany({ where: { newAgentId: out.id } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ sourceAgentId: src.id, targetOrgId: orgA.id, actorUserId: adminA, nodeCount: 2, edgeCount: 1 });
  });

  it('the system-memory copy leaves hrn:asset URNs in node text alone and still rewrites the memory URN (#3767)', async () => {
    const src = await sourceAgent(orgA, 'ORGANIZATION');
    const asset = 'hrn:asset:cl-a:src-system:assets:01abc';
    const srcA = await db.node.findFirstOrThrow({ where: { memoryId: src.memId, loc: 'a' } });
    await db.node.update({ where: { id: srcA.id }, data: { content: `img ${asset} and cl-a:src-system:b` } });
    const out = await clone(adminA, { source: src.urn, target: orgA.urn, name: 'Copy' });
    const a = await db.node.findFirstOrThrow({ where: { memoryId: out.systemMemoryId, loc: 'a' } });
    expect(a.content).toBe(`img ${asset} and cl-a:copy-system:b`);
  });

  // #5203 S3 (cor:urn:010:01): a second clone under the same name no longer refuses; its DERIVED slug iterates.
  // A SUPPLIED slug that a live Agent holds still refuses AGENT_URN_TAKEN.
  it('a second clone under the same name iterates its derived slug; a supplied slug a live Agent holds is refused', async () => {
    const src = await sourceAgent(orgA, 'PUBLIC');
    const first = await clone(adminB, { source: src.urn, target: orgB.urn });
    expect(first.urn).toBe('cl-b:src');
    const second = await clone(adminB, { source: src.urn, target: orgB.urn });
    expect(second.urn).toBe('cl-b:src-2');
    expect(await codeOf(clone(adminB, { source: src.urn, target: orgB.urn, slug: 'src' }))).toBe('AGENT_URN_TAKEN');
    expect(await codeOf(clone(adminB, { source: src.urn, target: orgB.urn, slug: 'src-2' }))).toBe('AGENT_URN_TAKEN');
    const third = await clone(adminB, { source: src.urn, target: orgB.urn, slug: 'src-9' });
    expect(third.urn).toBe('cl-b:src-9');
  });

  it('a PUBLIC source clones cross-org for any ADMIN of the target; no grants are carried', async () => {
    const src = await sourceAgent(orgA, 'PUBLIC');
    await db.agentOrgGrant.create({ data: { orgId: orgB.id, agentId: src.id, activatedAt: new Date(Date.now() - 1000) } });
    const out = await clone(adminB, { source: src.urn, target: orgB.urn });
    expect(out.organizationId).toBe(orgB.id);
    expect(await db.agentOrgGrant.count({ where: { agentId: out.id } })).toBe(0);
  });

  it('links stay links and imports are recreated with the target org grant', async () => {
    const src = await sourceAgent(orgA, 'PUBLIC');
    const lm = generateId();
    await db.memory.create({ data: { id: lm, organizationId: orgA.id, urn: 'cl-a:k', name: 'k', class: 'knowledge', visibility: 'PUBLIC' } as never });
    await db.agentMemoryItem.create({ data: { agentId: src.id, memoryId: lm, role: 'read' } });
    const dep = await sourceAgent(orgA, 'PUBLIC', 'dep');
    await db.agentOrgGrant.create({ data: { orgId: orgA.id, agentId: dep.id, activatedAt: new Date(Date.now() - 1000) } });
    await db.agentImport.create({ data: { parentAgentId: src.id, importedAgentId: dep.id, position: 100, agentOrgGrantOrgId: orgA.id, agentOrgGrantAgentId: dep.id } });
    const out = await clone(adminB, { source: src.urn, target: orgB.urn });
    expect((await db.agentMemoryItem.findMany({ where: { agentId: out.id } })).map((l) => l.memoryId)).toEqual([lm]);
    const imps = await db.agentImport.findMany({ where: { parentAgentId: out.id } });
    expect(imps.map((i) => i.importedAgentId)).toEqual([dep.id]);
    const grant = await db.agentOrgGrant.findUnique({ where: { orgId_agentId: { orgId: orgB.id, agentId: dep.id } } });
    expect(grant).toBeTruthy();
  });

  it('#5525 reports requests caused by the clone subscribe-licence path', async () => {
    const src = await sourceAgent(orgA, 'PUBLIC');
    const parent = await sourceAgent(orgA, 'PUBLIC', 'parent');
    const dep = await sourceAgent(orgA, 'PUBLIC', 'dep');
    await db.agentOrgGrant.create({ data: { orgId: orgA.id, agentId: dep.id, activatedAt: new Date(Date.now() - 1000) } });
    await db.agentOrgGrant.create({ data: { orgId: orgB.id, agentId: parent.id, activatedAt: new Date(Date.now() - 1000) } });
    await db.agentImport.createMany({ data: [
      { parentAgentId: src.id, importedAgentId: dep.id, position: 100, agentOrgGrantOrgId: orgA.id, agentOrgGrantAgentId: dep.id },
      { parentAgentId: parent.id, importedAgentId: dep.id, position: 100, agentOrgGrantOrgId: orgA.id, agentOrgGrantAgentId: dep.id },
    ] });
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgB.id, name: 'Installed', urn: 'cl-b:installed' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: parent.id } });
    const req = await db.node.create({ data: { id: generateId(), memoryId: dep.memId, loc: 'grant-requests:free', name: 'free', objectType: 'grant-request', content: 'Please', properties: {} } });
    const result = await (resolvers.Mutation as any).cloneAgentWithGrantReport(null, { source: src.urn, target: orgB.urn }, ctxFor(adminB));
    expect(result.agent.organizationId).toBe(orgB.id);
    expect(result.grantRequests.skipped).toEqual([{ appId: app.id, requestNodeId: req.id, reason: 'NO_ACTION' }]);
  });
});

describe('cloneAgent: refusals leave nothing behind', () => {
  const counts = async () => [await db.agent.count(), await db.memory.count(), await db.node.count(), await db.agentCloneAudit.count(), await db.agentOrgGrant.count()];

  it('an unreadable source answers exactly as a missing one', async () => {
    const src = await sourceAgent(orgA, 'PERSONAL');
    const missing = await codeOf(clone(adminB, { source: 'cl-a:nope', target: orgB.urn }));
    expect(await codeOf(clone(adminB, { source: src.urn, target: orgB.urn }))).toBe(missing);
  });

  it('a readable but unmanaged non-PUBLIC source is AGENT_NOT_PUBLIC, same-org manager or not', async () => {
    const src = await sourceAgent(orgA, 'ORGANIZATION');
    expect(await codeOf(clone(readerA, { source: src.urn, target: orgB.urn }))).toBe('AGENT_NOT_PUBLIC');
    expect(await codeOf(clone(adminA, { source: src.urn, target: orgB.urn }))).toBe('FORBIDDEN');
  });

  it('a retired source is not found', async () => {
    const src = await sourceAgent(orgA, 'PUBLIC');
    await db.agent.update({ where: { id: src.id }, data: { deletedAt: new Date() } });
    expect(await codeOf(clone(adminB, { source: src.urn, target: orgB.urn }))).toBe(await codeOf(clone(adminB, { source: 'cl-a:nope', target: orgB.urn })));
  });

  it('a user target is CLONE_TARGET_UNSUPPORTED', async () => {
    const src = await sourceAgent(orgA, 'PUBLIC');
    const u = await db.user.findUniqueOrThrow({ where: { id: adminB } });
    const before = await counts();
    expect(await codeOf(clone(adminB, { source: src.urn, target: u.handle! }))).toBe('CLONE_TARGET_UNSUPPORTED');
    expect(await counts()).toEqual(before);
  });

  it('an encrypted linked memory is refused', async () => {
    const src = await sourceAgent(orgA, 'PUBLIC');
    const lm = generateId();
    await db.memory.create({ data: { id: lm, organizationId: orgA.id, urn: 'cl-a:enc', name: 'enc', class: 'knowledge', isEncrypted: true } as never });
    await db.agentMemoryItem.create({ data: { agentId: src.id, memoryId: lm } });
    const before = await counts();
    expect(await codeOf(clone(adminB, { source: src.urn, target: orgB.urn }))).toBe('CLONE_LINKED_MEMORY_ENCRYPTED');
    expect(await counts()).toEqual(before);
  });

  it('an import whose grant was revoked is refused and the whole clone rolls back', async () => {
    const src = await sourceAgent(orgA, 'PUBLIC');
    const dep = await sourceAgent(orgA, 'ORGANIZATION', 'dep');
    await db.agentOrgGrant.create({ data: { orgId: orgA.id, agentId: dep.id, activatedAt: new Date(Date.now() - 2000), revokedAt: new Date(Date.now() - 1000) } });
    await db.agentImport.create({ data: { parentAgentId: src.id, importedAgentId: dep.id, position: 100, agentOrgGrantOrgId: orgA.id, agentOrgGrantAgentId: dep.id } });
    const before = await counts();
    expect(await codeOf(clone(adminB, { source: src.urn, target: orgB.urn }))).toBe('CLONE_IMPORT_UNUSABLE');
    expect(await counts()).toEqual(before);
  });

  it('a caller who cannot create in the target is refused before the source is read', async () => {
    const src = await sourceAgent(orgA, 'PUBLIC');
    expect(await codeOf(clone(readerA, { source: src.urn, target: orgA.urn }))).toBe('FORBIDDEN');
  });
});

it('does not reclaim an Agent tombstone that retains install-memory provenance', async () => {
 const src=await sourceAgent(orgA,'ORGANIZATION');
 const ghost=await sourceAgent(orgA,'ORGANIZATION','held');
 await db.agent.update({where:{id:ghost.id},data:{deletedAt:new Date()}});
 await db.memory.update({where:{id:ghost.memId},data:{deletedAt:new Date()}});
 const app=await db.app.create({data:{id:generateId(),ownerUserId:adminA,name:'Retained',urn:'clone-retained-app'}});
 const memory=await db.memory.create({data:{class:'system',appId:app.id,ownerUserId:adminA,isInstallMemory:true,installOfAgentId:ghost.id,name:'Retained',urn:'clone-retained-memory'}});
 expect(await codeOf(clone(adminA,{source:src.urn,target:orgA.urn,slug:'held'}))).toBe('AGENT_URN_TAKEN');
 expect((await db.memory.findUniqueOrThrow({where:{id:memory.id}})).installOfAgentId).toBe(ghost.id);
});
