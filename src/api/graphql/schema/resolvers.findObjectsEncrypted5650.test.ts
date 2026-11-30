/**
 * #5650 (cor:sec:040:05, Holger 2026-11-26 answer 2): `findObjects` (GraphQL) and `hadron_find_objects` (MCP) are a projection onto node
 * search (cor:api:170:03), so a `where` leaf on `data` over an ENCRYPTED memory (ciphertext at rest) carries node search's notice:
 * `degraded: encrypted_data_left_out` plus `encryptedLeftOut` naming the memory, never a bare empty list. `findObjects` names exactly one
 * memory, so there is no partial result. `match` and `sort` desugar to `properties` (plaintext) and carry no notice; a no-`where` read is
 * unchanged; a memory the caller cannot read is never named.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { createTestableMcpServer } from '../../../mcp/server.js';
import type { AuthContext } from '../../../middleware/auth.js';
import { resolvers, type Context } from './resolvers.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const Q = (): any => resolvers.Query as any;
const schema = { objectTypes: { rec: { fields: { k: { type: 'number' }, label: { type: 'text' } } } } };
const dataWhere = { field: 'data', path: ['tools'], contains: 'web_search' };

let org: { id: string; urn: string };
let userId: string;
let outsiderId: string;
let enc: { id: string; urn: string };
let plain: { id: string; urn: string };
const ctx = (uid = userId): Context => ({ db, userId: uid, roles: ['READER'] } as Context);
const find = (memoryRef: string, input: Record<string, unknown>, c: Context = ctx()) => Q().findObjects(null, { memoryRef, type: 'rec', ...input }, c);
const auth = (uid = userId): AuthContext => ({ userId: uid, roles: ['READER'], clientId: `user:${uid}` });
const mcp = async (memoryUrn: string, input: Record<string, unknown>, uid = userId) =>
  JSON.parse(await createTestableMcpServer(auth(uid)).callToolText('hadron_find_objects', { memoryUrn, type: 'rec', ...input }));

async function mkMemory(slug: string, isEncrypted: boolean) {
  const m = await db.memory.create({
    data: { name: slug, urn: `${org.urn}:${slug}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, schema: schema as never, isEncrypted },
    select: { id: true, urn: true },
  });
  await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'rec:one', name: 'one', objectType: 'rec', data: { tools: ['web_search'] }, properties: { k: 1, label: 'a' } } as never });
  await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'rec:two', name: 'two', objectType: 'rec', data: { tools: ['x'] }, properties: { k: 2, label: 'b' } } as never });
  return m;
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Fo', urn: `fo5650-${n}.example` }, select: { id: true, urn: true } });
  userId = (await db.user.create({ data: { handle: `fo5650-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'READER' } });
  outsiderId = (await db.user.create({ data: { handle: `fo5650o-${n}`, roles: ['READER'] } })).id;
  enc = await mkMemory('enc', false);
  plain = await mkMemory('plain', false);
  await db.memory.update({ where: { id: enc.id }, data: { isEncrypted: true } });
});

describe('#5650 findObjects (GraphQL)', () => {
  it('a data where over an encrypted memory names it, with the degraded code and no rows', async () => {
    const r = await find(enc.id, { where: dataWhere });
    expect(r.objects).toEqual([]);
    expect((r.degraded ?? '').split(',')).toContain('encrypted_data_left_out');
    expect(r.encryptedLeftOut).toEqual([enc.urn]);
  });

  it('the data leaf under and/or/not triggers it too', async () => {
    for (const where of [{ and: [dataWhere] }, { or: [dataWhere] }, { not: dataWhere }]) {
      const r = await find(enc.id, { where });
      expect(r.encryptedLeftOut).toEqual([enc.urn]);
    }
  });

  it('control: the same data where over a plaintext memory serves rows with no notice', async () => {
    const r = await find(plain.id, { where: dataWhere });
    expect(r.objects).toHaveLength(1);
    expect(r.degraded ?? null).toBeNull();
    expect(r.encryptedLeftOut ?? null).toBeNull();
  });

  it('negative: match or sort alone on an encrypted memory serves properties and carries no notice', async () => {
    const m = await find(enc.id, { match: { k: 1 } });
    expect(m.objects).toHaveLength(1);
    expect(m.degraded ?? null).toBeNull();
    expect(m.encryptedLeftOut ?? null).toBeNull();
    const s = await find(enc.id, { sort: { k: 'desc' } });
    expect(s.objects).toHaveLength(2);
    expect(s.degraded ?? null).toBeNull();
    expect(s.encryptedLeftOut ?? null).toBeNull();
  });

  it('a properties where on an encrypted memory carries no notice', async () => {
    const r = await find(enc.id, { where: { path: ['k'], as: 'number', eq: 2 } });
    expect(r.objects).toHaveLength(1);
    expect(r.encryptedLeftOut ?? null).toBeNull();
  });

  it('a memory the caller cannot read is never named', async () => {
    const r = await find(enc.id, { where: dataWhere }, ctx(outsiderId));
    expect(r.objects).toEqual([]);
    expect(r.degraded ?? null).toBeNull();
    expect(r.encryptedLeftOut ?? null).toBeNull();
  });
});

describe('#5650 hadron_find_objects (MCP)', () => {
  it('a data where over an encrypted memory carries the notice in the output', async () => {
    const out = await mcp(enc.urn, { where: dataWhere });
    expect(out.objects).toEqual([]);
    expect(out.total).toBe(0);
    expect(out.degraded.split(',')).toContain('encrypted_data_left_out');
    expect(out.encryptedLeftOut).toEqual([enc.urn]);
  });

  it('the no-where happy path keeps the exact { objects, total } shape', async () => {
    const out = await mcp(enc.urn, {});
    expect(Object.keys(out).sort()).toEqual(['objects', 'total']);
    const p = await mcp(plain.urn, { where: dataWhere });
    expect(Object.keys(p).sort()).toEqual(['objects', 'total']);
  });

  it('match or sort alone carries no notice; an unreadable memory is never named', async () => {
    const out = await mcp(enc.urn, { match: { k: 1 }, sort: { k: 'asc' } });
    expect(Object.keys(out).sort()).toEqual(['objects', 'total']);
    const o = await mcp(enc.urn, { where: dataWhere }, outsiderId);
    expect(JSON.stringify(o)).not.toContain(enc.urn);
  });
});
