/**
 * #5650 (cor:sec:040:05, Holger 2026-11-26 answer 2): `findObjects` (GraphQL) and `hadron_find_objects` (MCP) are a projection onto node
 * search (cor:api:170:03), so a `where` leaf on `data` over an ENCRYPTED memory (ciphertext at rest) carries node search's notice:
 * `degraded: encrypted_data_left_out` plus `encryptedLeftOut` naming the memory, never a bare empty list. `findObjects` names exactly one
 * memory, so there is no partial result. `match` and `sort` desugar to `properties` (plaintext) and carry no notice; a no-`where` read is
 * unchanged; a memory the caller cannot read is never named.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { encryptedNoticeOf } from '../../../lib/retrieval/encryptedDataNotice.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

/** The emitted value from the Memory.urn field resolver, including its stored-form fallback. */
async function memoryUrnFieldOf(memoryId: string): Promise<string> {
  const row = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
  return (resolvers.Memory as any).urn(row);
}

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
/** #5676 item 4: the tool's text read as JSON; a non-JSON answer (a refusal) fails naming that text, not a bare JSON.parse throw. */
const parseToolJson = (text: string): any => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`hadron_find_objects answered non-JSON: ${text}`);
  }
};
/** #5676 item 2: a tool refusal's text is the typed `Error: ` prefix (toolErrorResult's refusalResult), which no JSON answer starts with. */
const TOOL_REFUSAL = /^Error: /;
const mcp = async (memoryUrn: string, input: Record<string, unknown>, uid = userId) =>
  parseToolJson(await createTestableMcpServer(auth(uid)).callToolText('hadron_find_objects', { memoryUrn, type: 'rec', ...input }));

async function mkMemory(slug: string) {
  // Made plaintext; the `enc` row is flipped to encrypted after its nodes are written (beforeEach).
  const m = await db.memory.create({
    data: { name: slug, urn: `${org.urn}:${slug}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, schema: schema as never, isEncrypted: false },
    select: { id: true, urn: true },
  });
  await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'rec:one', name: 'one', objectType: 'rec', data: { tools: ['web_search'] }, properties: { k: 1, label: 'a' } } as never });
  await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'rec:two', name: 'two', objectType: 'rec', data: { tools: ['x'] }, properties: { k: 2, label: 'b' } } as never });
  return m;
}

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().toLowerCase();
  org = await db.organization.create({ data: { name: 'Fo', urn: `fo5650-${n}.example` }, select: { id: true, urn: true } });
  userId = (await db.user.create({ data: { handle: `fo5650-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'READER' } });
  outsiderId = (await db.user.create({ data: { handle: `fo5650o-${n}`, roles: ['READER'] } })).id;
  enc = await mkMemory('enc');
  plain = await mkMemory('plain');
  await db.memory.update({ where: { id: enc.id }, data: { isEncrypted: true } });
});

describe('#5650 findObjects (GraphQL)', () => {
  it('a data where over an encrypted memory names it, with the degraded code and no rows', async () => {
    const r = await find(enc.id, { where: dataWhere });
    expect(r.objects).toEqual([]);
    expect(r.total).toBe(0);
    expect((r.degraded ?? '').split(',')).toContain('encrypted_data_left_out');
    expect(r.encryptedLeftOut).toEqual([await memoryUrnFieldOf(enc.id)]);
  });

  it('a data leaf nested deep, beside a properties leaf, or with a match, still names the memory', async () => {
    const props = { path: ['k'], as: 'number', eq: 1 };
    const deep = { and: [props, { or: [{ not: dataWhere }] }] };
    expect((await find(enc.id, { where: deep })).encryptedLeftOut).toEqual([await memoryUrnFieldOf(enc.id)]);
    expect((await find(enc.id, { where: dataWhere, match: { k: 1 } })).encryptedLeftOut).toEqual([await memoryUrnFieldOf(enc.id)]);
  });

  it('the data leaf under and/or/not triggers it too', async () => {
    for (const where of [{ and: [dataWhere] }, { or: [dataWhere] }, { not: dataWhere }]) {
      const r = await find(enc.id, { where });
      expect(r.encryptedLeftOut).toEqual([await memoryUrnFieldOf(enc.id)]);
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
    expect(out.encryptedLeftOut).toEqual([await memoryUrnFieldOf(enc.id)]);
  });

  it('#5676: the live notice text is byte-identical: same keys, same order, same text', async () => {
    const text = await createTestableMcpServer(auth()).callToolText('hadron_find_objects', { memoryUrn: enc.urn, type: 'rec', where: dataWhere });
    expect(text).toBe(JSON.stringify({ objects: [], total: 0, degraded: 'encrypted_data_left_out', encryptedLeftOut: [await memoryUrnFieldOf(enc.id)] }, null, 2));
  });

  it('a tool error is not read as a notice', async () => {
    const res = await createTestableMcpServer(auth()).callTool('hadron_find_objects', { memoryUrn: enc.urn, type: 'rec', where: { bogus: 1 } }) as { isError?: boolean; content: Array<{ text: string }> };
    const text = res.content[0].text;
    // The invalid-filter refusal itself, not just any `Error: ` text (a generic resolver failure shares the prefix).
    expect(res.isError).toBe(true);
    expect(text).toMatch(TOOL_REFUSAL);
    expect(text).toContain('filter.where: a leaf must carry exactly one operator');
  });

  it('#5676: the refusal matcher does not match an ordinary answer', async () => {
    const text = await createTestableMcpServer(auth()).callToolText('hadron_find_objects', { memoryUrn: enc.urn, type: 'rec', where: dataWhere });
    expect(Array.isArray(parseToolJson(text).objects)).toBe(true);
    expect(text).not.toMatch(TOOL_REFUSAL);
  });

  it('#5676: a non-JSON tool answer fails naming the tool text, not a bare JSON.parse throw', () => {
    const text = 'Error: something the tool said that is not JSON '.repeat(4);
    expect(() => parseToolJson(text)).toThrow(/^hadron_find_objects answered non-JSON: Error: something the tool said/);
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
    expect(Object.keys(o).sort()).toEqual(['objects', 'total']);
  });
});

describe('#5650 encryptedNoticeOf', () => {
  it('reports on the code or on the list, never on neither', () => {
    expect(encryptedNoticeOf({ degraded: 'encrypted_data_left_out', encryptedLeftOut: ['u'] })).toEqual({ degraded: 'encrypted_data_left_out', encryptedLeftOut: ['u'] });
    expect(encryptedNoticeOf({ degraded: 'stopped_early,encrypted_data_left_out' })).toEqual({ degraded: 'stopped_early,encrypted_data_left_out', encryptedLeftOut: [] });
    expect(encryptedNoticeOf({ encryptedLeftOut: ['u'] })).toEqual({ degraded: 'encrypted_data_left_out', encryptedLeftOut: ['u'] });
    expect(encryptedNoticeOf({ degraded: 'stopped_early' })).toBeNull();
    expect(encryptedNoticeOf({ encryptedLeftOut: [] })).toBeNull();
    expect(encryptedNoticeOf(null)).toBeNull();
  });
});
