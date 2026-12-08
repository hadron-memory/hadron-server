/** #6263: restoreRevision and approveMemoryNodes acquire node locks in the same order. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const LOW = '00000000-0000-7000-8000-000000000001';
const HIGH = 'ffffffff-ffff-7000-8000-000000000002';
let ctx: Context;
let agentId: string;
let memoryId: string;

async function waitFor(pred: () => Promise<boolean>, what: string) {
  const end = Date.now() + 8_000;
  while (Date.now() < end) { if (await pred()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`timed out waiting for ${what}`);
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'probe', urn: 'probe-6263.example' } });
  const user = await db.user.create({ data: { githubId: 6263001, githubUsername: 'probe-6263', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  ctx = { db, userId: user.id, roles: ['ADMIN'] };
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'probe', visibility: 'ORGANIZATION' }, ctx);
  agentId = agent.id;
  memoryId = agent.systemMemoryId!;
});

describe('#6263 restore against the real approveMemoryNodes', () => {
  it('neither operation deadlocks when physical and ID order differ', async () => {
    const MID = '80000000-0000-7000-8000-000000000003';
    await db.node.deleteMany({ where: { memoryId } });
    // Physical (insert) order is HIGH, LOW, MID.
    for (const [id, loc] of [[HIGH, 'notes:high'], [LOW, 'notes:low'], [MID, 'notes:mid']] as const) {
      await db.node.create({ data: { id, memoryId, loc, name: loc, nodeType: 'system', content: loc, tags: [] } });
    }
    const rev = (await M.createRevision({}, { agentRef: agentId }, ctx)).revisionLoc as string;
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    let cPid = 0;
    // C is only a pause button: it holds the middle row so the bulk approval stops with LOW locked.
    const c = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${MID} FOR UPDATE`;
      cPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      await hold;
    }, { timeout: 20_000 });
    try {
      await waitFor(async () => cPid > 0, 'C');
      const blocked = async () => (await db.$queryRaw<Array<{ pid: number }>>`
        SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
      const approve = M.approveMemoryNodes({}, { memoryRef: memoryId }, ctx)
        .then(() => 'ok', (e: any) => `approve: ${String(e.message).slice(-160)}`);
      await waitFor(async () => (await blocked()).length === 1, 'approve to wait on C');
      const restore = M.restoreRevision({}, { agentRef: agentId, revisionLoc: rev }, ctx)
        .then(() => 'ok', (e: any) => `restore: ${String(e.message).slice(-160)}`);
      await waitFor(async () => (await blocked()).length === 2, 'restore to wait on approve');
      release();
      await c;
      expect(await Promise.all([restore, approve])).toEqual(['ok', 'ok']);
    } finally {
      release();
      await c.catch(() => undefined);
    }
  }, 40_000);
});
