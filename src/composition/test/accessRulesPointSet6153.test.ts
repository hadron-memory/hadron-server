/**
 * #6153: each access rule the gate asks through its register answers the same in its point form and its set form, over
 * the decision table's seeded world (`accessGateWorld6153.ts`) plus legacy strict owner's rows (no `app_id`), which that
 * world does not hold:
 * - `definitionManagers.managed`: a single id, a list of ids, and the whole set agree for every user and every memory;
 * - `strictOwnerHold`: the batch's answers (`batch`, as the batch read gate loads them) agree with the point answers
 *   (`legacyRowHeld`, `ownerHolds`) for every row the batch covers, for every caller with an App and a user;
 * - `installedRow`: the point form's `read` (`audience`, as the row read gate asks it) agrees with the read set
 *   (`readable`, as the access map and the GraphQL readable set ask it) for every caller and every installed row, and
 *   the list set (`listable`) holds every row of the read set. Beside the world's install memory of app1, installed
 *   rows of the uninstalled App, of a soft-deleted App, and a detached one (its Agent link gone), which that world
 *   does not hold.
 * - the App fold's rules (S4): the set of Apps a caller takes part in (`appIdReach`) agrees App by App with the
 *   participation predicate (`isAppParticipant`); the working memories a caller holds or manages (`workingMemoryReach`)
 *   agree with the write gate's point read of each one; one row's answer to "is the caller a member of the person-owned
 *   App whose team space this is" (`personOwnedAppIdMembers`) is the set's, with and without the write's hold; and one
 *   row's member App (`appIdMemberRecord`, the record gate's fast path) is the caller's member rows.
 * Asked through the register the gate reads, with `platform`'s record filling it. No module is mocked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { memoryAccessRules } from '../../modules/core/lib/auth/memoryAccessRules.js';
import { canReadMemory, canWriteToMemory, filterReadableMemoryIds } from '../../modules/core/mcp/access-control.js';
import type { AppIdMemberRow } from '../../modules/core/needs.js';
import { isAppParticipant } from '../../modules/platform/lib/auth/appParticipantRead.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { callers, gctx, ids, memories, seedWorld, users } from './accessGateWorld6153.js';

// The App fold's rules as the gate asks them: through the register (#6153 S4).
const participatingAppIds = (auth: AuthContext) => memoryAccessRules().appIdReach.participatingAppIds({ db, caller: auth });
const workingMemoryIds = (auth: AuthContext) => memoryAccessRules().workingMemoryReach.reach({ db, caller: auth });
const teamSpaceMembers = (c: typeof db, auth: AuthContext, rows: readonly AppIdMemberRow[]) =>
  memoryAccessRules().personOwnedAppIdMembers.members({ db: c, caller: auth, rows });
const isTeamSpaceMember = (c: typeof db, auth: AuthContext, row: AppIdMemberRow, hold?: boolean) =>
  memoryAccessRules().personOwnedAppIdMembers.isMember({ db: c, caller: auth, row, ...(hold ? { hold } : {}) });
/** The record gate's AppMember fast path (`canReadMemoryRecord`): the member row's App, by its tenant, or null. */
const memberApp = (userId: string, appId: string) => memoryAccessRules().appIdMemberRecord.memberApp({ db, userId, appId });

const ROW_SELECT = { id: true, class: true, userId: true, appId: true, userMemoryOfAgentId: true } as const;

beforeAll(async () => {
  await seedWorld();
  // Legacy strict owner's rows of o1-contrib: one per Agent of the world (installed in app1 or not, subscribed or not).
  const o1 = (await db.memory.findUniqueOrThrow({ where: { id: memories['k:o1:org']!.id }, select: { organizationId: true } })).organizationId;
  for (const agent of await db.agent.findMany({ select: { id: true, name: true } })) {
    for (const cls of ['personal', 'private']) {
      await db.memory.create({ data: {
        id: generateId(), name: `legacy:${cls}:${agent.name}`, urn: `gp-o1:legacy-${cls}-${agent.name}`, class: cls,
        userId: users['o1-contrib'], organizationId: o1, userMemoryOfAgentId: agent.id,
      } as never });
    }
  }
  // #6153 follow-up (BLIND's P3 on #6347): a strict owner's row that is NOT o1-contrib's, made in app1 under agentA, whose
  // owner (o1-reader) holds no subscription. o1-contrib holds one to agentA and owns p:in-app1 under it, so a batch of
  // o1-contrib's reads has agentA's hold loaded as o1-contrib's: asked for this row it would say yes where the point
  // form, which asks about the row's owner, says no.
  await db.memory.create({ data: {
    id: generateId(), name: 'p:in-app1:of-o1-reader', urn: 'gp-o1:p-in-app1-of-o1-reader', class: 'personal', appId: ids.app1,
    userId: users['o1-reader'], organizationId: o1, userMemoryOfAgentId: (await db.memory.findUniqueOrThrow({ where: { id: memories['p:in-app1']!.id }, select: { userMemoryOfAgentId: true } })).userMemoryOfAgentId,
  } as never });
  // Installed rows the world does not hold: of the uninstalled App, of a soft-deleted App of O1, and a detached one of app1.
  const agentA = (await db.memory.findUniqueOrThrow({ where: { id: memories['install:app1']!.id }, select: { installOfAgentId: true } })).installOfAgentId!;
  const appDeleted = await db.app.create({ data: { id: generateId(), name: 'app-deleted', urn: 'gp-o1:app-deleted', organizationId: o1, deletedAt: new Date() } as never });
  await db.appAgent.create({ data: { appId: appDeleted.id, agentId: agentA } });
  await db.appMember.create({ data: { appId: appDeleted.id, userId: users['app-member']!, role: 'member' } });
  for (const [name, appId, agentId] of [['install:app-gone', ids['app-gone']!, agentA], ['install:app-deleted', appDeleted.id, agentA], ['install:app1:detached', ids.app1!, null]] as const) {
    await db.memory.create({ data: {
      id: generateId(), name, urn: `gp-o1:${name.replace(/:/g, '-')}`, class: 'system', organizationId: o1, appId,
      installOfAgentId: agentId, isInstallMemory: true,
    } as never });
  }
}, 600_000);

afterAll(async () => {
  await cleanDb(db);
});

describe('definitionManagers.managed: point, list and set agree', () => {
  it('for every user and every memory', async () => {
    const rule = memoryAccessRules().definitionManagers;
    const all = await db.memory.findMany({ select: { id: true } });
    const ids = all.map((m) => m.id);
    let managedSeen = 0;
    for (const userId of Object.values(users)) {
      const set = new Set(await rule.managed({ db, userId }));
      managedSeen += set.size;
      const list = new Set(await rule.managed({ db, userId, onlyMemoryId: ids }));
      expect([...list].sort()).toEqual([...set].sort());
      for (const id of ids) {
        expect([userId, id, (await rule.managed({ db, userId, onlyMemoryId: id })).includes(id)]).toEqual([userId, id, set.has(id)]);
      }
    }
    expect(managedSeen).toBeGreaterThan(0);
  });
});

describe('strictOwnerHold: the batch\'s answers are the point answers', () => {
  it('for every caller with an App and a user, over every row the batch covers', async () => {
    const rule = memoryAccessRules().strictOwnerHold;
    const rows = await db.memory.findMany({ select: ROW_SELECT });
    let compared = 0;
    const answers = new Set<string>();
    for (const [name, auth] of Object.entries(callers)) {
      if (!auth.appId || !auth.userId) continue;
      const batch = await rule.batch({ db, appId: auth.appId, userId: auth.userId, rows });
      const owned = rows.filter((m) => (m.class === 'personal' || m.class === 'private') && m.userId === auth.userId && m.userMemoryOfAgentId !== null);
      for (const m of owned) {
        const agentId = m.userMemoryOfAgentId!;
        if (m.appId === null) {
          const point = await rule.legacyRowHeld({ db, callAppId: auth.appId, userMemoryOfAgentId: agentId });
          expect([name, m.id, 'legacyRowHeld', batch.legacyRowHeld(agentId)]).toEqual([name, m.id, 'legacyRowHeld', point]);
          answers.add(`legacy:${point}`);
          compared++;
          if (!point) continue;
        } else if (m.appId !== auth.appId) {
          continue; // isolation refuses before the hold is asked
        }
        const point = await rule.ownerHolds({ db, userId: auth.userId, userMemoryOfAgentId: agentId });
        expect([name, m.id, 'ownerHolds', batch.ownerHolds(agentId)]).toEqual([name, m.id, 'ownerHolds', point]);
        answers.add(`owner:${point}`);
        compared++;
      }
    }
    // The world must exercise both answers of both questions, or the comparison proves nothing.
    expect([...answers].sort()).toEqual(['legacy:false', 'legacy:true', 'owner:false', 'owner:true']);
    expect(compared).toBeGreaterThan(8);
  });
});

describe('strictOwnerHold: the batch is asked only for the caller\'s own rows', () => {
  // The batch's ownerHolds(agentId) answers the CALLER's hold (it was loaded for the caller's rows); the point form answers
  // the row owner's. They can differ only for a row that is not the caller's, and the gate refuses such a row before it
  // asks the hold (`auth.userId !== memory.userId`), so the batch read and the point read still agree on it.
  it('a row of another owner under an Agent the caller holds: the batch and the point read both refuse', async () => {
    const row = await db.memory.findFirstOrThrow({ where: { name: 'p:in-app1:of-o1-reader' }, select: ROW_SELECT });
    const own = await db.memory.findUniqueOrThrow({ where: { id: memories['p:in-app1']!.id }, select: ROW_SELECT });
    for (const name of ['o1-contrib+app1', 'run:app1:o1-contrib']) {
      const auth = callers[name]!;
      const batch = await memoryAccessRules().strictOwnerHold.batch({ db, appId: auth.appId!, userId: auth.userId!, rows: [own, row] });
      // The premise: asked about this row's Agent, the batch says yes (the caller's hold); the point form, about the owner, no.
      expect([name, batch.ownerHolds(row.userMemoryOfAgentId!)]).toEqual([name, true]);
      expect([name, await memoryAccessRules().strictOwnerHold.ownerHolds({ db, userId: row.userId!, userMemoryOfAgentId: row.userMemoryOfAgentId! })])
        .toEqual([name, false]);
      const batchRead = (await filterReadableMemoryIds(db, auth, [own.id, row.id])).has(row.id);
      expect([name, batchRead, await canReadMemory(db, auth, row.id)]).toEqual([name, false, false]);
    }
  });
});

// ── The App fold's rules (S4): appIdReach, workingMemoryReach, personOwnedAppIdMembers, appIdMemberRecord ──

/** The callers that act as a person with no platform role (a platform role answers the gates above these rules). */
const personCallers = () => Object.entries(callers).filter(([, a]) => a.userId && !a.roles?.includes('ADMIN') && !a.roles?.includes('OWNER'));
const TEAM_SPACE_SELECT = { id: true, class: true, appId: true, ownerUserId: true, userMemoryOfAgentId: true } as const;

describe('appIdReach: the set of Apps a caller takes part in is the participation predicate, App by App', () => {
  it('for every caller acting as a person and every live, installed App of the world', async () => {
    const apps = await db.app.findMany({ where: { deletedAt: null, uninstalledAt: null }, select: { id: true, name: true, organizationId: true, ownerUserId: true } });
    expect(apps.map((a) => a.name).sort()).toEqual(['app-x', 'app1', 'app2', 'po-app', 'solo-app']);
    const answers = new Set<string>();
    for (const [name, auth] of personCallers()) {
      const set = await participatingAppIds(auth);
      for (const app of apps) {
        const point = await isAppParticipant(gctx(auth), app);
        expect([name, app.name, set.includes(app.id)]).toEqual([name, app.name, point]);
        answers.add(String(point));
      }
    }
    expect([...answers].sort()).toEqual(['false', 'true']);
  });
});

describe('workingMemoryReach: the write gate\'s point read of a working memory is the set', () => {
  it('for every caller acting as a person, over every working memory of an organization\'s App', async () => {
    const rows = await db.memory.findMany({ where: { class: 'app', ownerUserId: null, workerOf: { some: {} } }, select: { id: true, name: true } });
    expect(rows.map((r) => r.name)).toEqual(['app:worker:app1']);
    const answers = new Set<string>();
    for (const [name, auth] of personCallers()) {
      const set = await workingMemoryIds(auth);
      for (const row of rows) {
        // canWriteToMemory's working-memory arm, for a caller with no platform role, answers the set and nothing else.
        const point = await canWriteToMemory(db, auth, row.id);
        expect([name, row.name, set.includes(row.id)]).toEqual([name, row.name, point]);
        answers.add(String(point));
      }
    }
    expect([...answers].sort()).toEqual(['false', 'true']);
  });
});

describe('personOwnedAppIdMembers: one row\'s answer is the set\'s, with and without the write\'s hold', () => {
  it('for every caller and every memory of the world', async () => {
    const rows = await db.memory.findMany({ select: TEAM_SPACE_SELECT });
    const answers = new Set<string>();
    for (const [name, auth] of Object.entries(callers)) {
      const set = await teamSpaceMembers(db, auth, rows);
      for (const row of rows) {
        const point = await isTeamSpaceMember(db, auth, row);
        expect([name, row.id, point]).toEqual([name, row.id, set.has(row.id)]);
        answers.add(String(point));
      }
    }
    expect([...answers].sort()).toEqual(['false', 'true']);
    // The write's form (`hold`), inside a transaction as the write gate asks it: the set's answer, admitted or refused.
    const solo = rows.find((r) => r.id === memories['app:team:solo-app']!.id)!;
    const held = new Set<string>();
    const rollback = new Error('rollback');
    await expect(db.$transaction(async (tx) => {
      const c = tx as unknown as typeof db;
      for (const name of ['app-member', 'o1-contrib', 'solo']) {
        const set = await teamSpaceMembers(c, callers[name]!, [solo]);
        const point = await isTeamSpaceMember(c, callers[name]!, solo, true);
        expect([name, point]).toEqual([name, set.has(solo.id)]);
        held.add(String(point));
      }
      throw rollback;
    }, { timeout: 60_000 })).rejects.toBe(rollback);
    expect([...held].sort()).toEqual(['false', 'true']);
  });
});

describe('appIdMemberRecord: one row\'s member App is the caller\'s member rows', () => {
  it('for every caller with a user and no impersonation, and every memory with an app_id', async () => {
    const rows = await db.memory.findMany({ where: { appId: { not: null } }, select: { id: true, name: true, appId: true } });
    const answers = new Set<string>();
    for (const [name, auth] of Object.entries(callers)) {
      if (!auth.userId || auth.impersonation) continue;
      const set = new Map((await db.appMember.findMany({ where: { userId: auth.userId }, select: { appId: true, app: { select: { organizationId: true } } } }))
        .map((m) => [m.appId, m.app.organizationId] as const));
      for (const row of rows) {
        const point = await memberApp(auth.userId, row.appId!);
        expect([name, row.name, point]).toEqual([name, row.name, set.has(row.appId!) ? { organizationId: set.get(row.appId!) ?? null } : null]);
        answers.add(String(point !== null));
      }
    }
    expect([...answers].sort()).toEqual(['false', 'true']);
  });
});

describe('installedRow: the point form\'s read is the read set, and the list set holds the read set', () => {
  it('for every caller and every installed row', async () => {
    const rule = memoryAccessRules().installedRow;
    const rows = await db.memory.findMany({
      where: { class: 'system', isInstallMemory: true },
      select: { id: true, name: true, class: true, appId: true, installOfAgentId: true, isInstallMemory: true, organizationId: true, ownerUserId: true },
    });
    // The world's install memory and the three added above, by name: a row added or lost is named, not only counted.
    expect(rows.map((r) => r.name).sort()).toEqual(['install:app-deleted', 'install:app-gone', 'install:app1', 'install:app1:detached']);
    const answers = new Set<string>();
    for (const [name, auth] of Object.entries(callers)) {
      const readable = new Set(await rule.readable({ db, caller: auth }));
      const listable = new Set(await rule.listable({ db, caller: auth }));
      for (const id of readable) expect([name, id, listable.has(id)]).toEqual([name, id, true]);
      for (const row of rows) {
        const read = (await rule.audience({ db, caller: auth, row })).read;
        expect([name, row.name, read]).toEqual([name, row.name, readable.has(row.id)]);
        answers.add(`${row.name}:${read}`);
      }
    }
    // The world must give both answers for a live App's rows, or the comparison proves nothing.
    expect([...answers].filter((a) => a.startsWith('install:app1')).sort())
      .toEqual(['install:app1:detached:false', 'install:app1:detached:true', 'install:app1:false', 'install:app1:true']);
  });
});
