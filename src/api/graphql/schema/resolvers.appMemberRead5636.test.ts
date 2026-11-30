/**
 * #5636 (Holger R1 + R2, 2026-11-30; cor:dmo:050:20, cor:dmo:050:12): a PLAIN member (any role) of a USER-owned App reads
 * the App, with a member projection: the App's identity, its properties, and the member's own answers. Keys, other members,
 * the AI configuration and every unruled field answer `null` = withheld (never [] / 0 / false). Every "may this caller read
 * this App" surface agrees. Org Apps are unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { typeDefs } from './typeDefs.js';
import { resolvers, type Context } from './resolvers.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const Q = resolvers.Query as any;
const App = (resolvers as any).App;
const as = (userId: string, over: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...over }) as Context;

let owner: { id: string }, cook: { id: string }, boss: { id: string }, stranger: { id: string };
let app: { id: string; urn: string };
let orgApp: { id: string; urn: string };
let orgOnlyMember: { id: string };

const user = (handle: string) => db.user.create({ data: { id: generateId(), name: handle, handle, roles: ['READER'] as never } });

beforeEach(async () => {
  await cleanDb(db);
  [owner, cook, boss, stranger, orgOnlyMember] = await Promise.all(['mrowner', 'mrcook', 'mrboss', 'mrstranger', 'mrorg'].map(user));
  app = await db.app.create({
    data: { id: generateId(), name: 'mrapp', urn: `mrapp-${generateId().slice(-6)}:papp`, ownerUserId: owner.id, description: 'what it is', properties: { theme: 'dark' }, propertiesRevision: 2 },
  });
  await createDbAppMember(db, app.id, owner.id, 'owner');
  await createDbAppMember(db, app.id, boss.id, 'owner');
  await createDbAppMember(db, app.id, cook.id, 'cook');
  const org = await db.organization.create({ data: { id: generateId(), name: 'MrOrg', urn: `mrorg-${generateId().slice(-6)}` } });
  orgApp = await db.app.create({ data: { id: generateId(), name: 'mrorgapp', urn: `${org.urn}:orgapp`, organizationId: org.id } });
  await createDbAppMember(db, orgApp.id, stranger.id, 'cook'); // an org-EXTERNAL member of an ORG App: not changed here
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgOnlyMember.id, role: 'READER' } as never });
  const agent = await db.agent.create({
    data: { id: generateId(), name: 'Ag', urn: `${org.urn}:ag`, organizationId: org.id, visibility: 'PUBLIC' },
  });
  await createDbAppAgent(db, app.id, agent.id);
});

const apollo = new ApolloServer<Context>({ typeDefs, resolvers });
async function run(query: string, ctx: Context, variables: Record<string, unknown> = {}) {
  const res = await apollo.executeOperation({ query, variables }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult;
}

const INCLUDED = 'id name urn description appType portalUrl createdAt updatedAt properties propertiesRevision viewerManages viewerAppUserMemoryClasses selfJoin { state }';
const WITHHELD_NULLABLE_TODAY = ['members', 'memberCount', 'aiProvider', 'aiModel', 'hasAiApiKey', 'chatbotAiConfigId', 'agentId', 'agent', 'installedAgentUrn', 'appAgents', 'agents', 'policy', 'expiresAt', 'defaultChannel', 'sharedMemory', 'teamPausedAt'];
// Non-null in the SDL before #5636: a plain member needs `null`, so they became nullable.
const WITHHELD_WAS_NON_NULL = ['availableMemberRoles', 'agentTools', 'createUserPermission', 'identifyUserMethod', 'sessionTimeoutSeconds', 'sessionDormancyDays', 'agentSessionsExpire', 'anonymousTtlDays', 'trainingMode', 'surfaces', 'sweepMode'];

describe('#5636 the gate: a plain member reads a user-owned App, everyone else is as before', () => {
  it('app(ref:) admits a plain member and refuses a stranger', async () => {
    expect((await Q.app({}, { ref: app.id }, as(cook.id)))?.id).toBe(app.id);
    await expect(Q.app({}, { ref: app.id }, as(stranger.id))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
  it('resolveUrn, the apps list and Worker.app agree', async () => {
    expect(await Q.resolveUrn(null, { urn: `hrn:app:${app.urn}` }, as(cook.id))).not.toBeNull();
    expect(await Q.resolveUrn(null, { urn: `hrn:app:${app.urn}` }, as(stranger.id))).toBeNull();
    const page = await Q.apps({}, {}, as(cook.id));
    expect(page.items.map((a: any) => a.id)).toContain(app.id);
    expect((await Q.apps({}, {}, as(stranger.id))).items.map((a: any) => a.id)).not.toContain(app.id);
    expect(((await (resolvers as any).Worker.app({ appId: app.id }, {}, as(cook.id))))?.id).toBe(app.id);
  });
  it('a removed member is refused on the next read (point query, not a cached role)', async () => {
    await db.appMember.delete({ where: { appId_userId: { appId: app.id, userId: cook.id } } });
    await expect(Q.app({}, { ref: app.id }, as(cook.id))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
  it('an org-external member of an ORG App is still refused (org Apps unchanged)', async () => {
    await expect(Q.app({}, { ref: orgApp.id }, as(stranger.id))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    // canReadApp (resolveUrn, nested reads) is the same predicate: the member arm is for USER-owned Apps only.
    expect(await Q.resolveUrn(null, { urn: `hrn:app:${orgApp.urn}` }, as(stranger.id))).toBeNull();
  });
  it('an impersonated caller never reaches a user-owned App by membership', async () => {
    await expect(Q.app({}, { ref: app.id }, as(cook.id, { impersonation: { orgId: 'x' } } as never))).rejects.toBeDefined();
  });
});

describe('#5636 the member projection', () => {
  it('shows identity, properties and the member\'s own answers', async () => {
    const r = await run(`query($r: ID!) { app(ref: $r) { ${INCLUDED} } }`, as(cook.id), { r: app.id });
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    const a = (r.data as any).app;
    expect(a).toMatchObject({ id: app.id, description: 'what it is', properties: { theme: 'dark' }, propertiesRevision: 2, viewerManages: false, selfJoin: { state: 'MEMBER' } });
  });
  it('withholds the already-nullable fields as null (never [] / 0 / false)', async () => {
    const sel = WITHHELD_NULLABLE_TODAY.map((f) => (['agent', 'defaultChannel', 'sharedMemory'].includes(f) ? `${f} { id }` : ['members', 'appAgents', 'agents'].includes(f) ? `${f} { __typename }` : f)).join(' ');
    const r = await run(`query($r: ID!) { app(ref: $r) { ${sel} } }`, as(cook.id), { r: app.id });
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    for (const f of WITHHELD_NULLABLE_TODAY) expect((r.data as any).app[f], f).toBeNull();
  });
  it('withholds the formerly non-null fields as null: the SDL now allows it', async () => {
    const sel = WITHHELD_WAS_NON_NULL.join(' ');
    const r = await run(`query($r: ID!) { app(ref: $r) { ${sel} } }`, as(cook.id), { r: app.id });
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    for (const f of WITHHELD_WAS_NON_NULL) expect((r.data as any).app[f], f).toBeNull();
  });
  it('keys are refused to a plain member', async () => {
    const r = await run(`query($r: ID!) { app(ref: $r) { keys { id } } }`, as(cook.id), { r: app.id });
    expect(r.errors?.length).toBeGreaterThan(0);
  });
  it('the owner and an owner-role member keep their real values (no regression)', async () => {
    for (const who of [owner, boss]) {
      const r = await run(`query($r: ID!) { app(ref: $r) { sessionTimeoutSeconds trainingMode surfaces availableMemberRoles } }`, as(who.id), { r: app.id });
      expect(r.errors?.map((e) => e.message), String(who.id)).toBeUndefined();
      expect((r.data as any).app.sessionTimeoutSeconds).not.toBeNull();
      expect((r.data as any).app.surfaces).not.toBeNull(); // list kind
      expect((r.data as any).app.trainingMode).toBe(false); // boolean kind: a real false for the owner, null for a plain member
    }
  });
  it('a stranger reads properties as null whichever route reaches the App', async () => {
    const App_ = App.properties;
    expect(await App_({ id: app.id, organizationId: null, ownerUserId: owner.id }, {}, as(stranger.id))).toBeNull();
    expect(await App_({ id: app.id, organizationId: null, ownerUserId: owner.id }, {}, as(cook.id))).toEqual({ theme: 'dark' });
  });
});
