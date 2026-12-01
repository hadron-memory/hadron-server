/** #5793: Agent authority is independent of App manager and announces to installed Apps. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { runAsActor } from '../../../lib/requestActor.js';
import { resolvers, type Context } from './resolvers.js';
import * as teamChat from './resolvers.teamChat.js';
import { registerTickerTools } from '../../../mcp/tickerTools.js';
import { getAccessibleMemoryIds } from './resolvers.helpers.js';
import { mayReadAppTasks } from './resolvers.agentTask.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn() }));
vi.mock('../../../integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn() }));
const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const ctx = (userId: string, roles: string[] = ['READER']): Context => ({ db, userId, roles }) as Context;
let agentId: string;
let orgId: string;
let ownerId: string;
let adminId: string;
let appManagerId: string;
let apps: string[];
const user = (n: number, roles: Array<'READER' | 'ADMIN'> = ['READER']) => db.user.create({ data: { id: generateId(), githubId: 579310 + n, githubUsername: `role-tick-security-${n}`, roles } });

beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Role tick authority', urn: 'role-tick-authority5793.com' } });
  orgId = org.id;
  const owner = await user(1); const admin = await user(2); const appManager = await user(3);
  ownerId = owner.id; adminId = admin.id; appManagerId = appManager.id;
  await db.orgMember.createMany({ data: [{ organizationId: orgId, userId: ownerId, role: 'OWNER' }, { organizationId: orgId, userId: adminId, role: 'ADMIN' }] });
  agentId = (await M.createAgent({}, { orgRef: orgId, name: 'Agent role', personaRole: 'worker', visibility: 'PUBLIC' }, ctx(ownerId))).id;
  apps = [];
  for (const n of [1, 2]) {
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: `App ${n}`, urn: `${org.urn}:app-${n}` } });
    apps.push(app.id);
    await db.appAgent.create({ data: { appId: app.id, agentId } });
  }
  await db.appMember.create({ data: { appId: apps[0]!, userId: appManagerId, role: 'owner' } });
});
const add = (agentRef: string, name: string, c: Context) => M.addAgentTickerSubscription({}, { agentRef, name }, c);
const error = (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ name: e.name, message: e.message, code: e.extensions?.code }));

describe('#5793 agent editor and announcements', () => {
  it('accepts 50 names and refuses the 51st and a 65-character name with the same typed code', async () => {
    vi.spyOn(teamChat, 'postSystemNotice').mockResolvedValue(true);
    await db.agentTickerSubscription.createMany({ data: Array.from({ length: 49 }, (_, i) => ({ agentId, name: `n${i}`, normalizedName: `n${i}` })) });
    expect(await add(agentId, 'x'.repeat(64), ctx(ownerId))).toMatchObject({ changed: true });
    expect((await error(add(agentId, 'another', ctx(ownerId))))?.code).toBe('AGENT_TICKER_SUBSCRIPTION_LIMIT');
    expect((await error(add(agentId, 'x'.repeat(65), ctx(ownerId))))?.code).toBe('AGENT_TICKER_SUBSCRIPTION_LIMIT');
    expect(await db.agentTickerSubscription.count({ where: { agentId } })).toBe(50);
  });

  it('serializes competing additions at 49 names', async () => {
    vi.spyOn(teamChat, 'postSystemNotice').mockResolvedValue(true);
    await db.agentTickerSubscription.createMany({ data: Array.from({ length: 49 }, (_, i) => ({ agentId, name: `n${i}`, normalizedName: `n${i}` })) });
    const results = await Promise.all([error(add(agentId, 'one', ctx(ownerId))), error(add(agentId, 'two', ctx(ownerId)))]);
    expect(results.filter(x => x === null)).toHaveLength(1);
    expect(results.filter(x => x?.code === 'AGENT_TICKER_SUBSCRIPTION_LIMIT')).toHaveLength(1);
    expect(await db.agentTickerSubscription.count({ where: { agentId } })).toBe(50);
  });

  it('sends inert fixed-content notices to every installation without tenant identities', async () => {
    const post = vi.spyOn(teamChat, 'postSystemNotice').mockResolvedValue(true);
    await db.agent.update({ where: { id: agentId }, data: { name: 'Role @all\nhttps://evil.example' } });
    await add(agentId, 'https://evil.example/@all', ctx(ownerId));
    expect(post).toHaveBeenCalledTimes(2);
    for (const [, , body] of post.mock.calls) {
      expect(body).toContain('added');
      expect(body).not.toMatch(/[@\r\n\x00-\x1f]|https?:\/\/|\]\(/i);
      expect(body).not.toContain(apps[0]);
      expect(body).not.toContain(apps[1]);
      expect(body).not.toContain(orgId);
    }
  });
  it('lets org OWNER and ADMIN edit; an App manager gets the same refusal as the shared Agent editor gate', async () => {
    vi.spyOn(teamChat, 'postSystemNotice').mockResolvedValue(true);
    expect(await add(agentId, 'Owner ticker', ctx(ownerId))).toMatchObject({ changed: true });
    expect(await add(agentId, 'Admin ticker', ctx(adminId))).toMatchObject({ changed: true });
    const c = ctx(appManagerId);
    const templateError = await error(M.createAgentTickerTemplate({}, { agentRef: agentId, input: { name: 'No', cadenceSeconds: 600 } }, c));
    const actual = await error(add(agentId, 'Forbidden', c));
    expect(actual).toEqual(templateError);
    expect((await Q.agentTickerSubscriptions({}, { agentRef: agentId }, ctx(ownerId))).map((x: any) => x.name)).not.toContain('Forbidden');
  });

  it('lets the user owner and platform admin manage a user-owned Agent', async () => {
    const owner = await user(4); const platform = await user(5, ['ADMIN']);
    const personal = await db.agent.create({ data: { id: generateId(), ownerUserId: owner.id, name: 'Personal role', urn: `role-personal-${generateId()}` } });
    expect(await add(personal.id, 'Owner choice', ctx(owner.id))).toMatchObject({ changed: true });
    expect(await add(personal.id, 'Admin choice', ctx(platform.id, ['ADMIN']))).toMatchObject({ changed: true });
  });

  it('announces each real list change in each installed App and reports a failure without rolling back', async () => {
    const post = vi.spyOn(teamChat, 'postSystemNotice').mockResolvedValue(true);
    expect(await add(agentId, 'Team tick', ctx(ownerId))).toEqual({ changed: true, announcementFailed: false });
    expect(post.mock.calls.map(c => c[1]).sort()).toEqual([...apps].sort());
    expect(post.mock.calls.every(c => c[2].includes('Team tick'))).toBe(true);
    post.mockClear();
    expect(await add(agentId, 'TEAM TICK', ctx(ownerId))).toEqual({ changed: false, announcementFailed: false });
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce(false);
    expect(await M.removeAgentTickerSubscription({}, { agentRef: agentId, name: 'team tick' }, ctx(ownerId))).toEqual({ changed: true, announcementFailed: true });
    expect(post).toHaveBeenCalledTimes(2);
    expect(await Q.agentTickerSubscriptions({}, { agentRef: agentId }, ctx(ownerId))).toEqual([]);
  });

  it('exposes MCP Agent-name tools and applies the same editor gate', async () => {
    vi.spyOn(teamChat, 'postSystemNotice').mockResolvedValue(true);
    const handlers = new Map<string, (args: any) => Promise<any>>();
    const fake = { tool: (name: string, _description: string, _shape: unknown, handler: (args: any) => Promise<any>) => handlers.set(name, handler) };
    registerTickerTools(fake as any, { db, auth: { userId: ownerId, roles: ['READER'] } as any });
    expect([...handlers.keys()]).toEqual(expect.arrayContaining([
      'hadron_agent_ticker_subscription_list', 'hadron_agent_ticker_subscription_add', 'hadron_agent_ticker_subscription_remove',
    ]));
    expect(handlers.has('hadron_ticker_subscribe')).toBe(false);
    const created = await handlers.get('hadron_agent_ticker_subscription_add')!({ agentRef: agentId, name: 'MCP tick' });
    expect(JSON.stringify(created)).toContain('Added');
    expect((await Q.agentTickerSubscriptions({}, { agentRef: agentId }, ctx(ownerId))).map((x: any) => x.name)).toContain('MCP tick');
    const denied = new Map<string, (args: any) => Promise<any>>();
    const other = { tool: (name: string, _description: string, _shape: unknown, handler: (args: any) => Promise<any>) => denied.set(name, handler) };
    registerTickerTools(other as any, { db, auth: { userId: appManagerId, roles: ['READER'] } as any });
    const refusal = await denied.get('hadron_agent_ticker_subscription_add')!({ agentRef: agentId, name: 'Forbidden' });
    expect(refusal.isError).toBe(true);
    expect((await Q.agentTickerSubscriptions({}, { agentRef: agentId }, ctx(ownerId))).map((x: any) => x.name)).not.toContain('Forbidden');
  });

  it('returns the same typed limit refusal through MCP', async () => {
    vi.spyOn(teamChat, 'postSystemNotice').mockResolvedValue(true);
    const handlers = new Map<string, (args: any) => Promise<any>>();
    registerTickerTools({ tool: (name: string, _description: string, _shape: unknown, handler: (args: any) => Promise<any>) => handlers.set(name, handler) } as any, { db, auth: { userId: ownerId, roles: ['READER'] } as any });
    const result = await handlers.get('hadron_agent_ticker_subscription_add')!({ agentRef: agentId, name: 'x'.repeat(65) });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('[agent_ticker_subscription_limit]');
  });


  it('does not give the Agent manager access to a foreign installation’s tasks, memories or events', async () => {
    vi.spyOn(teamChat, 'postSystemNotice').mockResolvedValue(true);
    const foreign = await db.organization.create({ data: { id: generateId(), name: 'Foreign', urn: 'role-foreign5793.com' } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: foreign.id, name: 'Foreign app', urn: `${foreign.urn}:app` } });
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    const memory = await db.memory.create({ data: { id: generateId(), organizationId: foreign.id, appId: app.id, class: 'app', name: 'Private app memory', urn: `${foreign.urn}:app:memory` } });
    const readState = async () => ({
      tasks: await mayReadAppTasks(ctx(ownerId), app.id),
      memory: (await getAccessibleMemoryIds(ctx(ownerId))).includes(memory.id),
      events: await error(Q.agentTeamEvents({}, { appRef: app.id }, ctx(ownerId))),
    });
    const before = await readState();
    expect(before.tasks).toBe(false);
    expect(before.memory).toBe(false);
    expect(before.events).not.toBeNull();
    await add(agentId, 'Foreign tick', ctx(ownerId));
    expect(await readState()).toEqual(before);
  });


  it('refuses writes under a worker session even when the holder manages the Agent', async () => {
    const result = await error(runAsActor({ workerId: generateId(), agentId: null }, () => add(agentId, 'No worker edit', ctx(ownerId))));
    expect(result?.code).toBe('AGENT_MANAGEMENT_WORKER_SESSION_REFUSED');
    expect(await Q.agentTickerSubscriptions({}, { agentRef: agentId }, ctx(ownerId))).toEqual([]);
  });

  it('enforces folded-name consistency even for direct database writers', async () => {
    await expect(db.agentTickerSubscription.create({ data: { agentId, name: 'Upper', normalizedName: 'UPPER' } })).rejects.toThrow();
    await expect(db.agentTickerSubscription.create({ data: { agentId, name: 'Upper', normalizedName: 'upper' } })).resolves.toMatchObject({ name: 'Upper' });
    await expect(db.agentTickerSubscription.create({ data: { agentId, name: 'upper', normalizedName: 'upper' } })).rejects.toThrow();
  });

});
