/**
 * #3409: defence-in-depth pins on the registered MCP automation-grant handlers (three since #5446).
 * MCP initialization rejects impersonation with HTTP 401 (cor:acl:100:02). These
 * deliberately in-process contexts do not claim an impersonating wire session.
 * The manager's otherwise identical ordinary context must still succeed, so
 * deleting impersonation in ctxOf/ctx cannot hide behind another refusal.
 *
 * #5446: the three read-grant tools are removed (retired by #5404, answering DOOR_RETIRED until then); their absence is pinned in
 * src/lib/grants/retiredGrantRemoval5446.test.ts. The team snapshot tools are unchanged.
 */
import { beforeEach, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { withPositionalTool } from '../../../../composition/mcp/hadronMcpServer.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { registerAutomationTeamSnapshotGrantTools } from '../../mcp/automationTeamSnapshotGrantTools.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let appId: string, orgId: string, managerId: string, adminId: string, memoryId: string;
let newTriggerId: string, teamGrantId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Grant pins', urn: 'grant3409.example' } });
  orgId = org.id;
  const manager = await db.user.create({ data: { handle: 'grant-manager', roles: ['READER'] } });
  managerId = manager.id;
  adminId = (await db.user.create({ data: { handle: 'support-admin', roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: managerId, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { organizationId: orgId, name: 'Team', urn: 'grant3409.example:team' } })).id;
  memoryId = (await db.memory.create({ data: { name: 'Reports', urn: 'grant3409.example:reports', class: 'knowledge',
    organizationId: orgId, visibility: 'ORGANIZATION' } })).id;
  const schedule = () => db.agentSchedule.create({ data: { id: generateId(), appId, organizationId: orgId,
    name: 'Report', cron: '* * * * *', entryNodeUrn: 'hrn:node:grant3409.example:reports:entry' } });
  const existing = await schedule();
  newTriggerId = (await schedule()).id;
  // Nonempty, live rows make revoke/list observable. Set targets another trigger,
  // so dropping forwarding must create a new row/event, not an idempotent no-op.
  teamGrantId = (await db.appAutomationTeamSnapshotGrant.create({ data: { appId, triggerKind: 'SCHEDULE', triggerId: existing.id,
    grantedBy: managerId } })).id;
});

const snapshot = async () => ({
  teamGrants: await db.appAutomationTeamSnapshotGrant.findMany({ where: { appId }, orderBy: { id: 'asc' } }),
  teamEvents: await db.appAutomationTeamSnapshotGrantEvent.findMany({ where: { appId }, orderBy: { id: 'asc' } }),
  instructionEvents: await db.agentTeamEvent.findMany({ where: { appId }, orderBy: { id: 'asc' } }),
});
const auth = (impersonating: boolean): AuthContext => ({
  userId: managerId, roles: [], organizationId: orgId,
  ...(impersonating ? { impersonation: { sessionId: generateId(), actorUserId: adminId, orgId,
    expiresAt: new Date(Date.now() + 60_000) } } : {}),
});
async function call(name: string, args: Record<string, unknown>, impersonating: boolean) {
  const server = withPositionalTool(new McpServer({ name: 'grant3409', version: '1' }));
  const client = new Client({ name: 'grant3409', version: '1' });
  registerAutomationTeamSnapshotGrantTools(server, { db, auth: auth(impersonating) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    return await client.callTool({ name, arguments: args });
  } finally { await client.close(); await server.close(); }
}

const tools = [
  ['hadron_set_automation_team_snapshot_grant', 'team', 'set'],
  ['hadron_revoke_automation_team_snapshot_grant', 'team', 'revoke'],
  ['hadron_list_automation_team_snapshot_grants', 'team', 'list'],
] as const;
for (const [tool, , action] of tools) {
  const args = () => action === 'revoke' ? { id: teamGrantId }
    : action === 'list' ? { app: appId }
    : { app: appId, triggerKind: 'SCHEDULE', triggerId: newTriggerId };

  it(`${tool}: impersonation is [forbidden] Forbidden with no grant/event effects`, async () => {
    const before = await snapshot();
    const result = await call(tool, args(), true);
    // All three live source-derived FORBIDDEN doors use this exact MCP rendering.
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: '[forbidden] Forbidden' }] });
    expect(await snapshot()).toEqual(before);
  });

  it(`${tool}: managing-person CONTROL reaches the success branch`, async () => {
    const before = await snapshot();
    const result = await call(tool, args(), false);
    expect(result.isError).not.toBe(true);
    const after = await snapshot();
    const rows = after.teamGrants;
    const events = after.teamEvents;
    if (action === 'set') {
      expect(rows).toHaveLength(2);
      expect(rows.find(r => r.triggerId === newTriggerId)).toMatchObject({ grantedBy: managerId, revokedAt: null });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ action: 'GRANT', actorUserId: managerId, triggerId: newTriggerId });
    } else if (action === 'revoke') {
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ revokedBy: managerId, revokedAt: expect.any(Date) });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ action: 'REVOKE', actorUserId: managerId });
    } else {
      expect(JSON.stringify(result.content)).toContain(teamGrantId);
      expect(after).toEqual(before);
    }
    expect(after.instructionEvents).toEqual(before.instructionEvents);
  });
}
