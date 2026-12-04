/**
 * #5198 (cor:sec:040:05), blind delta P2: an ENCRYPTED BASE system memory that a search reaches by inheritance is left out of a
 * `data` where/sort like any other encrypted memory: its nodes are not served, its URN is named in `encryptedLeftOut`, and a
 * `properties` where over the same scope keeps serving the inherited nodes with no notice.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

/** The emitted value from the Memory.urn field resolver, including its stored-form fallback. */
async function memoryUrnFieldOf(memoryId: string): Promise<string> {
  const row = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
  return (resolvers.Memory as any).urn(row);
}

const Q = resolvers.Query as any;
let org: { id: string; urn: string };
let reader: string;
let base: { id: string; mem: string; memUrn: string };
let child: { id: string; mem: string; memUrn: string };
const ctx = (): Context => ({ db, userId: reader, roles: ['READER'] });

async function agent(slug: string, baseId?: string) {
  const memUrn = `${org.urn}:${slug}-system`;
  const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: slug, urn: memUrn } });
  const a = await db.agent.create({ data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: baseId ?? null } });
  return { id: a.id, mem: mem.id, memUrn };
}
const locsOf = (r: any): string[] => r.hits.map((h: any) => h.node.loc).sort();
const dataWhere = { field: 'data', path: ['tools'], contains: 'web_search' };

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Enc', urn: `enc-${n}.example` }, select: { id: true, urn: true } });
  reader = (await db.user.create({ data: { handle: `enc-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
  base = await agent('base');
  child = await agent('child', base.id);
  const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: child.id } });
  await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
  await db.node.create({ data: { memoryId: base.mem, loc: 'tasks:inherited', name: 'Inh', content: 'x', data: { tools: ['web_search'] }, properties: { k: 1 } } as never });
  await db.node.create({ data: { memoryId: child.mem, loc: 'tasks:own', name: 'Own', content: 'zebracontent', data: { tools: ['web_search'] }, properties: { k: 1 } } as never });
  await db.memory.update({ where: { id: base.mem }, data: { isEncrypted: true } });
});

describe('#5198 an encrypted base reached by inheritance', () => {
  it('a data where serves the child, leaves the base out and names it', async () => {
    const r = await Q.findNodes({}, { filter: { memoryRefs: [child.mem], where: dataWhere } }, ctx());
    expect(locsOf(r)).toEqual(['tasks:own']);
    expect((r.degraded ?? '').split(',')).toContain('encrypted_data_left_out');
    expect(r.encryptedLeftOut).toEqual([await memoryUrnFieldOf(base.mem)]);
  });

  it('expand does not pull the base memory\'s rows in as neighbours', async () => {
    const own = await db.node.findFirstOrThrow({ where: { memoryId: child.mem, loc: 'tasks:own' } });
    const inh = await db.node.findFirstOrThrow({ where: { memoryId: base.mem, loc: 'tasks:inherited' } });
    await db.edge.create({ data: { memoryId: child.mem, sourceId: own.id, targetId: inh.id, loc: 'tasks:own/e-inh', name: 'e' } as never });
    const r = await Q.findNodes({}, { query: 'zebracontent', filter: { memoryRefs: [child.mem], where: dataWhere }, expand: 1 }, ctx());
    expect(locsOf(r)).toEqual(['tasks:own']);
    expect(r.encryptedLeftOut).toEqual([await memoryUrnFieldOf(base.mem)]);
  });

  it('a data sort over the child: the same', async () => {
    const r = await Q.findNodes({}, { filter: { memoryRefs: [child.mem] }, sortProperty: { field: 'data', path: ['tools'] } }, ctx());
    expect(locsOf(r)).toEqual(['tasks:own']);
    expect(r.encryptedLeftOut).toEqual([await memoryUrnFieldOf(base.mem)]);
  });

  it('control: a properties where keeps serving the inherited node, with no notice', async () => {
    const r = await Q.findNodes({}, { filter: { memoryRefs: [child.mem], where: { path: ['k'], as: 'number', eq: 1 } } }, ctx());
    expect(locsOf(r)).toEqual(['tasks:inherited', 'tasks:own']);
    expect(r.degraded ?? null).toBeNull();
    expect(r.encryptedLeftOut ?? null).toBeNull();
  });
});
