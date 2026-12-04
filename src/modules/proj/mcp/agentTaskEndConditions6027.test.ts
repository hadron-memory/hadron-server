/** #6027: disabled MCP task shapes feed the same end-condition resolver contract. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import * as tools from './agentTaskTools.js';

// Capture offTeamTool's arguments only; the SDK remains unregistered and no transport is re-enabled.
const captured = vi.hoisted(() => new Map<string, any>());
vi.mock('../../../composition/mcp/disabledTools.js', async (original) => ({
  ...(await original<typeof import('../../../composition/mcp/disabledTools.js')>()),
  offTeamTool: () => (name: string, _description: string, shape: unknown) => { captured.set(name, shape); },
}));
vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn() }));
const M = resolvers.Mutation as Record<string, (...args: any[]) => Promise<any>>;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const code = async (p: Promise<unknown>) => p.then(() => null, (e: any) => e.extensions?.code);
let owner: any, assignee: any, app: any;
beforeEach(async () => {
  await cleanDb(db);
  [owner, assignee] = await Promise.all(['owner', 'assignee'].map((h) => db.user.create({ data: { handle: `${h}-${generateId().slice(-8)}`, roles: ['READER'] } })));
  const org = await db.organization.create({ data: { name: 'End conditions', urn: `ec-${generateId()}.test` } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'End conditions', urn: `${org.urn}:app` } });
  for (const u of [owner, assignee]) await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
});
tools.registerAgentTaskTools({} as never, { db, auth: { roles: [] } as never });
const createShape = () => z.object(captured.get('hadron_task_create'));
const updateShape = () => z.object(captured.get('hadron_task_update'));

describe('#6027 disabled MCP task endConditions', () => {
  it('passes create conditions through the shape and mapping, then renders their canonical names', async () => {
    const parsed = createShape().parse({ appRef: app.id, title: 'Build', assignee: { user: assignee.id }, endConditions: ['SEATS_STARTED', 'PR_FROZEN'] });
    expect(parsed.endConditions).toEqual(['SEATS_STARTED', 'PR_FROZEN']);
    const t = await M.createAgentTask!({}, { input: tools.mcpTaskCreateInput(parsed) }, ctx(owner.id));
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: t.id } })).endConditions).toEqual(['pr_frozen', 'seats_started']);
    expect(await tools.renderTask(t, ctx(owner.id))).toContain('endConditions: PR_FROZEN, SEATS_STARTED');
    const omitted = createShape().parse({ appRef: app.id, title: 'No conditions' });
    expect(omitted).not.toHaveProperty('endConditions');
    expect(() => createShape().parse({ appRef: app.id, title: 'Bad', endConditions: ['UNKNOWN'] })).toThrow();
    const duplicate = createShape().parse({ appRef: app.id, title: 'Duplicate', endConditions: ['PR_FROZEN', 'PR_FROZEN'] });
    expect(await code(M.createAgentTask!({}, { input: tools.mcpTaskCreateInput(duplicate) }, ctx(owner.id)))).toBe('BAD_USER_INPUT');
    const none = await M.createAgentTask!({}, { input: omitted }, ctx(owner.id));
    expect(await tools.renderTask(none, ctx(owner.id))).toContain('endConditions: none');
  });

  it('update passes replace, omission, null and empty clear; repeated and assignee writes are refused by resolver', async () => {
    const t = await M.createAgentTask!({}, { input: createShape().parse({ appRef: app.id, title: 'Build', assignee: { user: assignee.id } }) }, ctx(owner.id));
    const input = (v: unknown) => updateShape().parse({ taskId: t.id, input: v }).input;
    await M.updateAgentTask!({}, { taskRef: t.id, input: input({ endConditions: ['PR_FROZEN'] }) }, ctx(owner.id));
    await M.updateAgentTask!({}, { taskRef: t.id, input: input({ title: 'Updated' }) }, ctx(owner.id));
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: t.id } })).endConditions).toEqual(['pr_frozen']);
    expect(await code(M.updateAgentTask!({}, { taskRef: t.id, input: input({ endConditions: ['PR_FROZEN', 'PR_FROZEN'] }) }, ctx(owner.id)))).toBe('BAD_USER_INPUT');
    expect(await code(M.updateAgentTask!({}, { taskRef: t.id, input: input({ properties: { note: 'allowed alone' }, endConditions: [] }) }, ctx(assignee.id)))).toBe('TASK_NOT_OWNER');
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: t.id } })).endConditions).toEqual(['pr_frozen']);
    await M.updateAgentTask!({}, { taskRef: t.id, input: input({ endConditions: null }) }, ctx(owner.id));
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: t.id } })).endConditions).toEqual([]);
    await M.updateAgentTask!({}, { taskRef: t.id, input: input({ endConditions: ['SEATS_STARTED'] }) }, ctx(owner.id));
    await M.updateAgentTask!({}, { taskRef: t.id, input: input({ endConditions: [] }) }, ctx(owner.id));
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: t.id } })).endConditions).toEqual([]);
    expect(() => input({ endConditions: ['UNKNOWN'] })).toThrow();
  });
});
