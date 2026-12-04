/** #6025: malformed batch node refs are refusals and never reflect caller input (cor:api:140:01). */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { generateId } from '../../../shared/lib/id.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';

let userId: string;
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), urn: 'batch6025.test', name: 'Batch 6025' } });
  const user = await db.user.create({ data: { githubId: 60256025, githubUsername: 'batch6025', roles: ['READER'] } });
  userId = user.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
});

async function call(ref: string) {
  return await createTestableMcpServer({ userId, roles: ['READER'] }).callTool('hadron_get_nodes', { refs: [ref] }) as { isError?: boolean; content: Array<{ text?: string }> };
}

describe('#6025 malformed node refs', () => {
  const malformed = ['private-sentinel-6025', 'hrn:node:private-sentinel-6025', 'loc:private-sentinel-6025'];
  it.each(malformed)('marks the malformed ref as an MCP error: %s', async (ref) => {
    const result = await call(ref);
    expect(result.isError).toBe(true);
  });
  it.each(malformed)('does not echo any malformed ref in the complete result: %s', async (ref) => {
    const result = await call(ref);
    expect(JSON.stringify(result)).not.toContain('private-sentinel-6025');
    expect(result.content[0]?.text).toContain('neither a node id nor a fully-qualified node URN');
  });
});
