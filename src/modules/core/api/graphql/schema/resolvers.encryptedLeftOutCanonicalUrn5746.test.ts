/**
 * #5746 (cor:urn:010:01, cor:sec:040:05): `encryptedLeftOut` names each left-out memory by its canonical EMITTED URN (`hrn:mem:…`),
 * composed through the same path as `Memory.urn`, never by the stored bare identifier. Covers a stored short form, a stored v1 (`::`)
 * form and a handle-rooted private memory (`@handle:…`), on `findNodes` (a `data` where and a `data` sort), `findObjects`, and the MCP
 * `hadron_find_nodes` note and `hadron_find_objects` output. A memory whose stored identifier cannot be composed is still NAMED (as
 * stored), never dropped (gate condition 2). Which memories are named, and when the notice fires, are unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const Q = (): any => resolvers.Query as any;
const M = (): any => (resolvers as any).Memory;
const schema = { objectTypes: { rec: { fields: { k: { type: 'number' } } } } };
const dataWhere = { field: 'data', path: ['tools'], contains: 'web_search' };
const propsWhere = { path: ['k'], as: 'number', eq: 1 };

let org: { id: string; urn: string };
let handle: string;
let userId: string;
let outsiderId: string;
let short: { id: string; urn: string };
let v1: { id: string; urn: string };
let personal: { id: string; urn: string };
let broken: { id: string; urn: string };
const ctx = (uid = userId): Context => ({ db, userId: uid, roles: ['READER'] } as Context);
const auth = (uid = userId): AuthContext => ({ userId: uid, roles: ['READER'], clientId: `user:${uid}` });
const sorted = (xs: string[] | null | undefined) => [...(xs ?? [])].sort();

async function mkMemory(urn: string, extra: Record<string, unknown>) {
  const m = await db.memory.create({ data: { name: urn, urn, schema: schema as never, ...extra } as never, select: { id: true, urn: true } });
  await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'rec:one', name: 'one', objectType: 'rec', data: { tools: ['web_search'] }, properties: { k: 1 } } as never });
  await db.memory.update({ where: { id: m.id }, data: { isEncrypted: true } });
  return m;
}

/** What `memory(ref:) { urn }` answers for this memory: the Query.memory row through the Memory.urn field resolver. */
async function memoryUrnFieldOf(memoryId: string): Promise<string> {
  const row = await Q().memory(null, { ref: memoryId }, ctx());
  return M().urn(row);
}

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().toLowerCase().slice(-8);
  org = await db.organization.create({ data: { name: 'Lo', urn: `lo5746-${n}.example` }, select: { id: true, urn: true } });
  handle = `lo5746-${n}`;
  userId = (await db.user.create({ data: { handle, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'READER' } });
  outsiderId = (await db.user.create({ data: { handle: `lo5746o-${n}`, roles: ['READER'] } })).id;
  const shared = { class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id };
  short = await mkMemory(`${org.urn}:short`, shared);
  v1 = await mkMemory(`${org.urn}::legacy`, shared);
  broken = await mkMemory(`${org.urn}:Not Emittable`, shared);
  personal = await mkMemory(`@${handle}:notes`, { class: 'private', userId, ownerUserId: userId });
});

describe('#5746 findNodes names left-out memories by the canonical emitted URN', () => {
  it('a data where: short, v1 and handle-rooted stored forms are named as hrn:mem:…, equal to memory(ref:){urn}', async () => {
    const r = await Q().findNodes({}, { filter: { memoryRefs: [short.id, v1.id, personal.id], where: dataWhere } }, ctx());
    expect((r.degraded ?? '').split(',')).toContain('encrypted_data_left_out');
    expect(sorted(r.encryptedLeftOut)).toEqual(sorted([`hrn:mem:${org.urn}:short`, `hrn:mem:${org.urn}:legacy`, `hrn:mem:${handle}:notes`]));
    expect(sorted(r.encryptedLeftOut)).toEqual(sorted(await Promise.all([short.id, v1.id, personal.id].map(memoryUrnFieldOf))));
  });

  it('a named scope reports short and v1 memories in canonical form as an org member', async () => {
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId }, data: { role: 'CONTRIBUTOR' } });
    const scope = await (resolvers.Mutation as any).createScope({}, {
      input: { name: 'left-out', organizationRef: org.id, memoryRefs: [short.id, v1.id] },
    }, ctx());
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId }, data: { role: 'READER' } });
    const r = await Q().findNodes({}, { scope: scope.id, filter: { where: dataWhere } }, ctx());
    expect((r.degraded ?? '').split(',')).toContain('encrypted_data_left_out');
    expect(sorted(r.encryptedLeftOut)).toEqual(sorted([`hrn:mem:${org.urn}:short`, `hrn:mem:${org.urn}:legacy`]));
    expect(sorted(r.encryptedLeftOut)).toEqual(sorted(await Promise.all([short.id, v1.id].map(memoryUrnFieldOf))));
  });

  it('a data sort: the same canonical form, for a short and a v1 stored identifier', async () => {
    const r = await Q().findNodes({}, { filter: { memoryRefs: [short.id, v1.id] }, sortProperty: { field: 'data', path: ['tools'] } }, ctx());
    expect((r.degraded ?? '').split(',')).toContain('encrypted_data_left_out');
    expect(sorted(r.encryptedLeftOut)).toEqual(sorted([`hrn:mem:${org.urn}:short`, `hrn:mem:${org.urn}:legacy`]));
  });

  it('a memory whose stored identifier cannot be composed is still named, as stored, beside the canonical ones', async () => {
    const r = await Q().findNodes({}, { filter: { memoryRefs: [short.id, broken.id], where: dataWhere } }, ctx());
    const canonicalShort = await memoryUrnFieldOf(short.id);
    const fallback = r.encryptedLeftOut.find((urn: string) => urn !== canonicalShort);
    expect(fallback).not.toMatch(/^hrn:mem:/);
    expect(fallback).toBe(broken.urn);
    expect(fallback).toBe(await memoryUrnFieldOf(broken.id));
    expect(sorted(r.encryptedLeftOut)).toEqual(sorted([canonicalShort, broken.urn]));
  });

  it('unchanged: a properties where names nothing, and an unreadable memory is never named', async () => {
    const p = await Q().findNodes({}, { filter: { memoryRefs: [short.id, v1.id], where: propsWhere } }, ctx());
    expect(p.hits).toHaveLength(2);
    expect(p.degraded ?? null).toBeNull();
    expect(p.encryptedLeftOut ?? null).toBeNull();
    const o = await Q().findNodes({}, { filter: { memoryRefs: [personal.id], where: dataWhere } }, ctx(outsiderId));
    expect(o.encryptedLeftOut ?? null).toBeNull();
  });
});

describe('#5746 findObjects names the memory by the canonical emitted URN', () => {
  it('short, v1 and handle-rooted stored forms, each equal to memory(ref:){urn}', async () => {
    for (const [m, want] of [[short, `hrn:mem:${org.urn}:short`], [v1, `hrn:mem:${org.urn}:legacy`], [personal, `hrn:mem:${handle}:notes`]] as const) {
      const r = await Q().findObjects(null, { memoryRef: m.id, type: 'rec', where: dataWhere }, ctx());
      expect(r.objects).toEqual([]);
      expect((r.degraded ?? '').split(',')).toContain('encrypted_data_left_out');
      expect(r.encryptedLeftOut).toEqual([want]);
      expect(r.encryptedLeftOut).toEqual([await memoryUrnFieldOf(m.id)]);
    }
  });

  it('an uncomposable stored identifier is still named, as stored', async () => {
    const r = await Q().findObjects(null, { memoryRef: broken.id, type: 'rec', where: dataWhere }, ctx());
    expect(r.encryptedLeftOut[0]).not.toMatch(/^hrn:mem:/);
    expect(r.encryptedLeftOut).toEqual([broken.urn]);
    expect(r.encryptedLeftOut[0]).toBe(await memoryUrnFieldOf(broken.id));
  });

  it('control: a properties-only where returns the object with no notice', async () => {
    const r = await Q().findObjects(null, { memoryRef: v1.id, type: 'rec', where: propsWhere }, ctx());
    expect(r.objects).toHaveLength(1);
    expect(r.degraded ?? null).toBeNull();
    expect(r.encryptedLeftOut ?? null).toBeNull();
  });
});

describe('#5746 MCP projections carry the canonical form', () => {
  it('hadron_find_objects output names the v1-stored memory as hrn:mem:…', async () => {
    const out = JSON.parse(await createTestableMcpServer(auth()).callToolText('hadron_find_objects', { memoryUrn: `hrn:mem:${org.urn}:legacy`, type: 'rec', where: dataWhere }));
    expect(out.encryptedLeftOut).toEqual([`hrn:mem:${org.urn}:legacy`]);
  });

  it('hadron_find_nodes note names the memory as hrn:mem:…, not the stored identifier', async () => {
    const text = await createTestableMcpServer(auth()).callToolText('hadron_find_nodes', { memoryUrn: `hrn:mem:${org.urn}:legacy`, query: '*', where: dataWhere });
    expect(text).toContain('[degraded:encrypted_data_left_out]');
    expect(text).toContain(`so hrn:mem:${org.urn}:legacy was left out of this search`);
    expect(text).not.toContain(`${org.urn}::legacy`);
  });
});
