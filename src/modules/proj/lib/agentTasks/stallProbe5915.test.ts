/**
 * #5915 — the optional liveness probe (Holger, 2026-12-02; cor:agt:060:11, Proposed). Off unless the App's `properties` carry
 * `stallProbe: true`. When the stall rules mark a worker, ONE probe goes to the App's team chat per quiet period; any Hadron
 * call by the worker is the response and clears the mark (the existing rule, cor:agt:050:12 and 060:11); a worker driven
 * inside the window is never probed; and nothing crosses Apps.
 *
 * Real clocks: the chat's own timestamps are the database's, so every scenario time here is relative to the real now.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { taskStallTick } from '../../jobs/taskStallEvaluator.js';
import { probeBody, probeStalledWorkers } from './stallProbe.js';
import { lockWorkerNames } from '../../../platform/lib/workerName.js';
import { umbrellaProjectOf } from '../../../../shared/test/umbrellaProject.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as any;
const MIN = 60_000;
const ago = (min: number, base = Date.now()) => new Date(base - min * MIN);

type Side = { app: { id: string }; channel: { id: string }; anne: { id: string }; rook: { id: string }; ada: { id: string } };
let admin: { id: string };
let A: Side;
let B: Side;
let agentId: string;

async function makeSide(label: string, properties: unknown): Promise<Side> {
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: `Probe ${label}`, urn: `probe5915-${label}-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: `Team Agent ${label}` }, { db, userId: admin.id, roles: ['READER'] } as Context);
  agentId = agent.id;
  const app = await db.app.create({
    data: { organizationId: org.id, name: `Team ${label}`, urn: `${org.urn}:team`, ...(properties === undefined ? {} : { properties: properties as never }) },
    select: { id: true },
  });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
  });
  const channel = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: admin.id, asDefaultOfAppId: app.id })).channel;
  const w = (name: string) => db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name, slug: name.toLowerCase() }, select: { id: true } });
  return { app, channel, anne: await w('Anne'), rook: await w('Rook'), ada: await w('Ada') };
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  admin = await db.user.create({ data: { githubId: 600_000 + n, githubUsername: `pr-admin-${n}`, roles: ['READER'] }, select: { id: true } });
  A = await makeSide('a', { stallProbe: true });
  B = await makeSide('b', {});
});

/** A started ordinary task (under an umbrella project) of `w`, started `startedAgo` minutes ago, its worker last active then. */
async function stalledWork(side: Side, w: { id: string }, startedAgo: number, base = Date.now()) {
  const parent = await umbrellaProjectOf(db, side.app.id, side.ada.id, ago(startedAgo + 60, base));
  const t = await db.agentTask.create({
    data: { appId: side.app.id, title: 'Work', createdAt: ago(startedAgo + 10, base), ownerWorkerId: side.ada.id, assigneeWorkerId: w.id, assignedAt: ago(startedAgo + 5, base), status: 'started', startedAt: ago(startedAgo, base), parentTaskId: parent },
    select: { id: true },
  });
  return t;
}
const driven = (side: Side, w: { id: string }, at: Date) =>
  db.session.create({ data: { id: generateId(), appId: side.app.id, workerId: w.id, agentId, startedAt: at, updatedAt: at } });
/** The probe lines of a team chat (the chat also carries the platform's other notices, such as the dark-worker line). */
const probes = (side: Side) => db.node.findMany({ where: { messageChannelId: side.channel.id, nodeType: 'chat-message', content: { contains: 'liveness probe' } }, orderBy: { createdAt: 'asc' } }) as Promise<any[]>;
const stalledRow = (w: { id: string }) => db.workerAvailability.findUnique({ where: { workerId: w.id } });

describe('#5915 the liveness probe', () => {
  it.each([[{}], [{ stallProbe: false }], [{ stallProbe: 'true' }], [{ stallProbe: 1 }], [{ other: true }]])(
    '(a) setting off (%j): no probe, though the worker is marked',
    async (props) => {
      await db.app.update({ where: { id: A.app.id }, data: { properties: props as never } });
      await stalledWork(A, A.anne, 200);
      await driven(A, A.anne, ago(200));
      await taskStallTick(db, new Date());
      expect(await stalledRow(A.anne)).toMatchObject({ state: 'unavailable', reason: 'stalled' });
      expect(await probes(A)).toEqual([]);
    },
  );

  it('(b) setting on: exactly one probe per episode, mentioning only that worker, and not a second on the next tick', async () => {
    await stalledWork(A, A.anne, 200);
    await driven(A, A.anne, ago(200));
    const now = new Date();
    await taskStallTick(db, now);
    await taskStallTick(db, new Date(now.getTime() + MIN));
    await taskStallTick(db, new Date(now.getTime() + 2 * MIN));
    const lines = await probes(A);
    expect(lines).toHaveLength(1);
    expect(lines[0].content).toBe(probeBody('Anne', 'anne'));
    expect(lines[0].data).toMatchObject({ mentions: ['anne'], authorSystem: true }); // mentions only that worker, posted by the platform
  });

  it("(c) a worker's Hadron call after the probe clears her mark and nobody else's", async () => {
    await stalledWork(A, A.anne, 200);
    await stalledWork(A, A.rook, 200);
    await driven(A, A.anne, ago(200));
    await driven(A, A.rook, ago(200));
    await taskStallTick(db, new Date());
    expect((await probes(A)).map((p) => p.content).sort()).toEqual([probeBody('Anne', 'anne'), probeBody('Rook', 'rook')].sort());
    await driven(A, A.anne, new Date(Date.now() + 1)); // Anne answers: any Hadron call
    await taskStallTick(db, new Date(Date.now() + 2 * MIN));
    expect(await stalledRow(A.anne)).toMatchObject({ state: 'available', reason: null });
    expect(await stalledRow(A.rook)).toMatchObject({ state: 'unavailable', reason: 'stalled' });
    expect(await probes(A)).toHaveLength(2); // no second probe for Rook, none for the answered Anne
  });

  it('(d) a worker driven inside the window gets no probe', async () => {
    // Assigned, not started, past the not-started window: the stall rule marks her at the pass; but she acted 10 minutes ago.
    await db.agentTask.create({
      data: { appId: A.app.id, title: 'Pending', createdAt: ago(60), ownerWorkerId: A.ada.id, assigneeWorkerId: A.anne.id, assignedAt: ago(40), status: 'pending' },
    });
    await driven(A, A.anne, ago(10));
    await taskStallTick(db, new Date());
    expect(await stalledRow(A.anne)).toMatchObject({ state: 'unavailable', reason: 'stalled' });
    expect(await probes(A)).toEqual([]);
  });

  it('(e) a new episode gets a new probe', async () => {
    const t1 = await stalledWork(A, A.anne, 200);
    await driven(A, A.anne, ago(200));
    await taskStallTick(db, new Date());
    expect(await probes(A)).toHaveLength(1);
    await driven(A, A.anne, new Date(Date.now() + 1)); // she answers
    await taskStallTick(db, new Date(Date.now() + MIN));
    expect(await stalledRow(A.anne)).toMatchObject({ state: 'available' });
    // Hours later the same worker is stalled again on new work: a new episode, a new probe.
    const later = new Date(Date.now() + 6 * 60 * MIN);
    await db.agentTask.update({ where: { id: t1.id }, data: { status: 'finished', finishedAt: new Date(), resultOutcome: 'succeeded' } });
    await stalledWork(A, A.anne, 120, later.getTime());
    await taskStallTick(db, later);
    expect(await probes(A)).toHaveLength(2);
  });

  it('(f) nothing crosses Apps: an App with the setting off posts nothing, and the probe lands only in its own chat', async () => {
    await stalledWork(A, A.anne, 200);
    await stalledWork(B, B.anne, 200);
    await driven(A, A.anne, ago(200));
    await driven(B, B.anne, ago(200));
    await taskStallTick(db, new Date());
    expect(await stalledRow(B.anne)).toMatchObject({ state: 'unavailable', reason: 'stalled' }); // marked
    expect(await probes(B)).toEqual([]); // the setting is off there
    expect(await probes(A)).toHaveLength(1);
    expect((await probes(A))[0].content).toBe(probeBody('Anne', 'anne'));
  });

  it('a mark set by anyone but the stall rule is never probed', async () => {
    await db.workerAvailability.create({ data: { workerId: A.anne.id, state: 'unavailable', reason: 'stalled', setBy: 'worker', setAt: ago(200) } });
    await taskStallTick(db, new Date());
    expect(await probes(A)).toEqual([]);
  });
  /** A worker of the App A with an exact name and slug, stalled and quiet. */
  async function quietStalled(name: string, slug: string) {
    const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: A.app.id, agentId, name, slug }, select: { id: true } });
    await stalledWork(A, w, 200);
    await driven(A, w, ago(200));
    return w;
  }

  it('(g) the dedupe key is per worker: names that collide after plainName still each get their probe (blind P2)', async () => {
    await quietStalled('A_b', 'a-b-1'); // token a_b, plain name "A b"
    await quietStalled('A(b)', 'a-b-2'); // token a-b, plain name "A b"
    await taskStallTick(db, new Date());
    const lines = await probes(A);
    expect(lines).toHaveLength(2);
    expect(new Set(lines.map((l) => l.content)).size).toBe(2);
  });

  it('(h) a person who copies the probe text does not suppress the platform probe (local P2)', async () => {
    await stalledWork(A, A.anne, 200);
    await driven(A, A.anne, ago(200));
    await taskStallTick(db, new Date());
    const [first] = await probes(A);
    // Turn the posted line into a person-authored copy of the same text.
    await db.node.update({ where: { id: first.id }, data: { data: { authorUserId: admin.id, authorName: 'someone', mentions: [] } as never } });
    await taskStallTick(db, new Date(Date.now() + MIN));
    const lines = await probes(A);
    expect(lines).toHaveLength(2);
    expect(lines.filter((l) => l.data?.authorSystem === true)).toHaveLength(1);
  });

  it('(i) a shared or missing mention token is never probed, and nothing is posted that could page anyone (local P2)', async () => {
    await quietStalled('Anne!', 'anne-2'); // token "anne": shared with Anne
    await quietStalled('!!!', 'bang'); // no token: unaddressable
    await stalledWork(A, A.anne, 200);
    await driven(A, A.anne, ago(200));
    await taskStallTick(db, new Date());
    expect(await probes(A)).toEqual([]); // Anne's token is shared with "Anne!", so she is not probed either
    // Nobody is paged: the chat holds no platform-authored line that mentions anyone.
    const mentioning = (await db.node.findMany({ where: { messageChannelId: A.channel.id, nodeType: 'chat-message' } })).filter((n: any) => n.data?.authorSystem === true && (n.data?.mentions ?? []).length > 0);
    expect(mentioning).toEqual([]);
  });

  it('(j) an unambiguous token is probed and addresses only that worker', async () => {
    await stalledWork(A, A.rook, 200);
    await driven(A, A.rook, ago(200));
    await taskStallTick(db, new Date());
    const lines = await probes(A);
    expect(lines).toHaveLength(1);
    expect(lines[0].data.mentions).toEqual(['rook']);
  });
  it("(k) one App's probe line never counts as outstanding in another App, even with the identical text (sec10 P3)", async () => {
    await db.app.update({ where: { id: B.app.id }, data: { properties: { stallProbe: true } as never } });
    await stalledWork(A, A.anne, 200);
    await stalledWork(B, B.anne, 200);
    await driven(A, A.anne, ago(200));
    await driven(B, B.anne, ago(200));
    await taskStallTick(db, new Date());
    // Both Apps have an "Anne" (slug anne): the two lines are the same text, and each chat gets its own.
    expect(await probes(A)).toHaveLength(1);
    expect(await probes(B)).toHaveLength(1);
    expect((await probes(A))[0].content).toBe((await probes(B))[0].content);
  });

  it(`(l) three passes at once post one probe (sec10 P3: the CHAT APPEND LOCK, taken by postToChannelRoot around the claim, is what enforces one probe; the per-worker advisory lock is defense in depth and its removal is an equivalent mutant)`, async () => {
    await db.workerAvailability.create({ data: { workerId: A.anne.id, state: 'unavailable', reason: 'stalled', setBy: 'stall-rule', setAt: ago(200) } });
    const now = new Date();
    const posted = await Promise.all([probeStalledWorkers(db, now), probeStalledWorkers(db, now), probeStalledWorkers(db, now)]);
    expect(posted.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await probes(A)).toHaveLength(1);
  });
  it('(m) a worker cast while the probe is deciding cannot share its token: the roster is read under the name lock (local F2)', async () => {
    await db.workerAvailability.create({ data: { workerId: A.anne.id, state: 'unavailable', reason: 'stalled', setBy: 'stall-rule', setAt: ago(200) } });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const holding = new Promise<void>((r) => { held = r; });
    // A cast in flight: holds the name lock with its new worker uncommitted.
    const cast = db.$transaction(async (tx) => {
      await lockWorkerNames(tx, A.app.id);
      await tx.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: A.app.id, agentId, name: 'Anne!', slug: 'anne-2' } });
      held();
      await gate;
    });
    await holding;
    const probing = probeStalledWorkers(db, new Date());
    // The probe is now waiting at the name lock: poll for a session blocked on exactly lockWorkerNames' statement (the App row,
    // FOR NO KEY UPDATE), not for any waiter, and not a sleep.
    for (let i = 0; ; i++) {
      const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
          AND query LIKE 'SELECT id FROM apps WHERE id = %FOR NO KEY UPDATE%'`;
      if (n > 0n) break;
      if (i > 200) throw new Error('the probe never reached the name lock');
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await cast;
    expect(await probing).toBe(0);
    expect(await probes(A)).toEqual([]);
  });
});
