/**
 * hadron-internal#103 (cor:dmo:050:02 "Built for a user-owned App", cor:dmo:050:12): `Agent.apps` and `Agent.appAgents` answer
 * "this App runs this Agent" from the Agent's side. A PLAIN member of a USER-owned App is withheld that fact on `App.agents` /
 * `App.appAgents` (#5636's member projection), so the two inverse lists withhold the App from them too. The owning user and a
 * CURRENT owner-role member keep it; a stranger and an impersonated caller get none; organization-owned Apps are unchanged.
 * Scoped to the two Agent resolvers: `filterReadableAppRows` keeps admitting a member of any role for its other callers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const A = (resolvers as any).Agent;
const Org = (resolvers as any).Organization;
const as = (userId: string, over: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...over }) as Context;

let owner: { id: string }, boss: { id: string }, cook: { id: string }, stranger: { id: string }, orgReader: { id: string };
let app: { id: string };
let orgApp: { id: string };
let orgId: string;
let agentId: string;

const user = (handle: string) => db.user.create({ data: { id: generateId(), name: handle, handle, roles: ['READER'] as never } });

beforeEach(async () => {
  await cleanDb(db);
  [owner, boss, cook, stranger, orgReader] = await Promise.all(['aaowner', 'aaboss', 'aacook', 'aastranger', 'aaorg'].map(user));
  app = await db.app.create({ data: { id: generateId(), name: 'aaapp', urn: `aaapp-${generateId().slice(-6)}:papp`, ownerUserId: owner.id } });
  await createDbAppMember(db, app.id, owner.id, 'owner');
  await createDbAppMember(db, app.id, boss.id, 'owner');
  await createDbAppMember(db, app.id, cook.id, 'cook');
  const org = await db.organization.create({ data: { id: generateId(), name: 'AaOrg', urn: `aaorg-${generateId().slice(-6)}` } });
  orgId = org.id;
  orgApp = await db.app.create({ data: { id: generateId(), name: 'aaorgapp', urn: `${org.urn}:orgapp`, organizationId: org.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgReader.id, role: 'READER' } as never });
  await createDbAppMember(db, orgApp.id, cook.id, 'cook'); // an org-EXTERNAL member of an ORG App: not admitted, before or after
  const agent = await db.agent.create({ data: { id: generateId(), name: 'Ag', urn: `${org.urn}:ag`, organizationId: org.id, visibility: 'PUBLIC' } });
  agentId = agent.id;
  await createDbAppAgent(db, app.id, agentId);
  await createDbAppAgent(db, orgApp.id, agentId);
});

const appsSeenBy = async (ctx: Context) => (await A.apps({ id: agentId }, {}, ctx)).map((a: { id: string }) => a.id);
const appAgentsSeenBy = async (ctx: Context) => (await A.appAgents({ id: agentId }, {}, ctx)).map((r: { appId: string }) => r.appId);

describe('hadron-internal#103 Agent.apps withholds a user-owned App from its plain member', () => {
  it('a plain member gets no row for the App', async () => {
    expect(await appsSeenBy(as(cook.id))).not.toContain(app.id);
  });
  it('the owning user and a current owner-role member still get it', async () => {
    expect(await appsSeenBy(as(owner.id))).toContain(app.id);
    expect(await appsSeenBy(as(boss.id))).toContain(app.id);
  });
  it('an owner-role member demoted to a plain role loses it on the next read (point query, not a cached role)', async () => {
    await db.appMember.update({ where: { appId_userId: { appId: app.id, userId: boss.id } }, data: { role: 'cook' } });
    expect(await appsSeenBy(as(boss.id))).not.toContain(app.id);
  });
  it('a stranger and an impersonated caller get none', async () => {
    expect(await appsSeenBy(as(stranger.id))).not.toContain(app.id);
    expect(await appsSeenBy(as(boss.id, { impersonation: { orgId } } as never))).not.toContain(app.id);
  });
  it('organization-owned Apps are unchanged: a READER of the org gets it, an org-external App member does not', async () => {
    expect(await appsSeenBy(as(orgReader.id))).toContain(orgApp.id);
    expect(await appsSeenBy(as(cook.id))).not.toContain(orgApp.id);
  });
});

describe('hadron-internal#103 Agent.appAgents withholds a user-owned App from its plain member', () => {
  it('a plain member gets no row for the App', async () => {
    expect(await appAgentsSeenBy(as(cook.id))).not.toContain(app.id);
  });
  it('the owning user and a current owner-role member still get it', async () => {
    expect(await appAgentsSeenBy(as(owner.id))).toContain(app.id);
    expect(await appAgentsSeenBy(as(boss.id))).toContain(app.id);
  });
  it('an owner-role member demoted to a plain role loses it on the next read', async () => {
    await db.appMember.update({ where: { appId_userId: { appId: app.id, userId: boss.id } }, data: { role: 'cook' } });
    expect(await appAgentsSeenBy(as(boss.id))).not.toContain(app.id);
  });
  it('a stranger and an impersonated caller get none', async () => {
    expect(await appAgentsSeenBy(as(stranger.id))).not.toContain(app.id);
    expect(await appAgentsSeenBy(as(boss.id, { impersonation: { orgId } } as never))).not.toContain(app.id);
  });
  it('organization-owned Apps are unchanged: a READER of the org gets it, an org-external App member does not', async () => {
    expect(await appAgentsSeenBy(as(orgReader.id))).toContain(orgApp.id);
    expect(await appAgentsSeenBy(as(cook.id))).not.toContain(orgApp.id);
  });
});

describe('hadron-internal#103 the row check holds where no prefilter runs', () => {
  // A platform ADMIN/OWNER skips the SQL prefilter (it reads org-owned Apps), so the row check alone decides a user-owned App
  // they are a plain member of. Platform roles never reach another user's App (spec 047), and a plain role does not reach it here.
  const admin = (id: string) => as(id, { roles: ['ADMIN'] } as never);
  it('a platform admin who is a plain member gets no row on either field', async () => {
    expect(await appsSeenBy(admin(cook.id))).not.toContain(app.id);
    expect(await appAgentsSeenBy(admin(cook.id))).not.toContain(app.id);
  });
  it('a platform admin who is an owner-role member still gets it on both fields', async () => {
    expect(await appsSeenBy(admin(boss.id))).toContain(app.id);
    expect(await appAgentsSeenBy(admin(boss.id))).toContain(app.id);
  });
});

describe('hadron-internal#103 the shared row filter is not narrowed for its other callers', () => {
  it('Organization.apps still runs filterReadableAppRows, whose user-owned member arm takes any role', async () => {
    // Organization.apps lists ORG Apps only, so the user-owned arm is reached by handing it the user-owned row directly
    // (the `apps` the parent may carry). A plain member keeps the row there: the fix lives in the two Agent resolvers.
    const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    const got = await Org.apps({ id: orgId, apps: [row] }, {}, as(cook.id));
    expect(got.map((a: { id: string }) => a.id)).toEqual([app.id]);
  });
});
