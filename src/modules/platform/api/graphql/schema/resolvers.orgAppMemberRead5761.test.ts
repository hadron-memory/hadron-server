/**
 * #5761 (Holger R1 + R2, 2026-11-30; QAX A + QAY A, 2026-12-02; cor:dmo:050:02, :04, :12, :20): the organization's-App half of
 * #5636. A member of an ORGANIZATION's App who is not a member of that organization (an "outside member") reads the App:
 *   - a plain (non-owner) outside member gets the member projection: identity, properties, the member's own answers and
 *     `organizationId`; every other field answers `null` = withheld and `keys` refuses;
 *   - an outside member holding the `owner` role gets the manager's view: each field as an organization ADMIN reads it, except
 *     `organization` (its own gate, #2557), the Agent fields (the Agent's own read gate), `canDelete` (deleteApp's own gate)
 *     and the viewer's own answers (`selfJoin`, `viewerAppUserMemoryClasses`).
 * Every caller who read the App before keeps their view.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { appFieldInventory, REQUIRED_ARG_FIXTURES } from '../../../test/appFieldInventory.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const Q = resolvers.Query as any;
const as = (userId: string, over: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...over }) as Context;

const user = (handle: string) => db.user.create({ data: { id: generateId(), name: handle, handle, roles: ['READER'] as never } });

let orgId: string;
let orgUrn: string;
let app: { id: string; urn: string };
/** cook: plain outside member. boss: outside owner-role member. admin / reader: the organization's ADMIN and READER.
 * readerCook: an org READER who also holds a plain AppMember row. stranger: no row at all. */
let cook: { id: string }, boss: { id: string }, admin: { id: string }, reader: { id: string }, readerCook: { id: string }, stranger: { id: string };
let agentId: string;
let teamId: string;
let keyId: string;

beforeEach(async () => {
  await cleanDb(db);
  [cook, boss, admin, reader, readerCook, stranger] = await Promise.all(
    ['oacook', 'oaboss', 'oaadmin', 'oareader', 'oareadercook', 'oastranger'].map(user),
  );
  orgUrn = `oaorg-${generateId().slice(-6)}`;
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'OaOrg', urn: orgUrn } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin.id, role: 'ADMIN' } as never });
  await db.orgMember.create({ data: { organizationId: orgId, userId: reader.id, role: 'READER' } as never });
  await db.orgMember.create({ data: { organizationId: orgId, userId: readerCook.id, role: 'READER' } as never });
  app = await db.app.create({
    data: {
      id: generateId(), name: 'oaapp', urn: `${orgUrn}:oaapp`, organizationId: orgId,
      description: 'what it is', properties: { theme: 'dark' }, propertiesRevision: 2,
      policy: { rules: [] }, expiresAt: new Date(Date.now() + 86_400_000), teamPausedAt: new Date(),
    },
  });
  await createDbAppMember(db, app.id, cook.id, 'cook');
  await createDbAppMember(db, app.id, boss.id, 'owner');
  await createDbAppMember(db, app.id, readerCook.id, 'cook');
  // A PUBLIC Agent, so the Agent's own read gate admits every reader and the install fields can be compared byte for byte.
  const agent = await db.agent.create({ data: { id: generateId(), name: 'OaAg', urn: `${orgUrn}:oaag`, organizationId: orgId, visibility: 'PUBLIC' } });
  agentId = agent.id;
  await createDbAppAgent(db, app.id, agent.id);
  // Every withheld field carries a value for a reader who may see it, so each withhold can fail.
  const team = await db.memory.create({ data: {
    id: generateId(), name: 'Team', urn: `${orgUrn}:oateam`, class: 'app', appId: app.id, organizationId: orgId, sharedMemoryOfAgentId: agentId,
  } as never });
  teamId = team.id;
  const root = await db.node.create({ data: { memoryId: team.id, loc: 'chats:team', name: 'team', nodeType: 'chat' } });
  const channel = await db.channel.create({ data: { memoryId: team.id, loc: 'chats:team', name: 'team', chatRootNodeId: root.id } });
  await db.aiServiceConfig.create({ data: { id: generateId(), name: 'default', appId: app.id, provider: 'anthropic', model: 'claude-x', apiKeyEncrypted: 'ciphertext-not-a-real-key' } });
  const chat = await db.aiServiceConfig.create({ data: { id: generateId(), name: 'chat', appId: app.id, provider: 'anthropic', model: 'claude-y', apiKeyEncrypted: 'ciphertext-not-a-real-key' } });
  await db.app.update({ where: { id: app.id }, data: { defaultChannelId: channel.id, chatbotAiConfigId: chat.id } });
  const linked = await db.memory.create({ data: {
    id: generateId(), name: 'Linked', urn: `${orgUrn}:oalinked`, class: 'knowledge', visibility: 'PUBLIC', organizationId: orgId,
  } as never });
  await db.appMemoryLink.create({ data: { appId: app.id, memoryId: linked.id, attachedBy: admin.id } });
  keyId = (await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: `h-${generateId()}`, keyPreview: 'abcd' } })).id;
});

const apollo = new ApolloServer<Context>({ typeDefs, resolvers });
async function run(query: string, ctx: Context, variables: Record<string, unknown> = {}) {
  const res = await apollo.executeOperation({ query, variables }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult;
}
const readApp = (sel: string, ctx: Context) => run(`query($r: ID!) { app(ref: $r) { ${sel} } }`, ctx, { r: app.id });

/** The member projection (R1, R2, QAX A): identity, properties, the member's own answers and the owning organization's id. */
const PROJECTION = new Set([
  'id', 'name', 'urn', 'description', 'appType', 'portalUrl', 'createdAt', 'updatedAt', 'organizationId', 'organization',
  'properties', 'propertiesRevision', 'selfJoin', 'viewerManages', 'viewerAppUserMemoryClasses',
  'role', // deprecated constant READER for every caller (#4464)
]);

/** Every field of the App, each with a value for a manager (the comparison selection of (iii) and (viii)). */
const FULL = `id name urn description appType portalUrl createdAt updatedAt properties propertiesRevision role organizationId
  availableMemberRoles teamPausedAt sweepMode policy agentId installedAgentUrn trainingMode surfaces memberCount agentTools
  aiProvider aiModel hasAiApiKey expiresAt createUserPermission identifyUserMethod sessionTimeoutSeconds sessionDormancyDays
  agentSessionsExpire anonymousTtlDays chatbotAiConfigId viewerManages
  agent { id } agents { id } appAgents { agent { id } } members { userId role } keys { id }
  defaultChannel { id } sharedMemory { id } attachedMemories { memory { id } active attachedById }`;
/** The fields an outside owner-role member reads differently from an organization ADMIN, each by its own stated gate. */
const VIEWER_OR_OWN_GATE = 'organization { id } canDelete selfJoin { state } viewerAppUserMemoryClasses';

describe('#5761 (i) a plain outside member reads an organization\'s App, with the member projection', () => {
  it('app(ref:) admits them and answers the admitted fields with values', async () => {
    const r = await readApp('id name urn description appType portalUrl createdAt updatedAt properties propertiesRevision organizationId viewerManages viewerAppUserMemoryClasses selfJoin { state } role', as(cook.id));
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    const a = (r.data as any).app;
    expect(a).toMatchObject({
      id: app.id, name: 'oaapp', description: 'what it is', appType: expect.any(String), properties: { theme: 'dark' }, propertiesRevision: 2,
      organizationId: orgId, viewerManages: false, selfJoin: { state: 'MEMBER' }, role: 'READER',
    });
    expect(a.urn).toContain('oaapp');
    expect(a.createdAt).toBeTruthy();
    expect(Array.isArray(a.viewerAppUserMemoryClasses)).toBe(true);
  });
  it('a stranger (no row) is still refused', async () => {
    await expect(Q.app({}, { ref: app.id }, as(stranger.id))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});

describe('#5761 (ii) every App read surface admits the outside member, and still refuses a stranger', () => {
  for (const [label, who] of [['plain', () => cook], ['owner-role', () => boss]] as const) {
    it(`${label}: resolveUrn, the apps list, Worker.app, AppRun.app, AppMember.app, selfJoin, properties, effectiveAccess`, async () => {
      const id = who().id;
      expect(await Q.resolveUrn(null, { urn: `hrn:app:${app.urn}` }, as(id))).toMatchObject({ kind: 'app', id: app.id });
      expect((await Q.apps({}, {}, as(id))).items.map((a: any) => a.id)).toContain(app.id);
      expect((await (resolvers as any).Worker.app({ appId: app.id }, {}, as(id)))?.id).toBe(app.id);
      expect((await (resolvers as any).AppRun.app({ appId: app.id }, {}, as(id)))?.id).toBe(app.id);
      expect((await (resolvers as any).AppMember.app({ appId: app.id }, {}, as(id)))?.id).toBe(app.id);
      expect(await (resolvers as any).App.selfJoin({ id: app.id }, {}, as(id))).toEqual({ state: 'MEMBER', role: null });
      expect(await (resolvers as any).App.properties({ id: app.id, organizationId: orgId, ownerUserId: null }, {}, as(id))).toEqual({ theme: 'dark' });
      const audit = await run(`query($u: ID!, $r: ID!) { effectiveAccess(user: $u, resource: $r) { canRead } }`, as(id), { u: id, r: `hrn:app:${app.urn}` });
      expect(audit.errors?.map((e) => e.message)).toBeUndefined();
      expect((audit.data as any).effectiveAccess.canRead).toBe(true);
    });
  }
  it('a stranger is refused on each surface', async () => {
    const id = stranger.id;
    expect(await Q.resolveUrn(null, { urn: `hrn:app:${app.urn}` }, as(id))).toBeNull();
    expect((await Q.apps({}, {}, as(id))).items.map((a: any) => a.id)).not.toContain(app.id);
    expect(await (resolvers as any).Worker.app({ appId: app.id }, {}, as(id))).toBeNull();
    expect(await (resolvers as any).AppRun.app({ appId: app.id }, {}, as(id))).toBeNull();
    expect(await (resolvers as any).App.selfJoin({ id: app.id }, {}, as(id))).toBeNull();
    expect(await (resolvers as any).App.properties({ id: app.id, organizationId: orgId, ownerUserId: null }, {}, as(id))).toBeNull();
  });
  it('the list total counts the App for the outside member (the arm is in the where, not a page filter)', async () => {
    const page = await Q.apps({}, { limit: 0 }, as(cook.id));
    expect(page.total).toBe(1);
  });
});

describe('#5761 (iii) control: an org member, an org ADMIN and an org member who also holds a member row keep their full view', () => {
  for (const [label, who] of [['org READER', () => reader], ['org ADMIN', () => admin], ['org READER with a plain member row', () => readerCook]] as const) {
    it(`${label}: every manager-populated field answers a value (no projection)`, async () => {
      const r = await readApp(FULL.replace('keys { id }', ''), as(who().id));
      expect(r.errors?.map((e) => e.message)).toBeUndefined();
      const a = (r.data as any).app;
      for (const f of ['availableMemberRoles', 'policy', 'agentId', 'installedAgentUrn', 'trainingMode', 'surfaces', 'memberCount', 'aiProvider', 'aiModel', 'hasAiApiKey', 'expiresAt', 'teamPausedAt', 'sessionTimeoutSeconds', 'agent', 'agents', 'appAgents', 'members']) {
        expect(a[f], `${label}: ${f}`).not.toBeNull();
      }
      expect(a.organizationId).toBe(orgId);
    });
  }
  it('the org ADMIN still lists the keys', async () => {
    const r = await readApp('keys { id }', as(admin.id));
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    expect((r.data as any).app.keys.map((k: any) => k.id)).toEqual([keyId]);
  });
});

describe('#5761 (iv) the plain outside member\'s projection: every other field is withheld', () => {
  it('the exhaustive walk over the App type finds no field outside the projection with a value', async () => {
    const { checked, leaks, unproven, missingFixture } = await appFieldInventory(
      typeDefs as string,
      (sel) => readApp(sel, as(cook.id)),
      PROJECTION,
      REQUIRED_ARG_FIXTURES,
    );
    expect(missingFixture).toEqual([]);
    expect(unproven).toEqual([]);
    expect(checked).toBeGreaterThan(40);
    expect(leaks).toEqual([]);
  });
  it('the fields with a value for a manager are null for the plain outside member (QAY A: the four AI fields included)', async () => {
    const r = await readApp(FULL.replace('keys { id }', ''), as(cook.id));
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    const a = (r.data as any).app;
    for (const f of ['availableMemberRoles', 'policy', 'agentId', 'installedAgentUrn', 'trainingMode', 'surfaces', 'memberCount', 'agentTools',
      'aiProvider', 'aiModel', 'hasAiApiKey', 'chatbotAiConfigId', 'expiresAt', 'teamPausedAt', 'sweepMode', 'createUserPermission', 'identifyUserMethod',
      'sessionTimeoutSeconds', 'sessionDormancyDays', 'agentSessionsExpire', 'anonymousTtlDays', 'agent', 'agents', 'appAgents', 'members',
      'defaultChannel', 'sharedMemory', 'attachedMemories']) {
      expect(a[f], f).toBeNull();
    }
  });
  it('organizationId answers the owning organization (QAX A); the organization object stays null (#2557)', async () => {
    const r = await readApp('organizationId organization { id }', as(cook.id));
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    expect((r.data as any).app).toEqual({ organizationId: orgId, organization: null });
  });
  it('keys refuses', async () => {
    const r = await readApp('keys { id }', as(cook.id));
    expect(r.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  });
  it('canDelete answers null to them (withheld, not false)', async () => {
    expect((await readApp('canDelete', as(cook.id))).data).toEqual({ app: { canDelete: null } });
  });
});

describe('#5761 (v) no reach past the record for the plain outside member', () => {
  it('memory reach is what it was: the App read adds no memory id', async () => {
    const before = [...(await getAccessibleMemoryIds(as(cook.id)))].sort();
    await readApp(FULL.replace('keys { id }', ''), as(cook.id));
    const after = [...(await getAccessibleMemoryIds(as(cook.id)))].sort();
    expect(after).toEqual(before);
  });
  it('the install lists\' row check drops the App for a plain outside member and keeps it for an owner-role one (not only the prefilter)', async () => {
    const { keepInstallListAudience } = await import('../../../../../composition/api/graphql/schema/resolvers.types.js');
    const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    expect((await keepInstallListAudience(as(cook.id), [row])).map((a) => a.id)).toEqual([]);
    expect((await keepInstallListAudience(as(boss.id), [row])).map((a) => a.id)).toEqual([app.id]);
    expect((await keepInstallListAudience(as(reader.id), [row])).map((a) => a.id)).toEqual([app.id]);
  });
  it('the install lists of the Agent do not name the App to them (the install fact is withheld)', async () => {
    const seen = (await (resolvers as any).Agent.apps({ id: agentId }, {}, as(cook.id))).map((a: any) => a.id);
    expect(seen).not.toContain(app.id);
    const rows = await (resolvers as any).Agent.appAgents({ id: agentId }, {}, as(cook.id));
    expect(rows.map((r: any) => r.appId)).not.toContain(app.id);
  });
});

describe('#5761 (vi) an impersonated session holding the member row is refused', () => {
  it('app(ref:), resolveUrn and the list refuse it', async () => {
    const imp = as(cook.id, { impersonation: { orgId: 'other-org' } } as never);
    await expect(Q.app({}, { ref: app.id }, imp)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await Q.resolveUrn(null, { urn: `hrn:app:${app.urn}` }, imp)).toBeNull();
    expect((await Q.apps({}, {}, imp)).items.map((a: any) => a.id)).not.toContain(app.id);
    const impBoss = as(boss.id, { impersonation: { orgId: 'other-org' } } as never);
    await expect(Q.app({}, { ref: app.id }, impBoss)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
  it('the row filter and the install lists refuse it too (the list prefilter\'s own impersonation check)', async () => {
    const impBoss = as(boss.id, { impersonation: { orgId: 'other-org' } } as never);
    expect((await (resolvers as any).Agent.apps({ id: agentId }, {}, impBoss)).map((a: any) => a.id)).not.toContain(app.id);
    expect((await (resolvers as any).Agent.appAgents({ id: agentId }, {}, impBoss)).map((r: any) => r.appId)).not.toContain(app.id);
    expect(await (resolvers as any).AppMember.app({ appId: app.id }, {}, as(cook.id, { impersonation: { orgId: 'other-org' } } as never))).toBeNull();
  });
});

describe('#5761 the shared row filter decides on its own (not only behind its callers\' prefilters)', () => {
  it('admits a live member row, refuses it under impersonation, and refuses a row loaded before the App was deleted', async () => {
    const { filterReadableAppRows } = await import('../../../../../composition/api/graphql/schema/resolvers.types.js');
    const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    expect((await filterReadableAppRows(as(cook.id), [row])).map((a) => a.id)).toEqual([app.id]);
    expect(await filterReadableAppRows(as(cook.id, { impersonation: { orgId: 'other-org' } } as never), [row])).toEqual([]);
    expect(await filterReadableAppRows(as(stranger.id), [row])).toEqual([]);
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await filterReadableAppRows(as(cook.id), [row])).toEqual([]); // the stale row says live; the statement reads the App
  });
});

describe('#5761 (vii) a deleted App and a removed member fail closed', () => {
  it('a deleted App is not found and not listed; its row read later is withheld field by field', async () => {
    const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await Q.app({}, { ref: app.id }, as(cook.id))).toBeNull();
    expect((await Q.apps({}, {}, as(cook.id))).items.map((a: any) => a.id)).not.toContain(app.id);
    expect(await (resolvers as any).Worker.app({ appId: app.id }, {}, as(cook.id))).toBeNull();
    expect(await (resolvers as any).App.sessionTimeoutSeconds(row, {}, as(cook.id))).toBeNull();
    expect(await (resolvers as any).App.aiProvider(row, {}, as(cook.id))).toBeNull();
  });
  it('a parent row loaded before the deletion does not admit: the point query reads the live App (properties, install lists)', async () => {
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    const stale = { id: app.id, organizationId: orgId, ownerUserId: null };
    expect(await (resolvers as any).App.properties(stale, {}, as(cook.id))).toBeNull();
    expect((await (resolvers as any).Agent.apps({ id: agentId }, {}, as(boss.id))).map((a: any) => a.id)).not.toContain(app.id);
  });
  it('a member whose row is gone is refused on the next read (point query)', async () => {
    expect((await Q.app({}, { ref: app.id }, as(cook.id)))?.id).toBe(app.id);
    await db.appMember.delete({ where: { appId_userId: { appId: app.id, userId: cook.id } } });
    await expect(Q.app({}, { ref: app.id }, as(cook.id))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await Q.resolveUrn(null, { urn: `hrn:app:${app.urn}` }, as(cook.id))).toBeNull();
    expect((await Q.apps({}, {}, as(cook.id))).items.map((a: any) => a.id)).not.toContain(app.id);
  });
});

describe('#5761 (viii) an outside owner-role member reads the manager\'s view', () => {
  it('every field answers as the org ADMIN reads it, byte for byte', async () => {
    const [mine, theirs] = await Promise.all([readApp(FULL, as(boss.id)), readApp(FULL, as(admin.id))]);
    expect(mine.errors?.map((e) => e.message)).toBeUndefined();
    expect(theirs.errors?.map((e) => e.message)).toBeUndefined();
    expect(JSON.stringify(mine.data)).toBe(JSON.stringify(theirs.data));
    expect((mine.data as any).app.keys.map((k: any) => k.id)).toEqual([keyId]);
    expect((mine.data as any).app.viewerManages).toBe(true);
  });
  it('the exceptions answer by their own gates: organization null, canDelete false (deleteApp is org ADMIN), selfJoin MEMBER', async () => {
    const r = await readApp(VIEWER_OR_OWN_GATE, as(boss.id));
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    expect((r.data as any).app).toMatchObject({ organization: null, canDelete: false, selfJoin: { state: 'MEMBER' } });
  });
  it('an organization-visibility Agent stays behind the Agent\'s own read gate (no Agent reach through the App)', async () => {
    const priv = await db.agent.create({ data: { id: generateId(), name: 'OaPriv', urn: `${orgUrn}:oapriv`, organizationId: orgId, visibility: 'ORGANIZATION' } as never });
    await db.appAgent.deleteMany({ where: { appId: app.id } });
    await createDbAppAgent(db, app.id, priv.id);
    const sel = 'agentId installedAgentUrn agent { id } agents { id }';
    const [mine, theirs] = await Promise.all([readApp(sel, as(boss.id)), readApp(sel, as(admin.id))]);
    expect((theirs.data as any).app).toMatchObject({ agentId: priv.id, agent: { id: priv.id }, agents: [{ id: priv.id }] });
    expect((mine.data as any).app).toMatchObject({ agentId: null, agent: null, agents: [], installedAgentUrn: null });
  });
  it('memory reach is unchanged for them too', async () => {
    const before = [...(await getAccessibleMemoryIds(as(boss.id)))].sort();
    await readApp(FULL, as(boss.id));
    expect([...(await getAccessibleMemoryIds(as(boss.id)))].sort()).toEqual(before);
  });
  it('the Agent install lists name the App to them (a manager reads the install fact)', async () => {
    expect((await (resolvers as any).Agent.apps({ id: agentId }, {}, as(boss.id))).map((a: any) => a.id)).toContain(app.id);
    expect((await (resolvers as any).Agent.appAgents({ id: agentId }, {}, as(boss.id))).map((r: any) => r.appId)).toContain(app.id);
  });
  it('a demotion committed before the read gives the member projection; a removal refuses', async () => {
    await db.appMember.update({ where: { appId_userId: { appId: app.id, userId: boss.id } }, data: { role: 'cook' } });
    const r = await readApp('id sessionTimeoutSeconds aiProvider memberCount', as(boss.id));
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    expect((r.data as any).app).toEqual({ id: app.id, sessionTimeoutSeconds: null, aiProvider: null, memberCount: null });
    expect((await readApp('keys { id }', as(boss.id))).errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    await db.appMember.delete({ where: { appId_userId: { appId: app.id, userId: boss.id } } });
    await expect(Q.app({}, { ref: app.id }, as(boss.id))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});

describe('#5761 the team memory is the App\'s (fixture check)', () => {
  it('the org ADMIN reads the team space through sharedMemory, so the withhold above can fail', async () => {
    const r = await readApp('sharedMemory { id } defaultChannel { id } attachedMemories { active }', as(admin.id));
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    expect((r.data as any).app.sharedMemory).toEqual({ id: teamId });
    expect((r.data as any).app.defaultChannel).not.toBeNull();
    expect((r.data as any).app.attachedMemories).toHaveLength(1);
  });
});

/** The App fields that need no argument, each as a selection (a composite field selects `__typename`). */
async function everyAppFieldSelection(): Promise<{ name: string; sel: string }[]> {
  const { buildSchema, isCompositeType, isNonNullType, getNamedType } = await import('graphql');
  const App_ = (buildSchema(typeDefs as string) as any).getType('App');
  return (Object.values(App_.getFields()) as any[])
    .filter((f) => !f.args.some((a: any) => isNonNullType(a.type) && a.defaultValue === undefined))
    .map((f) => ({ name: f.name, sel: isCompositeType(getNamedType(f.type)) ? `${f.name} { __typename }` : f.name }));
}

describe('#5761 blind F1: a platform ADMIN or OWNER with no organization or App row keeps the full view', () => {
  for (const role of ['ADMIN', 'OWNER'] as const) {
    it(`${role}: every manager-populated field answers a value, and the row filter and the install lists keep the App`, async () => {
      const ctx = as(stranger.id, { roles: [role] });
      const r = await readApp(FULL.replace('keys { id }', ''), ctx);
      expect(r.errors?.map((e) => e.message)).toBeUndefined();
      const a = (r.data as any).app;
      for (const f of ['availableMemberRoles', 'policy', 'agentId', 'trainingMode', 'surfaces', 'memberCount', 'aiProvider', 'aiModel',
        'hasAiApiKey', 'chatbotAiConfigId', 'expiresAt', 'teamPausedAt', 'sessionTimeoutSeconds', 'agents', 'appAgents', 'members']) {
        expect(a[f], `${role}: ${f}`).not.toBeNull();
      }
      const { filterReadableAppRows, keepInstallListAudience } = await import('../../../../../composition/api/graphql/schema/resolvers.types.js');
      const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
      expect((await filterReadableAppRows(ctx, [row])).map((x) => x.id)).toEqual([app.id]);
      expect((await keepInstallListAudience(ctx, [row])).map((x) => x.id)).toEqual([app.id]);
    });
  }
});

describe('#5761 blind F11: the projection follows the organization membership as it is now', () => {
  it('an org member whose organization membership was revoked, keeping a plain member row, drops to the projection', async () => {
    expect((await readApp('policy', as(readerCook.id))).data).toEqual({ app: { policy: { rules: [] } } });
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: readerCook.id }, data: { deletedAt: new Date() } as never });
    const r = await readApp('id policy organizationId', as(readerCook.id));
    expect(r.errors).toBeUndefined();
    expect((r.data as any).app).toEqual({ id: app.id, policy: null, organizationId: orgId });
  });
  it('a member of ANOTHER organization holding a plain member row is an outside member (the projection)', async () => {
    const other = await user('oaother');
    const otherOrg = await db.organization.create({ data: { id: generateId(), name: 'OaOther', urn: `oaother-${generateId().slice(-6)}` } });
    await db.orgMember.create({ data: { organizationId: otherOrg.id, userId: other.id, role: 'ADMIN' } as never });
    expect((await readApp('id', as(other.id))).data).toEqual({ app: null }); // no row yet: refused
    await createDbAppMember(db, app.id, other.id, 'cook');
    const r = await readApp('id policy aiModel', as(other.id));
    expect(r.errors).toBeUndefined();
    expect((r.data as any).app).toEqual({ id: app.id, policy: null, aiModel: null });
  });
  it('a caller with no user (an App key) is left to the row filter: the install lists keep an organization\'s row as before', async () => {
    const { keepInstallListAudience } = await import('../../../../../composition/api/graphql/schema/resolvers.types.js');
    const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    const keyCtx = { db, roles: [], appId: app.id, appKeyId: keyId } as unknown as Context;
    expect((await keepInstallListAudience(keyCtx, [row])).map((x) => x.id)).toEqual([app.id]);
  });
});

describe('#5761 blind F3: the member-only verdict is decided once per App per request, not once per withheld field', () => {
  /** A context whose database counts the membership statements the read issues. */
  function counted(userId: string) {
    const calls: string[] = [];
    const watch = new Set(['orgMember', 'appMember', 'app']);
    const proxied = new Proxy(db as any, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        if (typeof prop !== 'string' || !watch.has(prop)) return v;
        return new Proxy(v, { get(t, m, r) {
          const fn = Reflect.get(t, m, r);
          return typeof fn === 'function' ? (...args: unknown[]) => { calls.push(`${prop}.${String(m)}`); return fn.apply(t, args); } : fn;
        } });
      },
    });
    return { ctx: { db: proxied, userId, roles: ['READER'] } as Context, calls };
  }
  const ALL_WITHHELD = 'agentTools createUserPermission identifyUserMethod expiresAt sessionTimeoutSeconds sessionDormancyDays agentSessionsExpire anonymousTtlDays trainingMode surfaces policy sweepMode teamPausedAt';
  for (const [label, who] of [['org member', () => reader], ['outside member', () => cook]] as const) {
    it(`${label}: all 13 withheld columns cost the same statements as one`, async () => {
      const one = counted(who().id);
      expect((await readApp('id policy', one.ctx)).errors).toBeUndefined();
      const all = counted(who().id);
      expect((await readApp(`id ${ALL_WITHHELD}`, all.ctx)).errors).toBeUndefined();
      expect(all.calls.length).toBeGreaterThan(0);
      expect(all.calls).toEqual(one.calls);
    });
  }
});

describe('#5761 blind F10: the outside owner-role member reads every App field as the org ADMIN does, but the stated gates', () => {
  it('the exhaustive walk compares each field (not only the FULL selection)', async () => {
    const OWN_GATE = new Set(['organization', 'canDelete', 'selfJoin', 'viewerAppUserMemoryClasses']);
    const fields = await everyAppFieldSelection();
    expect(fields.length).toBeGreaterThan(40);
    const differ: string[] = [];
    for (const { name, sel } of fields) {
      if (OWN_GATE.has(name)) continue;
      const [mine, theirs] = await Promise.all([readApp(sel, as(boss.id)), readApp(sel, as(admin.id))]);
      if (JSON.stringify(mine) !== JSON.stringify(theirs)) differ.push(name);
    }
    expect(differ).toEqual([]);
  });
});

describe('#5761 SEC10 P2-1: a deleted organization\'s App is refused to its member rows, as to a stranger', () => {
  /** Each surface's answer, with the thrown code in place of a value, so a member compares to a stranger byte for byte. */
  async function surfaces(id: string) {
    const { filterReadableAppRows, keepInstallListAudience } = await import('../../../../../composition/api/graphql/schema/resolvers.types.js');
    const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    const code = (p: Promise<unknown>) => p.then((v: any) => ({ value: v?.id ?? v ?? null }), (e: any) => ({ code: e?.extensions?.code ?? String(e) }));
    const full = await readApp(FULL, as(id));
    return {
      app: await code(Q.app({}, { ref: app.id }, as(id))),
      full: { data: full.data ?? null, codes: full.errors?.map((e) => e.extensions?.code) ?? null },
      resolveUrn: await Q.resolveUrn(null, { urn: `hrn:app:${app.urn}` }, as(id)),
      apps: (await Q.apps({}, {}, as(id))).items.map((a: any) => a.id),
      total: (await Q.apps({}, { limit: 0 }, as(id))).total,
      worker: await code((resolvers as any).Worker.app({ appId: app.id }, {}, as(id))),
      run: await code((resolvers as any).AppRun.app({ appId: app.id }, {}, as(id))),
      member: await code((resolvers as any).AppMember.app({ appId: app.id }, {}, as(id))),
      properties: await code((resolvers as any).App.properties({ id: app.id, organizationId: orgId, ownerUserId: null }, {}, as(id))),
      rowFilter: (await filterReadableAppRows(as(id), [row])).map((a) => a.id),
      installAudience: (await keepInstallListAudience(as(id), await filterReadableAppRows(as(id), [row]))).map((a) => a.id),
      agentApps: (await (resolvers as any).Agent.apps({ id: agentId }, {}, as(id))).map((a: any) => a.id),
      agentAppAgents: (await (resolvers as any).Agent.appAgents({ id: agentId }, {}, as(id))).map((r: any) => r.appId),
    };
  }
  for (const [label, who] of [['plain outside member', () => cook], ['outside owner-role member', () => boss], ['org READER with a member row', () => readerCook]] as const) {
    it(`${label}: admitted while the organization is live, refused like a stranger once it is deleted`, async () => {
      expect((await surfaces(who().id)).rowFilter).toEqual([app.id]); // the fixture admits them first, so the refusal can fail
      await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
      const theirs = await surfaces(who().id);
      expect(theirs.rowFilter).toEqual([]);
      expect(theirs.apps).not.toContain(app.id);
      const strangers = await surfaces(stranger.id);
      if (who() === boss) {
        // App.properties also admits whoever manages the App (managesApp), whose owner-role arm predates #5761 and does not
        // test a live organization: hadron-server#5978. Every surface of this PR's member arm is pinned; that one is not.
        const { properties: _theirs, ...rest } = theirs;
        const { properties: _strangers, ...strangerRest } = strangers;
        expect(rest).toEqual(strangerRest);
      } else {
        expect(theirs).toEqual(strangers);
      }
    });
  }
  it('the list prefilters refuse on their own (not only behind the row filter)', async () => {
    const { orgAppMemberWhere, orgAppOwnerMemberWhere } = await import('./resolvers.helpers.app.js');
    const ids = async (where: object) => (await db.app.findMany({ where, select: { id: true } })).map((a) => a.id);
    expect(await ids(orgAppMemberWhere(cook.id))).toEqual([app.id]);
    expect(await ids(orgAppOwnerMemberWhere(boss.id))).toEqual([app.id]);
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    expect(await ids(orgAppMemberWhere(cook.id))).toEqual([]);
    expect(await ids(orgAppOwnerMemberWhere(boss.id))).toEqual([]);
  });
  it('the point query refuses on its own, for a row read before the deletion', async () => {
    const { isOrgAppMember } = await import('../../../../core/api/graphql/schema/resolvers.helpers.js');
    const { isOrgAppOwnerMember } = await import('./resolvers.helpers.app.js');
    const live = { id: app.id, ownerUserId: null, deletedAt: null };
    expect(await isOrgAppMember(as(cook.id), live)).toBe(true);
    expect(await isOrgAppOwnerMember(as(boss.id), live)).toBe(true);
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    expect(await isOrgAppMember(as(cook.id), live)).toBe(false);
    expect(await isOrgAppOwnerMember(as(boss.id), live)).toBe(false);
  });
});
