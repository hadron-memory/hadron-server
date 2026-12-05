/**
 * #5455 P3-2: the `memory.write` giver check no longer depends on the GraphQL layer having been imported. It was registered as an
 * import side effect of resolvers.helpers.ts, so a process that loaded only the write judge (a job, a script, a worker) answered
 * false for every live grant whose giver is not erased: an availability trap that failed closed. This file imports nothing from
 * src/api/graphql. It was red on main (the registration was never made in this file), which is the proof that nothing here loads
 * resolvers.helpers.ts first. The guarantee is narrow: no caller needs prior GraphQL initialization (the judge loads memoryManager
 * itself, on first use, which does reach the GraphQL memory gate).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { runAuthContext } from '../../../auth/lib/auth/runPrincipal.js';
import { upsertPlatformActions } from './actions.js';
import { userlessRunHoldsMemoryWriteGrant } from './writeGrant.js';
import { activeMemoryWriteGrant } from '../../test/appGrants5404.js';
import { testRunAgentId } from '../../test/runAgent.js';

async function fixture() {
  const tag = generateId().slice(-8).toLowerCase();
  const org = await db.organization.create({ data: { name: 'W', urn: `w5455-${tag}.test` } });
  const mgr = await db.user.create({ data: { handle: `mgr-${tag}` } });
  const member = await db.user.create({ data: { handle: `mem-${tag}` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: mgr.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: member.id, role: 'CONTRIBUTOR' } });
  const app = await db.app.create({ data: { name: 'A', urn: `${org.urn}:app`, organizationId: org.id } });
  const dest = await db.memory.create({
    data: { name: 'dest', urn: `${org.urn}:dest`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id } as never,
  });
  const schedule = await db.agentSchedule.create({
    data: { id: generateId(), organizationId: org.id, appId: app.id, name: 'S', cron: '* * * * *', entryNodeUrn: `hrn:node:${dest.urn}:kept` },
  });
  const run = await db.appRun.create({
    data: {
      id: generateId(), organizationId: org.id, appId: app.id, agentId: await testRunAgentId(db, org.id, app.id), userId: null,
      triggerKind: 'SCHEDULE', triggerId: schedule.id, entryNodeUrn: schedule.entryNodeUrn,
    },
  });
  return { app, dest, mgr, member, auth: runAuthContext(run) as never };
}

beforeEach(async () => { await cleanDb(db); await upsertPlatformActions(db); });

describe('#5455 P3-2: the write judge needs no GraphQL initialization', () => {
  it('a live grant whose giver still manages the memory is honoured with no prior GraphQL initialization', async () => {
    const f = await fixture();
    await activeMemoryWriteGrant(f.app.id, f.dest.id, { issuerUserId: f.mgr.id });
    expect(await userlessRunHoldsMemoryWriteGrant(db as never, f.auth, f.dest.id, { loc: 'a:b' } as never)).toBe(true);
  });

  it('a giver who does not manage the memory still ends it (nothing loosened)', async () => {
    const f = await fixture();
    await activeMemoryWriteGrant(f.app.id, f.dest.id, { issuerUserId: f.member.id });
    expect(await userlessRunHoldsMemoryWriteGrant(db as never, f.auth, f.dest.id, { loc: 'a:b' } as never)).toBe(false);
  });

  it('a giver with no user id (erased: issuer null) still counts', async () => {
    const f = await fixture();
    await activeMemoryWriteGrant(f.app.id, f.dest.id, { issuerUserId: null });
    expect(await userlessRunHoldsMemoryWriteGrant(db as never, f.auth, f.dest.id, { loc: 'a:b' } as never)).toBe(true);
  });

  it('a giver whose user row is soft-deleted still counts (cor:acl:140:08), whatever they managed', async () => {
    const f = await fixture();
    await activeMemoryWriteGrant(f.app.id, f.dest.id, { issuerUserId: f.member.id });
    expect(await userlessRunHoldsMemoryWriteGrant(db as never, f.auth, f.dest.id, { loc: 'a:b' } as never)).toBe(false);
    await db.user.update({ where: { id: f.member.id }, data: { deletedAt: new Date() } });
    expect(await userlessRunHoldsMemoryWriteGrant(db as never, f.auth, f.dest.id, { loc: 'a:b' } as never)).toBe(true);
  });
});
