/** #7040 — `hadron_update_nodes` takes the batch's one `authoredWith` and hands it to the `updateNodes` door. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

let userId: string, memoryId: string;
const mcp = () => createTestableMcpServer({ userId, roles: ['CONTRIBUTOR'], clientId: `user:${userId}` } as AuthContext);
const mk = (loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: `c ${loc}`, nodeType: 'note', ...extra } as never });
const urn = (loc: string) => `hrn:node:mcp7040.example:mem:${loc}`;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'mcp7040', urn: 'mcp7040.example' } });
  userId = (await db.user.create({ data: { handle: 'mcp7040', email: 'mcp7040@example.test' } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'CONTRIBUTOR' } });
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'mcp7040.example:mem', name: 'mem', class: 'knowledge' } })).id;
});

describe('hadron_update_nodes authoredWith (#7040)', () => {
  it('passes the claim through: it is recorded on every node it writes', async () => {
    const a = await mk('a');
    const text = await mcp().callToolText('hadron_update_nodes', {
      urns: [urn('a')], nodeType: 'info', reason: 'retype', authoredWith: { task: 'none', reason: 'triage by hand' },
    });
    expect(text).toContain('1 updated');
    expect(await db.node.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ nodeType: 'info', updatedUsingReason: 'triage by hand' });
  });

  it('a claim the door refuses refuses the whole call and writes nothing', async () => {
    const a = await mk('a');
    const text = await mcp().callToolText('hadron_update_nodes', {
      urns: [urn('a')], nodeType: 'info', reason: 'retype', authoredWith: { task: generateId(), revision: 1 },
    });
    expect(text).not.toContain('updated,');
    expect(text).toMatch(/authoredWith names no role task/);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).nodeType).toBe('note');
  });
});
