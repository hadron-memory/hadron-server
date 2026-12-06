/**
 * hadron-internal#95: the team-space helper (`resolveAppTeamSpaceMemoryIds`, and the column filter it shares with
 * `resolveAppFreeStandingMemoryIds`) bounds an App's rows by the shared tenant comparison (`appTenantRowFilter`), so a row that
 * names the App under another organization is never served as the App's team space by any consumer: `appMemoryScope`,
 * `accountUsage` (list and load), `App.sharedMemory`, `teamWorkItems` and the Channel host lookup.
 *
 * Every pin has a same-organization control that must keep reading, so a refusal is not an error read as absence.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { resolveAppFreeStandingMemoryIds, resolveAppTeamSpaceMemoryIds } from '../../../../platform/api/graphql/schema/resolvers.helpers.app.js';
import { resolveTeamSpaceMemoryForApp } from '../../../../platform/lib/channels.js';
import { listUsageAccounts } from '../../../lib/accountUsage/list.js';
import { loadAccountUsageHistory } from '../../../lib/accountUsage/load.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let elsewhere: { id: string; urn: string };
let member: { id: string };
let app: { id: string; urn: string };
let userApp: { id: string; urn: string };
let agent: { id: string };
let agent2: { id: string };
let own: string;
let foreign: string;

const ctxOf = (userId: string): Context => ({ db, userId, roles: ['READER'] } as unknown as Context & AuthContext);

async function teamRow(appId: string, name: string, organizationId: string | null, keyed: boolean | { id: string }, ownerUserId: string | null = null): Promise<string> {
  const mem = await db.memory.create({
    data: {
      id: generateId(), name, urn: `${generateId().slice(-8)}:${name}`, class: 'app', appId, visibility: null, organizationId, ownerUserId,
      sharedMemoryOfAgentId: keyed === true ? agent.id : keyed ? keyed.id : null,
    } as never,
  });
  return mem.id;
}

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'th95', urn: `th95-${generateId().slice(-6)}` } });
  elsewhere = await db.organization.create({ data: { id: generateId(), name: 'th95x', urn: `th95x-${generateId().slice(-6)}` } });
  member = await db.user.create({ data: { id: generateId(), githubId: 95_001, githubUsername: 'th95m', handle: `m-${generateId().slice(-6)}` } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'OrgApp', urn: `${org.urn}:orgapp` } as never });
  userApp = await db.app.create({ data: { id: generateId(), ownerUserId: member.id, name: 'UserApp', urn: `${generateId().slice(-6)}:userapp` } as never });
  agent = await db.agent.create({ data: { id: generateId(), name: 'H', urn: `${org.urn}:h95`, organizationId: org.id } });
  agent2 = await db.agent.create({ data: { id: generateId(), name: 'H2', urn: `${org.urn}:h95x`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  await db.appMember.create({ data: { appId: userApp.id, userId: member.id, role: 'owner' } });
  // The foreign row is older, so an id-only helper would pick it first.
  foreign = await teamRow(app.id, 'foreign', elsewhere.id, agent2);
  own = await teamRow(app.id, 'own', org.id, true);
});

describe('hadron-internal#95 the helper itself', () => {
  it('returns the App\'s own row and not the row of another organization', async () => {
    expect(await resolveAppTeamSpaceMemoryIds(db as never, app.id)).toEqual([own]);
  });

  it('bounds the legacy (unkeyed) branch the same way', async () => {
    await db.memory.deleteMany({ where: { id: { in: [own, foreign] } } });
    const legacyForeign = await db.memory.create({
      data: { id: generateId(), name: 'lf', urn: `${app.urn}:h95:shared`, class: 'app', appId: app.id, organizationId: elsewhere.id } as never,
    });
    expect(await resolveAppTeamSpaceMemoryIds(db as never, app.id)).toEqual([]);
    const legacyOwn = await db.memory.create({
      data: { id: generateId(), name: 'lo', urn: `${app.urn}:h95b:shared`, class: 'app', appId: app.id, organizationId: org.id } as never,
    });
    expect(await resolveAppTeamSpaceMemoryIds(db as never, app.id)).toEqual([legacyOwn.id]);
    expect(legacyForeign.id).not.toBe(legacyOwn.id);
  });

  it('bounds the free-standing list through the same filter', async () => {
    const fsForeign = await teamRow(app.id, 'fsf', elsewhere.id, false);
    const fsOwn = await teamRow(app.id, 'fso', org.id, false);
    expect(await resolveAppFreeStandingMemoryIds(db as never, app.id, [own])).toEqual([fsOwn]);
    expect(fsForeign).not.toBe(fsOwn);
  });

  it('a user-owned App matches only organization-less rows (the strict arm of #98 reaches the helper)', async () => {
    const mine = await teamRow(userApp.id, 'mine', null, false, member.id);
    await teamRow(userApp.id, 'strayorg', org.id, false);
    await db.memory.updateMany({ where: { appId: userApp.id, name: 'mine' }, data: { urn: `${userApp.urn}:h:shared` } });
    await db.memory.updateMany({ where: { appId: userApp.id, name: 'strayorg' }, data: { urn: `${userApp.urn}:h2:shared` } });
    expect(await resolveAppTeamSpaceMemoryIds(db as never, userApp.id)).toEqual([mine]);
  });

  it('an unknown App answers nothing, from both the team-space and the free-standing resolver', async () => {
    expect(await resolveAppTeamSpaceMemoryIds(db as never, generateId())).toEqual([]);
    expect(await resolveAppFreeStandingMemoryIds(db as never, generateId(), [])).toEqual([]);
  });
});

describe('hadron-internal#95 each consumer', () => {
  it('appMemoryScope lists the App\'s own team space and not the foreign row', async () => {
    await db.node.create({ data: { id: generateId(), memoryId: own, loc: 'doc', name: 'own', content: 'own' } });
    await db.node.create({ data: { id: generateId(), memoryId: foreign, loc: 'doc', name: 'foreign', content: 'foreign' } });
    const page = await Q.appMemoryScope({}, { appRef: app.id, limit: 200 }, ctxOf(member.id));
    const ids = (page.items as { memoryId: string }[]).map((r) => r.memoryId);
    expect(ids).toContain(own);
    expect(ids).not.toContain(foreign);
  }, 30_000);

  it('App.sharedMemory resolves the App\'s own row, never the older foreign one', async () => {
    const App = (resolvers as any).App;
    // #5761: `member` holds a plain App row outside the organization, whose member projection withholds sharedMemory, so
    // the tenancy check reads as a member of the organization (this pin is about WHICH row resolves, not who may read it).
    await db.orgMember.create({ data: { organizationId: org.id, userId: member.id, role: 'READER' } });
    const got = await App.sharedMemory({ id: app.id }, {}, ctxOf(member.id));
    expect(got?.id).toBe(own);
  }, 30_000);

  it('teamWorkItems reads the worklog of the App\'s own row and never a foreign row\'s records', async () => {
    const record = (memoryId: string, ref: string) =>
      db.node.create({
        data: {
          id: generateId(), memoryId, loc: `worklog:${generateId().slice(-8)}`, name: `pr merged ${ref}`, nodeType: 'record', objectType: 'worklog',
          properties: { workerName: 'w', tool: 'github', kind: 'pr', ref, action: 'merged', at: new Date().toISOString() },
        } as never,
      });
    // The foreign row is older and holds a worklog root and a record; an id-only locator would read it.
    await db.node.create({ data: { id: generateId(), memoryId: foreign, loc: 'worklog', name: 'worklog', content: '' } });
    await record(foreign, 'o/foreign#1');
    expect((await Q.teamWorkItems({}, { appRef: app.id }, ctxOf(member.id))).items).toEqual([]);
    // Control: the App's own worklog (same shape) is read, and only it.
    await db.node.create({ data: { id: generateId(), memoryId: own, loc: 'worklog', name: 'worklog', content: '' } });
    await record(own, 'o/own#2');
    const page = await Q.teamWorkItems({}, { appRef: app.id }, ctxOf(member.id));
    expect(page.items.map((i: { ref: string }) => i.ref)).toEqual(['o/own#2']);
  }, 30_000);

  it('the Channel host lookup picks the App\'s own row', async () => {
    expect(await resolveTeamSpaceMemoryForApp(db as never, app.id)).toBe(own);
  });

  it('accountUsage list and load read the App\'s own row and count nothing from the foreign one', async () => {
    const now = new Date();
    const snap = (memoryId: string, label: string, i: number) =>
      db.node.create({
        data: {
          id: generateId(), memoryId, name: `u-${label}-${i}`, loc: `account-usage:${generateId()}`, nodeType: 'info', objectType: 'account-usage',
          properties: {
            schemaVersion: 1, label, family: 'claude', host: 'h1', observedAt: new Date(now.getTime() - (10 - i) * 60_000).toISOString(),
            sevenDayPct: 10 + i, sevenDayResetsAt: new Date(now.getTime() + 40 * 3_600_000).toISOString(), workers: [], workersConfigured: true,
          },
        } as never,
      });
    for (const i of [0, 1, 2]) {
      await snap(own, 'mine', i);
      await snap(foreign, 'theirs', i);
    }
    const list = await listUsageAccounts(db as never, app.id, now);
    expect(list.accounts.map((a) => a.account)).toEqual(['mine']);
    const loaded = await loadAccountUsageHistory(db as never, app.id, now, [
      { label: 'theirs', host: 'h1', family: 'claude' } as never,
      { label: 'mine', host: 'h1', family: 'claude' } as never,
    ]);
    expect(loaded[0]).toEqual([]);
    expect(loaded[1]!.length).toBe(3);
  }, 30_000);
});
