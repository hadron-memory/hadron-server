/**
 * #5736 — `hadron_check_node_schema({ nodeUrn })`, the MCP twin of `checkNodeSchema`: the same per-node verdict, the same
 * read gate, one `Node not found.` for a missing, deleted and unreadable node. Red on main: the tool does not exist.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const SCHEMA = { objectTypes: { task: { fields: { title: { type: 'text', required: true } } } } };
let orgId: string;
let orgUrn: string;
let member: string;
let stranger: string;
let memoryId: string;

const as = (userId: string) => createTestableMcpServer(
  { roles: ['READER'], userId, clientId: `user:${userId}` } as AuthContext,
  { sessionId: `cns-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } },
);
const urnOf = (loc: string) => `hrn:node:${orgUrn}:mem:${loc}`;
const mk = (loc: string, data: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'body', ...data } as never });

beforeEach(async () => {
  await cleanDb(db);
  orgUrn = `cnsm-${generateId().slice(-8)}`;
  orgId = (await db.organization.create({ data: { id: generateId(), name: orgUrn, urn: orgUrn } })).id;
  member = (await db.user.create({ data: { id: generateId(), handle: `m-${generateId().slice(-8)}` } as never })).id;
  stranger = (await db.user.create({ data: { id: generateId(), handle: `s-${generateId().slice(-8)}` } as never })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: member, role: 'READER' } });
  memoryId = (await db.memory.create({
    data: { id: generateId(), organizationId: orgId, urn: `${orgUrn}:mem`, name: 'mem', class: 'knowledge', visibility: 'ORGANIZATION', schema: SCHEMA } as never,
  })).id;
});

describe('#5736 hadron_check_node_schema', () => {
  it('answers the three verdicts in the three texts', async () => {
    await mk('ok', { objectType: 'task', properties: { title: 't' } });
    const bad = await mk('bad', { objectType: 'task', properties: {} });
    await mk('plain');
    const s = as(member);
    expect(await s.callToolText('hadron_check_node_schema', { nodeUrn: urnOf('ok') })).toBe(`Schema check: conforms. ${urnOf('ok')}`);
    const gqlBad = await resolvers.Query.checkNodeSchema(null, { nodeRef: bad.id }, { db, userId: member, roles: ['READER'] } as Context);
    expect(gqlBad.status).toBe('VIOLATES');
    expect(await s.callToolText('hadron_check_node_schema', { nodeUrn: urnOf('bad') })).toBe(`[schema] ${urnOf('bad')} — ${gqlBad.violation}`);
    expect(await s.callToolText('hadron_check_node_schema', { nodeUrn: urnOf('plain') }))
      .toBe('Schema check did not apply: this node has no object type. This is not a conformance result.');
    await db.memory.update({ where: { id: memoryId }, data: { schema: null as never } });
    expect(await s.callToolText('hadron_check_node_schema', { nodeUrn: urnOf('plain') }))
      .toBe('Schema check did not apply: this memory has no schema. This is not a conformance result.');
  });

  it('GraphQL and MCP agree on status and reason over the same fixtures', async () => {
    const ok = await mk('ok', { objectType: 'task', properties: { title: 't' } });
    const ctx = { db, userId: member, roles: ['READER'] } as Context;
    expect((await resolvers.Query.checkNodeSchema(null, { nodeRef: ok.id }, ctx)).status).toBe('CONFORMS');
    expect(await as(member).callToolText('hadron_check_node_schema', { nodeUrn: urnOf('ok') })).toContain('conforms');
    const plain = await mk('plain');
    const g1 = await resolvers.Query.checkNodeSchema(null, { nodeRef: plain.id }, ctx);
    expect([g1.status, g1.notApplicableReason]).toEqual(['NOT_APPLICABLE', 'NO_OBJECT_TYPE']);
    expect(await as(member).callToolText('hadron_check_node_schema', { nodeUrn: urnOf('plain') })).toContain('this node has no object type');
    await db.memory.update({ where: { id: memoryId }, data: { schema: null as never } });
    const g2 = await resolvers.Query.checkNodeSchema(null, { nodeRef: plain.id }, ctx);
    expect([g2.status, g2.notApplicableReason]).toEqual(['NOT_APPLICABLE', 'NO_MEMORY_SCHEMA']);
    expect(await as(member).callToolText('hadron_check_node_schema', { nodeUrn: urnOf('plain') })).toContain('this memory has no schema');
  });

  it('a missing node, a deleted node and an unreadable node answer identical text', async () => {
    await mk('live', { objectType: 'task', properties: {} });
    const dead = await mk('dead');
    await db.node.update({ where: { id: dead.id }, data: { deletedAt: new Date() } });
    const swap = (t: string, loc: string) => t.replaceAll(urnOf(loc), '<urn>');
    const live = swap(await as(stranger).callToolText('hadron_check_node_schema', { nodeUrn: urnOf('live') }), 'live');
    const missing = swap(await as(stranger).callToolText('hadron_check_node_schema', { nodeUrn: urnOf('nothere') }), 'nothere');
    const deleted = swap(await as(member).callToolText('hadron_check_node_schema', { nodeUrn: urnOf('dead') }), 'dead');
    const missingForMember = swap(await as(member).callToolText('hadron_check_node_schema', { nodeUrn: urnOf('nothere') }), 'nothere');
    expect(live).toBe('Node not found.');
    expect(missing).toBe(live);
    expect(deleted).toBe(live);
    expect(missingForMember).toBe(live);
  });

  it('an unqualified URN is refused at the boundary, as every node tool does', async () => {
    const text = await as(member).callToolText('hadron_check_node_schema', { nodeUrn: 'ok' });
    expect(text).not.toContain('Schema check');
    expect(text.toLowerCase()).toContain('qualified');
  });
});
