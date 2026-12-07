import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { resolvers } from './resolvers.js';
import type { Context } from '../../../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { setUpResetFixture, type ResetFixture } from '../../../../modules/team/test/contextResetFixture.js';
import { pendingTaskWakes } from '../../../../modules/proj/lib/agentTasks/taskWakes.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
const M = resolvers.Mutation as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
let f: ResetFixture;
const reject = (id: string) => f.asWorker(f.kit, () => M.rejectAgentTask({}, { taskRef: id, reason: { code: 'REFUSED' } }, ctx(f.holder.id)));
beforeEach(async () => { f = await setUpResetFixture(); });

describe('#6054 short-lived rejection', () => {
  it('asks the short-lived worker to end after its last task and wakes it for the ask', async () => {
    await db.agent.update({ where: { id: f.agentId }, data: { lifecycle: 'SHORT_LIVED' } });
    const t = await f.startedTask();
    await reject(t.id);
    const req = await db.taskSessionEndRequest.findFirstOrThrow({ where: { taskId: t.id, sessionId: f.session.id } });
    const e = await db.agentTeamEvent.findUniqueOrThrow({ where: { id: req.eventId } });
    expect(e.payload).toMatchObject({ lifecycle: 'SHORT_LIVED', cause: 'rejected' });
    expect(((await pendingTaskWakes(db, [f.kit.id], new Date())).get(f.kit.id) ?? [])).toEqual(expect.arrayContaining([expect.objectContaining({ event: 'END_SESSION', taskId: t.id })]));
  });
  it('does not ask a long-lived worker even when closeSessionWhenDone is true', async () => {
    await db.agent.update({ where: { id: f.agentId }, data: { lifecycle: 'LONG_LIVED' } });
    const t = await f.startedTask({ close: true });
    await reject(t.id);
    expect(await db.taskSessionEndRequest.count({ where: { taskId: t.id } })).toBe(0);
  });
  it('does not ask while another task remains assigned', async () => {
    await db.agent.update({ where: { id: f.agentId }, data: { lifecycle: 'SHORT_LIVED' } });
    const t = await f.startedTask();
    await db.agentTask.create({ data: { appId: f.app.id, title: 'Other', ownerUserId: f.manager.id, assigneeWorkerId: f.kit.id, status: 'pending', assignedAt: new Date() } });
    await reject(t.id);
    expect(await db.taskSessionEndRequest.count({ where: { taskId: t.id } })).toBe(0);
  });
  it('does not ask a short-lived worker marked leave-alone', async () => {
    await db.agent.update({ where: { id: f.agentId }, data: { lifecycle: 'SHORT_LIVED' } });
    await db.worker.update({ where: { id: f.kit.id }, data: { leaveAlone: true, leaveAloneReason: 'maintenance', leaveAloneAt: new Date() } });
    const t = await f.startedTask();
    await reject(t.id);
    expect(await db.taskSessionEndRequest.count({ where: { taskId: t.id } })).toBe(0);
  });

});
