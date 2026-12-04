/**
 * #5998 items 1-3 — the probe's pass survives a failing page, reads the roster once per page, and warns once per episode.
 * Same cast as stallProbe5915.test.ts; the probe is called directly so the stall tick does not mix its own statements in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { probeStalledWorkers, STALL_PROBE_PAGE } from './stallProbe.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as any;
const MIN = 60_000;
const ago = (min: number) => new Date(Date.now() - min * MIN);

type Side = { appId: string; channelId: string; agentId: string };
let admin: { id: string };

async function makeSide(label: string): Promise<Side> {
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: `Hard ${label}`, urn: `probe5998-${label}-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: `Team Agent ${label}` }, { db, userId: admin.id, roles: ['READER'] } as Context);
  const app = await db.app.create({ data: { organizationId: org.id, name: `Team ${label}`, urn: `${org.urn}:team`, properties: { stallProbe: true } as never }, select: { id: true } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
  const channel = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: admin.id, asDefaultOfAppId: app.id })).channel;
  return { appId: app.id, channelId: channel.id, agentId: agent.id };
}

/** A worker of `side` marked stalled by the stall rule, with no activity at all (so it is quiet). */
async function stalled(side: Side, name: string, slug: string) {
  const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: side.appId, agentId: side.agentId, name, slug }, select: { id: true } });
  await db.workerAvailability.create({ data: { workerId: w.id, state: 'unavailable', reason: 'stalled', setBy: 'stall-rule', setAt: ago(200) } });
  return w;
}
const probes = (side: Side) => db.node.findMany({ where: { messageChannelId: side.channelId, nodeType: 'chat-message', content: { contains: 'liveness probe' } } });

let A: Side;
let B: Side;
beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  admin = await db.user.create({ data: { githubId: 700_000 + n, githubUsername: `pr5998-${n}`, roles: ['READER'] }, select: { id: true } });
  A = await makeSide('a');
  B = await makeSide('b');
});
afterEach(() => {
  vi.restoreAllMocks();
  STALL_PROBE_PAGE.size = 200;
});

describe('#5998 item 1: a failing page does not abort the pass', () => {
  it('a throw while reading one page loses that page only: the next page (another App) is still probed, and the pass resolves', async () => {
    STALL_PROBE_PAGE.size = 1; // one worker per page
    await stalled(A, 'Anne', 'anne');
    await stalled(B, 'Rook', 'rook');
    const real = db.agentTaskStallSchedule.findMany.bind(db.agentTaskStallSchedule);
    let calls = 0;
    vi.spyOn(db.agentTaskStallSchedule, 'findMany').mockImplementation(((args: unknown) => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('boom')) : (real as any)(args);
    }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const posted = await probeStalledWorkers(db, new Date());
    expect(calls).toBe(2); // both pages were read
    expect(posted).toBe(1);
    expect((await probes(A)).length + (await probes(B)).length).toBe(1);
  });
});

describe('#5998 item 2: the roster is read once per page, not once per stalled worker', () => {
  it('a second pass over five quiet workers with a probe each reads the workers table once (no per-worker roster read)', async () => {
    for (const nm of ['Ann', 'Bea', 'Cal', 'Dee', 'Eli']) await stalled(A, nm, nm.toLowerCase());
    expect(await probeStalledWorkers(db, new Date())).toBe(5);
    const logged = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
    const reads: string[] = [];
    // The worker table itself, not a join onto it (a node lookup joins workers for its author).
    (logged as any).$on('query', (e: { query: string }) => { if (/^SELECT .*? FROM "public"."workers" WHERE/.test(e.query)) reads.push(e.query); });
    try {
      expect(await probeStalledWorkers(logged as never, new Date())).toBe(0);
    } finally {
      await logged.$disconnect();
    }
    expect(reads.length).toBeLessThanOrEqual(2); // the page's own worker join and the page roster; never one per worker
  });
});

describe('#5998 item 3: a worker that cannot be addressed warns once per episode', () => {
  it('three passes over a shared token and a missing token log one warning each', async () => {
    await stalled(A, 'Anne', 'anne');
    await stalled(A, 'Anne!', 'anne-2'); // shares the token "anne"
    await stalled(A, '!!!', 'bang'); // no token
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < 3; i++) await probeStalledWorkers(db, new Date(Date.now() + i * MIN));
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes('no mention token'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('shares its mention token'))).toHaveLength(2); // Anne and "Anne!", each once
    expect(await probes(A)).toEqual([]);
  });
});

describe('#5998 item 3 (seat F1): the episode is remembered across a failed page', () => {
  it('a successful, a failed and a successful pass over one unchanged episode log the warning once', async () => {
    await stalled(A, 'Anne', 'anne');
    await stalled(A, 'Anne!', 'anne-2'); // shares the token
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await probeStalledWorkers(db, new Date());
    const real = db.agentTaskStallSchedule.findMany.bind(db.agentTaskStallSchedule);
    const spy = vi.spyOn(db.agentTaskStallSchedule, 'findMany').mockRejectedValueOnce(new Error('boom') as never);
    await probeStalledWorkers(db, new Date());
    spy.mockImplementation(real as never);
    await probeStalledWorkers(db, new Date());
    expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('shares its mention token'))).toHaveLength(2); // once per worker
  });
});

describe('#5998 item 3 (local delta F1): cleanup never drops a warning an overlapping pass added meanwhile', () => {
  it('a pass whose cleanup read is held while a second pass warns about a new episode does not make a third pass repeat it', async () => {
    await stalled(A, 'Anne', 'anne');
    await stalled(A, 'Anne!', 'anne-2'); // shares the token: two episodes warned by the first pass
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const real = db.workerAvailability.findMany.bind(db.workerAvailability);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let reached!: () => void;
    const atCleanup = new Promise<void>((r) => { reached = r; });
    let held = false;
    vi.spyOn(db.workerAvailability, 'findMany').mockImplementation((async (args: any) => {
      if (args?.where?.workerId?.in && !held) { held = true; reached(); await gate; } // the cleanup read of the first pass
      return (real as any)(args);
    }) as never);
    const first = probeStalledWorkers(db, new Date());
    await atCleanup;
    await stalled(A, 'Anne?', 'anne-3'); // a new episode (same shared token), warned by the second pass
    await probeStalledWorkers(db, new Date());
    release();
    await first;
    const before = warn.mock.calls.length;
    await probeStalledWorkers(db, new Date());
    expect(warn.mock.calls.length).toBe(before);
  });
});
