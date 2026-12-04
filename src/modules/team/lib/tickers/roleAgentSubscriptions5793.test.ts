/** #5793: Agent ticker names resolve per App and feed the existing wake rules. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn() }));
vi.mock('../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn() }));
const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
let ctx: Context;
let orgId: string;
let agentId: string;
let apps: string[];
let workers: string[];

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Role wake', urn: 'role-wake5793.com' } });
  orgId = org.id;
  const admin = await db.user.create({ data: { id: generateId(), githubId: 579303, githubUsername: 'role-wake-admin' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  ctx = { db, userId: admin.id, roles: ['READER'] } as Context;
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Wake role', personaRole: 'worker' }, ctx);
  agentId = agent.id;
  apps = [];
  workers = [];
  for (const n of [1, 2]) {
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: `Team ${n}`, urn: `${org.urn}:team-${n}` } });
    apps.push(app.id);
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId, name: `Worker ${n}`, slug: `worker-${n}` } });
    workers.push(w.id);
  }
});
const add = (name: string, id = agentId) => M.addAgentTickerSubscription({}, { agentRef: id, name }, ctx);
const ticker = (appId: string, name: string) => db.ticker.create({ data: { id: generateId(), appId, name, slug: `tick-${generateId().slice(-8)}`, ownerUserId: ctx.userId!, tickCode: 'tick.role-test', cadenceSeconds: 600, anchorAt: new Date(Date.now() - 3_600_000), reasons: ['every-tick'] } });
const due = (appRef: string) => Q.dueWakes({}, { appRef, preview: true }, ctx);

describe('#5793 role-Agent subscriptions in wakes', () => {
  it('does not wake for a disabled or deleted matching ticker', async () => {
    const t = await ticker(apps[0]!, 'Dormant');
    await add('Dormant');
    expect((await due(apps[0]!)).wakes).toHaveLength(1);
    await db.ticker.update({ where: { id: t.id }, data: { enabled: false } });
    expect((await due(apps[0]!)).wakes).toEqual([]);
    await db.ticker.update({ where: { id: t.id }, data: { enabled: true, deletedAt: new Date() } });
    expect((await due(apps[0]!)).wakes).toEqual([]);
  });

  it('stops waking an uninstalled Agent in that App while it remains installed elsewhere', async () => {
    await ticker(apps[0]!, 'Pulse');
    await ticker(apps[1]!, 'Pulse');
    await add('Pulse');
    expect((await due(apps[0]!)).wakes).toHaveLength(1);
    await db.appAgent.deleteMany({ where: { appId: apps[0]!, agentId } });
    expect((await due(apps[0]!)).wakes).toEqual([]);
    expect((await due(apps[1]!)).wakes).toHaveLength(1);
  });

  it('does not inherit names through a deleted parent Agent', async () => {
    const parent = await M.createAgent({}, { orgRef: orgId, name: 'Deleted parent', personaRole: 'parent' }, ctx);
    await db.agent.update({ where: { id: agentId }, data: { extendsAgentId: parent.id } });
    await ticker(apps[0]!, 'Inherited');
    await add('Inherited', parent.id);
    expect((await due(apps[0]!)).wakes).toHaveLength(1);
    await db.agent.update({ where: { id: parent.id }, data: { deletedAt: new Date() } });
    expect((await due(apps[0]!)).wakes).toEqual([]);
  });

  it('acknowledges an Agent-derived wake without a per-worker subscription', async () => {
    const t = await ticker(apps[0]!, 'Ack');
    await add('Ack');
    expect(await db.tickerSubscription.count({ where: { tickerId: t.id } })).toBe(0);
    const page = await Q.dueWakes({}, { appRef: apps[0]! }, ctx);
    expect(page.wakes).toHaveLength(1);
    expect(await M.acknowledgeWakes({}, { proofs: [page.wakes[0].proof] }, ctx)).toEqual({ acknowledged: 1, unchanged: 0 });
    const delivered = await db.workerDeliveryTick.findUniqueOrThrow({ where: { workerId_tickerId: { workerId: workers[0]!, tickerId: t.id } } });
    expect(delivered.lastAckedTick).toBeGreaterThan(0);
    await db.workerDeliveryTick.update({ where: { workerId_tickerId: { workerId: workers[0]!, tickerId: t.id } }, data: { ackedAt: new Date(Date.now() - 3_600_000) } });
    await db.workerWakeAck.updateMany({ data: { ackedAt: new Date(Date.now() - 3_600_000) } });
    expect((await due(apps[0]!)).wakes).toEqual([]);
  });

  it('resolves case-insensitively in each installed App and wakes every worker without cross-App ticker IDs', async () => {
    const a = await ticker(apps[0]!, 'Team Tick');
    const b = await ticker(apps[1]!, 'TEAM TICK');
    const extra = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: apps[0]!, agentId, name: 'Extra', slug: 'extra' } });
    await add('team tick');
    const first = await due(apps[0]!);
    const second = await due(apps[1]!);
    expect(first.wakes.map((w: any) => w.worker.id).sort()).toEqual([workers[0], extra.id].sort());
    expect(second.wakes.map((w: any) => w.worker.id)).toEqual([workers[1]]);
    expect(JSON.stringify(first)).toContain(a.id);
    expect(JSON.stringify(first)).not.toContain(b.id);
    expect(JSON.stringify(second)).toContain(b.id);
    expect(JSON.stringify(second)).not.toContain(a.id);
  });

  it('ignores a missing name and merges legacy subscriptions without duplicate ticks', async () => {
    const t = await ticker(apps[0]!, 'Pulse');
    await add('missing');
    expect((await due(apps[0]!)).wakes).toEqual([]);
    await add('PULSE');
    await db.tickerSubscription.create({ data: { id: generateId(), workerId: workers[0]!, tickerId: t.id } });
    const page = await due(apps[0]!);
    const ticks = page.wakes[0].reasons.filter((r: any) => r.kind === 'TICK');
    expect(ticks).toHaveLength(1);
  });

  it('inherits names from the parent and preserves per-worker pause and short-lived session rules', async () => {
    const parent = await M.createAgent({}, { orgRef: orgId, name: 'Parent role', personaRole: 'parent' }, ctx);
    await db.agent.update({ where: { id: agentId }, data: { extendsAgentId: parent.id } });
    await ticker(apps[0]!, 'Inherited');
    await add('Inherited', parent.id);
    expect((await due(apps[0]!)).wakes).toHaveLength(1);
    await add('INHERITED');
    expect((await due(apps[0]!)).wakes[0].reasons.filter((r: any) => r.kind === 'TICK')).toHaveLength(1);
    await db.workerWakeSettings.create({ data: { workerId: workers[0]!, pausedUntil: new Date(Date.now() + 60_000) } });
    expect((await due(apps[0]!)).wakes).toEqual([]);
    await db.workerWakeSettings.delete({ where: { workerId: workers[0]! } });
    await db.agent.update({ where: { id: agentId }, data: { lifecycle: 'SHORT_LIVED' } });
    expect((await due(apps[0]!)).wakes).toEqual([]);
  });

  it('still applies the App budget and wake floor to Agent-derived ticks', async () => {
    const t = await ticker(apps[0]!, 'Budgeted');
    await add('Budgeted');
    await db.app.update({ where: { id: apps[0]! }, data: { wakeDailyBudget: 0 } });
    const exhausted = await Q.dueWakes({}, { appRef: apps[0]! }, ctx);
    expect(exhausted.status).toBe('WAKE_BUDGET_EXHAUSTED');
    expect(exhausted.wakes).toEqual([]);
    await db.app.update({ where: { id: apps[0]! }, data: { wakeDailyBudget: 100 } });
    await db.workerDeliveryTick.create({ data: { workerId: workers[0]!, tickerId: t.id, lastAckedTick: 0, ackedAt: new Date() } });
    expect((await due(apps[0]!)).wakes).toEqual([]);
    await db.workerDeliveryTick.updateMany({ where: { workerId: workers[0]! }, data: { ackedAt: new Date(Date.now() - 3_600_000) } });
    expect((await due(apps[0]!)).wakes).toHaveLength(1);
  });


  it('uses the database case fold for non-ASCII ticker names', async () => {
    await ticker(apps[0]!, 'Älarm');
    await add('ÄLARM');
    expect((await due(apps[0]!)).wakes.map((w: any) => w.worker.id)).toEqual([workers[0]]);
  });

});
