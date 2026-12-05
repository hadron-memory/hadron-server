/**
 * #4856 (Holger's ruling (a), 2026-11-30; gate ruling on the builder question, issue comment of 2026-12-02 18:06Z):
 * a task whose owner states end conditions (AgentTask.endConditions: PR_FROZEN, SEATS_STARTED) finishes only once they
 * hold. The refusal is TASK_END_CONDITION_UNMET with extensions.conditions listing the unmet stated conditions only,
 * judged after the assignee, ended and started checks and before any write. Cancel and hand-back are unaffected, and
 * the platform's finishWithChild finish leaves such a parent started.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn() }));

const M = resolvers.Mutation as Record<string, (...args: any[]) => Promise<any>>;
const T = (resolvers as any).AgentTask as Record<string, (t: any) => any>;
const H = 'a'.repeat(40), H2 = 'b'.repeat(40);
const RECEIPT = 'https://example.test/pull/1#issuecomment-1';
let owner: any, author: any, reviewer: any, other: any, app: any;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const err = async (p: Promise<unknown>) => { try { await p; return null; } catch (e: any) { return e; } };
const row = (t: any) => db.agentTask.findUniqueOrThrow({ where: { id: t.id } });
const finishedEvents = (t: any) => db.agentTeamEvent.count({ where: { taskId: t.id, type: 'task.finished' } });

/** A build task the owner creates for the author, stating `endConditions`, started by the author. */
async function build(endConditions?: string[] | null, extra: Record<string, unknown> = {}) {
  const t = await M.createAgentTask!({}, { input: {
    appRef: app.id, title: 'Build', source: 'synthetic', assignee: { user: author.id }, closeSessionWhenDone: true,
    references: [{ kind: 'PULL_REQUEST', target: 'https://github.com/example/project/pull/1' }],
    ...(endConditions !== undefined ? { endConditions } : {}), ...extra,
  } }, ctx(owner.id));
  await M.startAgentTask!({}, { taskRef: t.id }, ctx(author.id));
  return t;
}
const schedule = (b: any, slots = ['local', 'blind']) => M.setReviewSchedule!({}, { taskRef: b.id, slots }, ctx(owner.id));
const freeze = (b: any, head = H) => M.freezePullRequestHead!({}, { taskRef: b.id, head }, ctx(author.id));
async function seat(b: any, slot: string, who = reviewer.id, head = H, supersedes?: string) {
  const t = await M.createAgentTask!({}, { input: { parentTaskRef: b.id, title: slot, assignee: { user: who }, source: 'synthetic' } }, ctx(author.id));
  await M.assignReviewSeat!({}, { taskRef: t.id, slot, head, supersedes }, ctx(author.id));
  return t;
}
const start = (t: any, who = reviewer.id) => M.startAgentTask!({}, { taskRef: t.id }, ctx(who));
const finish = (t: any, who = author.id, outcome = 'succeeded') => M.finishAgentTask!({}, { taskRef: t.id, result: { outcome } }, ctx(who));

beforeEach(async () => {
  await cleanDb(db);
  [owner, author, reviewer, other] = await Promise.all(['owner', 'author', 'reviewer', 'other']
    .map((h) => db.user.create({ data: { handle: `${h}-${generateId().slice(-6)}`, roles: ['READER'] } })));
  const org = await db.organization.create({ data: { name: 'EndCond4856', urn: `endcond-${generateId()}.test` } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'EndCond4856', urn: `${org.urn}:app` } });
  for (const u of [owner, author, reviewer, other]) await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
});

describe('#4856 the stated end condition is stored and read', () => {
  it('a create states the conditions; AgentTask.endConditions answers them in the closed order; none states []', async () => {
    const t = await build(['SEATS_STARTED', 'PR_FROZEN']);
    expect((await row(t)).endConditions).toEqual(['pr_frozen', 'seats_started']);
    expect(T.endConditions!(await row(t))).toEqual(['PR_FROZEN', 'SEATS_STARTED']);
    const none = await build();
    expect(T.endConditions!(await row(none))).toEqual([]);
  });

  it('refuses an unknown or repeated condition with BAD_USER_INPUT and writes nothing', async () => {
    const before = await db.agentTask.count();
    expect((await err(build(['PR_MERGED'])))?.extensions?.code).toBe('BAD_USER_INPUT');
    expect((await err(build(['pr_frozen'])))?.extensions?.code).toBe('BAD_USER_INPUT');
    expect((await err(build(['PR_FROZEN', 'PR_FROZEN'])))?.extensions?.code).toBe('BAD_USER_INPUT');
    expect((await err(build('PR_FROZEN' as any)))?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(await db.agentTask.count()).toBe(before);
  });

  it('the database refuses a word outside the set (chk_agent_tasks_end_conditions)', async () => {
    const t = await build();
    // Judged on the structured error, not the message: Prisma's message quotes the calling source line.
    const bad = async (sql: string) => {
      const e: any = await err(db.$executeRawUnsafe(sql, t.id));
      return { state: e?.meta?.code ?? null, names: String(e?.meta?.message ?? '').includes('chk_agent_tasks_end_conditions') };
    };
    expect(await bad(`UPDATE agent_tasks SET end_conditions = ARRAY['pr_merged'] WHERE id = $1`)).toEqual({ state: '23514', names: true });
    expect(await bad(`UPDATE agent_tasks SET end_conditions = ARRAY[NULL]::text[] WHERE id = $1`)).toEqual({ state: '23514', names: true });
    expect(await err(db.$executeRawUnsafe(`UPDATE agent_tasks SET end_conditions = ARRAY['seats_started'] WHERE id = $1`, t.id))).toBeNull();
  });

  it('the owner sets and clears them on update; the assignee alone is refused TASK_NOT_OWNER and nothing changes', async () => {
    const t = await build();
    await M.updateAgentTask!({}, { taskRef: t.id, input: { endConditions: ['PR_FROZEN'] } }, ctx(owner.id));
    expect((await row(t)).endConditions).toEqual(['pr_frozen']);
    expect((await err(M.updateAgentTask!({}, { taskRef: t.id, input: { endConditions: [] } }, ctx(author.id))))?.extensions?.code).toBe('TASK_NOT_OWNER');
    expect((await row(t)).endConditions).toEqual(['pr_frozen']);
    await M.updateAgentTask!({}, { taskRef: t.id, input: { endConditions: null } }, ctx(owner.id));
    expect((await row(t)).endConditions).toEqual([]);
  });

  it('a clone keeps the source conditions unless it names its own', async () => {
    const t = await build(['PR_FROZEN']);
    const kept = await M.cloneAgentTask!({}, { taskRef: t.id, input: {} }, ctx(owner.id));
    expect((await row(kept)).endConditions).toEqual(['pr_frozen']);
    const set = await M.cloneAgentTask!({}, { taskRef: t.id, input: { endConditions: ['SEATS_STARTED'] } }, ctx(owner.id));
    expect((await row(set)).endConditions).toEqual(['seats_started']);
  });

  it('on a clone only the source\'s owner chain names conditions: its assignee is refused TASK_NOT_OWNER and keeps them by omission (LOCAL F1)', async () => {
    const t = await build(['PR_FROZEN']);
    const before = await db.agentTask.count();
    for (const endConditions of [[], ['SEATS_STARTED'], ['PR_FROZEN']]) {
      expect((await err(M.cloneAgentTask!({}, { taskRef: t.id, input: { endConditions } }, ctx(author.id))))?.extensions?.code).toBe('TASK_NOT_OWNER');
    }
    expect(await db.agentTask.count()).toBe(before);
    for (const input of [{}, { endConditions: null }]) {
      const kept = await M.cloneAgentTask!({}, { taskRef: t.id, input }, ctx(author.id));
      expect((await row(kept)).endConditions).toEqual(['pr_frozen']);
    }
    expect((await row(t)).endConditions).toEqual(['pr_frozen']);
  });

  it('the clone override is judged again under the write transaction: a manager demoted after the first check is refused (LOCAL delta F1)', async () => {
    const t = await build(['PR_FROZEN']);
    await db.orgMember.create({ data: { organizationId: app.organizationId, userId: other.id, role: 'ADMIN' } });
    // Control: the org ADMIN manages the App, so it may set a clone's conditions.
    const ok = await M.cloneAgentTask!({}, { taskRef: t.id, input: { endConditions: [] } }, ctx(other.id));
    expect((await row(ok)).endConditions).toEqual([]);
    // Demote it after the unlocked check and before the write transaction opens (a controlled interleaving).
    const original = db.$transaction.bind(db);
    const spy = vi.spyOn(db, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
      await db.orgMember.updateMany({ where: { organizationId: app.organizationId, userId: other.id }, data: { role: 'READER' } });
      return (original as (...a: unknown[]) => unknown)(...args);
    }) as never);
    try {
      const before = await db.agentTask.count();
      expect((await err(M.cloneAgentTask!({}, { taskRef: t.id, input: { endConditions: [] } }, ctx(other.id))))?.extensions?.code).toBe('TASK_NOT_OWNER');
      expect(spy).toHaveBeenCalled();
      expect(await db.agentTask.count()).toBe(before);
    } finally {
      spy.mockRestore();
    }
    expect((await row(t)).endConditions).toEqual(['pr_frozen']);
  });

  it('a stored list the CHECK admits reordered or repeated reads, clones and refuses in the canonical form (blind P2)', async () => {
    const t = await build(['PR_FROZEN']);
    // The write doors store the canonical list; only raw SQL can store this, and the CHECK admits it.
    await db.$executeRawUnsafe(`UPDATE agent_tasks SET end_conditions = ARRAY['seats_started','pr_frozen','seats_started'] WHERE id = $1`, t.id);
    expect(T.endConditions!(await row(t))).toEqual(['PR_FROZEN', 'SEATS_STARTED']);
    const kept = await M.cloneAgentTask!({}, { taskRef: t.id, input: {} }, ctx(owner.id));
    expect((await row(kept)).endConditions).toEqual(['pr_frozen', 'seats_started']);
    expect((await err(finish(t)))?.extensions?.conditions).toEqual(['PR_FROZEN', 'SEATS_STARTED']);
  });
});

describe('#4856 PR_FROZEN', () => {
  it('not frozen: finish is refused TASK_END_CONDITION_UNMET naming PR_FROZEN; the task stays started, no session-end ask', async () => {
    const t = await build(['PR_FROZEN']);
    const e = await err(finish(t));
    expect(e?.extensions?.code).toBe('TASK_END_CONDITION_UNMET');
    expect(e?.extensions?.conditions).toEqual(['PR_FROZEN']);
    expect((await row(t)).status).toBe('started');
    expect(await finishedEvents(t)).toBe(0);
  });

  it('a worker assignee with closeSessionWhenDone: the refusal asks no session end; the later finish does', async () => {
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: app.organizationId, urn: `${app.urn}:agent`, name: 'Agent' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Sam', slug: 'sam', role: 'server-engineer', heldByUserId: author.id } });
    const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: w.id, userId: author.id, tool: 'vitest', role: 'server-engineer' } });
    const asSam = <R>(fn: (c: Context) => Promise<R>) =>
      runAsActor({ workerId: w.id, agentId: agent.id, userId: author.id }, () => fn({ ...ctx(author.id), sessionId: session.id } as Context));
    const t = await M.createAgentTask!({}, { input: { appRef: app.id, title: 'Build', source: 'synthetic', assignee: { worker: w.id }, closeSessionWhenDone: true, endConditions: ['PR_FROZEN'], references: [{ kind: 'PULL_REQUEST', target: 'https://github.com/example/project/pull/2' }] } }, ctx(owner.id));
    await asSam((c) => M.startAgentTask!({}, { taskRef: t.id }, c));
    const requests = () => db.taskSessionEndRequest.count({ where: { taskId: t.id } });
    const e = await err(asSam((c) => M.finishAgentTask!({}, { taskRef: t.id, result: { outcome: 'succeeded' } }, c)));
    expect(e?.extensions?.code).toBe('TASK_END_CONDITION_UNMET');
    expect((await row(t)).status).toBe('started');
    expect(await requests()).toBe(0);
    await M.setReviewSchedule!({}, { taskRef: t.id, slots: ['local'] }, ctx(owner.id));
    await asSam((c) => M.freezePullRequestHead!({}, { taskRef: t.id, head: H }, c));
    await asSam((c) => M.finishAgentTask!({}, { taskRef: t.id, result: { outcome: 'succeeded' } }, c));
    expect((await row(t)).status).toBe('finished');
    expect(await requests()).toBe(1);
  });

  it('frozen: finish succeeds as today', async () => {
    const t = await build(['PR_FROZEN']);
    await schedule(t); await freeze(t);
    await finish(t);
    expect((await row(t)).status).toBe('finished');
  });
});

describe('#4856 SEATS_STARTED', () => {
  it('no frozen head (with or without a schedule): refused naming SEATS_STARTED', async () => {
    const t = await build(['SEATS_STARTED']);
    expect((await err(finish(t)))?.extensions?.conditions).toEqual(['SEATS_STARTED']);
    await schedule(t);
    expect((await err(finish(t)))?.extensions?.conditions).toEqual(['SEATS_STARTED']);
  });

  it('a frozen head with no schedule: refused naming SEATS_STARTED (blind P3, QA F1)', async () => {
    const t = await build(['SEATS_STARTED']);
    await freeze(t);
    expect((await err(finish(t)))?.extensions?.conditions).toEqual(['SEATS_STARTED']);
    expect((await row(t)).status).toBe('started');
  });

  it('a scheduled slot with no seat, or a seat not started, is refused; every seat started or finished succeeds', async () => {
    const t = await build(['SEATS_STARTED']);
    await schedule(t); await freeze(t);
    const local = await seat(t, 'local');
    await start(local);
    // blind has no seat yet
    expect((await err(finish(t)))?.extensions?.code).toBe('TASK_END_CONDITION_UNMET');
    const blind = await seat(t, 'blind', other.id);
    // blind is bound but pending
    expect((await err(finish(t)))?.extensions?.conditions).toEqual(['SEATS_STARTED']);
    await start(blind, other.id);
    await M.recordReviewVerdict!({}, { taskRef: blind.id, head: H, verdict: 'APPROVE', receipt: RECEIPT }, ctx(other.id));
    await finish(blind, other.id, 'reviewed');
    await finish(t);
    expect((await row(t)).status).toBe('finished');
  });

  it('a seat bound at an older head does not count after a re-freeze', async () => {
    const t = await build(['SEATS_STARTED']);
    await schedule(t, ['local']); await freeze(t);
    const local = await seat(t, 'local'); await start(local);
    await freeze(t, H2);
    expect((await err(finish(t)))?.extensions?.conditions).toEqual(['SEATS_STARTED']);
    const next = await seat(t, 'local', other.id, H2, local.id); await start(next, other.id);
    await finish(t);
    expect((await row(t)).status).toBe('finished');
  });

  it('a superseded seat is not the slot\'s seat: its replacement must be started', async () => {
    const t = await build(['SEATS_STARTED']);
    await schedule(t, ['local']); await freeze(t);
    const old = await seat(t, 'local'); await start(old);
    await seat(t, 'local', other.id, H, old.id);
    expect((await err(finish(t)))?.extensions?.conditions).toEqual(['SEATS_STARTED']);
  });
});

describe('#4856 both, none, order and the doors left open', () => {
  it('both stated and neither holds: one refusal lists both, in order; both hold: finish succeeds', async () => {
    const t = await build(['SEATS_STARTED', 'PR_FROZEN']);
    const e = await err(finish(t));
    expect(e?.extensions?.conditions).toEqual(['PR_FROZEN', 'SEATS_STARTED']);
    expect(Object.keys(e?.extensions ?? {}).sort()).toEqual(['code', 'conditions', 'taskId']);
    await schedule(t, ['local']); await freeze(t);
    expect((await err(finish(t)))?.extensions?.conditions).toEqual(['SEATS_STARTED']);
    const s = await seat(t, 'local'); await start(s);
    await finish(t);
    expect((await row(t)).status).toBe('finished');
  });

  it('no end condition stated: finish unchanged', async () => {
    const t = await build();
    await finish(t);
    expect((await row(t)).status).toBe('finished');
  });

  it('order: a caller who is not the assignee gets TASK_NOT_ASSIGNEE, not the end-condition refusal', async () => {
    const t = await build(['PR_FROZEN']);
    expect((await err(finish(t, other.id)))?.extensions?.code).toBe('TASK_NOT_ASSIGNEE');
    expect((await err(finish(t, owner.id)))?.extensions?.code).toBe('TASK_NOT_ASSIGNEE');
  });

  it('order: an unstarted task is refused TASK_INVALID_TRANSITION first', async () => {
    const t = await M.createAgentTask!({}, { input: { appRef: app.id, title: 'B', source: 'synthetic', assignee: { user: author.id }, endConditions: ['PR_FROZEN'] } }, ctx(owner.id));
    expect((await err(finish(t)))?.extensions?.code).toBe('TASK_INVALID_TRANSITION');
  });

  it('cancel and hand-back stay open to a task whose condition does not hold', async () => {
    const a = await build(['PR_FROZEN']);
    await M.cancelAgentTask!({}, { taskRef: a.id }, ctx(owner.id));
    expect((await row(a)).status).toBe('cancelled');
    const b = await build(['PR_FROZEN', 'SEATS_STARTED']);
    await M.handBackAgentTask!({}, { taskRef: b.id, reason: { code: 'CANNOT_DO' } }, ctx(author.id));
    expect((await row(b)).status).toBe('pending');
  });
});

describe('#4856 the finishWithChild automatic finish (gate ruling Q4)', () => {
  it('a marked parent whose stated condition does not hold stays started when its last child finishes', async () => {
    const parent = await build(['PR_FROZEN'], { finishWithChild: true });
    const child = await M.createAgentTask!({}, { input: { parentTaskRef: parent.id, title: 'c', source: 'synthetic', assignee: { user: other.id } } }, ctx(author.id));
    await start(child, other.id);
    await finish(child, other.id);
    expect((await row(child)).status).toBe('finished');
    expect((await row(parent)).status).toBe('started');
  });

  it('a marked parent whose condition holds is finished by its last child, as #5910', async () => {
    const parent = await build(['PR_FROZEN'], { finishWithChild: true });
    await schedule(parent, ['local']); await freeze(parent);
    const child = await M.createAgentTask!({}, { input: { parentTaskRef: parent.id, title: 'c', source: 'synthetic', assignee: { user: other.id } } }, ctx(author.id));
    await start(child, other.id);
    await finish(child, other.id);
    expect((await row(parent)).status).toBe('finished');
  });
});
