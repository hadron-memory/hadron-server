/**
 * #6153 S4 (commit 3, a pin the mutants asked for): when two Apps a user takes part in both reach one memory, the App
 * fold keeps the WIDER level, whatever order the Apps are folded in (`getPrincipalAppMemoryAccess`'s merge,
 * `platform/lib/auth/appIdFold.ts`; `core` asks it as `appIdReach.reach`).
 *
 * The mutant `fold-max-merge` (keep the first level a memory got, never raise READ_ONLY to READ_WRITE) passed every test
 * of the fixed list: the decision table's world has no memory two folds reach at different levels. This pins it.
 *
 * Fixture: the shape of #3327 case 1 (a person-owned App with the person's own Agent, so no tenant cap and no foreign
 * owner exclusion applies). The person owns a knowledge memory and two Apps, each with its own Agent holding an item on
 * that memory: App `ro` read, App `rw` read-write. The user folds its Apps in membership order (`resolveUserApps`,
 * `createdAt` ascending), so each order is asserted once: READ_ONLY first is the order the mutant breaks.
 */
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { getAppMemoryAccess, getPrincipalAppMemoryAccess } from '../lib/auth/appIdFold.js';

const lower = () => generateId().toLowerCase();

async function fixture(order: 'ro-first' | 'rw-first') {
  const user = await db.user.create({ data: { handle: `fold6153-${lower()}`, roles: ['READER'] } });
  const memory = await db.memory.create({ data: {
    urn: `@${user.handle}:shared`, name: 'Shared', class: 'knowledge', ownerUserId: user.id,
  } });
  const app = async (slug: 'ro' | 'rw', role: 'read' | 'read-write', joinedAt: Date) => {
    const agent = await db.agent.create({ data: { urn: `@${user.handle}:${slug}-agent`, name: `${slug} agent`, ownerUserId: user.id } });
    const row = await db.app.create({ data: { id: generateId(), name: `${slug}-app`, urn: `@${user.handle}:${slug}-app`, ownerUserId: user.id } });
    await db.appAgent.create({ data: { appId: row.id, agentId: agent.id } });
    await db.appMember.create({ data: { appId: row.id, userId: user.id, role: 'member', createdAt: joinedAt } });
    await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: memory.id, role } });
    return row;
  };
  const early = new Date(1700000000000);
  const late = new Date(1700000001000);
  const ro = await app('ro', 'read', order === 'ro-first' ? early : late);
  const rw = await app('rw', 'read-write', order === 'ro-first' ? late : early);
  return { user, memory, ro, rw };
}

beforeEach(async () => { await cleanDb(db); });

for (const order of ['ro-first', 'rw-first'] as const) {
  it(`#6153 two Apps reach one memory at different levels: the fold keeps READ_WRITE (${order})`, async () => {
    const f = await fixture(order);
    // Each App alone reaches the memory at its own level, so the fixture really gives the fold two different levels.
    const options = { callerUserId: f.user.id, memberAdmitted: true };
    expect((await getAppMemoryAccess(db, f.ro.id, options)).get(f.memory.id)).toBe('READ_ONLY');
    expect((await getAppMemoryAccess(db, f.rw.id, options)).get(f.memory.id)).toBe('READ_WRITE');

    expect((await getPrincipalAppMemoryAccess(db, { userId: f.user.id })).get(f.memory.id))
      .toBe('READ_WRITE');
  });
}

/**
 * The mutant `fold-team-space-foreign-owner` (a person-owned App's team space admits a row another person owns) passed
 * the fixed list: at the gates, the fold's admission (`admissibleFoldRows`, rule 2: strict ownership) refuses the same
 * row again. `getAppMemoryAccess` and `getAppMemoryCandidates` are also read on their own (`systemMemoryRead.ts`), so the
 * App's own map is pinned here: an App credential (no user) gets the App owner's team space and not a stranger's row.
 */
it('#6153 a person-owned App\'s team space never carries a row another person owns', async () => {
  const owner = await db.user.create({ data: { handle: `fold6153-owner-${lower()}`, roles: ['READER'] } });
  const stranger = await db.user.create({ data: { handle: `fold6153-stranger-${lower()}`, roles: ['READER'] } });
  const app = await db.app.create({ data: { id: generateId(), name: 'po-app', urn: `@${owner.handle}:po-app`, ownerUserId: owner.id } });
  const own = await db.memory.create({ data: {
    urn: `@${owner.handle}:team`, name: 'Team', class: 'app', appId: app.id, ownerUserId: owner.id,
  } });
  const foreign = await db.memory.create({ data: {
    urn: `@${stranger.handle}:team`, name: 'Foreign', class: 'app', appId: app.id, ownerUserId: stranger.id,
  } });
  const map = await getAppMemoryAccess(db, app.id);
  expect(map.get(own.id)).toBe('READ_ONLY');
  expect(map.has(foreign.id)).toBe(false);
});
