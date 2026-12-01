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
let agentId: string;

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
  agentId = agent.id;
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
    expect(await Q.resolveUrn(null, { urn: `hrn:app:${app.urn}` }, as(cook.id))).toMatchObject({ kind: 'app', id: app.id });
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
    await expect(Q.app({}, { ref: app.id }, as(cook.id, { impersonation: { orgId: 'x' } } as never))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});

describe('#5636 org Apps are unchanged: an org member still reads an org App with real values', () => {
  it('a READER of the owning organization reads the org App (not through the member arm)', async () => {
    const r = await run(`query($r: ID!) { app(ref: $r) { id name sessionTimeoutSeconds trainingMode surfaces } }`, as(orgOnlyMember.id), { r: orgApp.id });
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    expect((r.data as any).app).toMatchObject({ id: orgApp.id, trainingMode: false });
    expect((r.data as any).app.sessionTimeoutSeconds).not.toBeNull();
    expect((r.data as any).app.surfaces).not.toBeNull();
  });
});

describe('#5636 the member projection', () => {
  it('shows identity, properties and the member\'s own answers', async () => {
    const r = await run(`query($r: ID!) { app(ref: $r) { ${INCLUDED} } }`, as(cook.id), { r: app.id });
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    const a = (r.data as any).app;
    expect(a).toMatchObject({ id: app.id, name: 'mrapp', description: 'what it is', properties: { theme: 'dark' }, propertiesRevision: 2, viewerManages: false, selfJoin: { state: 'MEMBER' } });
    expect(Array.isArray(a.viewerAppUserMemoryClasses)).toBe(true);
    expect(a.createdAt).toBeTruthy();
    expect(a.urn).toContain('mrapp');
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
    expect(r.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  });
  it('the owner and an owner-role member keep their real values (no regression)', async () => {
    for (const who of [owner, boss]) {
      const r = await run(`query($r: ID!) { app(ref: $r) { sessionTimeoutSeconds trainingMode surfaces availableMemberRoles } }`, as(who.id), { r: app.id });
      expect(r.errors?.map((e) => e.message), String(who.id)).toBeUndefined();
      expect((r.data as any).app.sessionTimeoutSeconds).not.toBeNull();
      expect((r.data as any).app.surfaces).not.toBeNull(); // list kind
      expect((r.data as any).app.availableMemberRoles).not.toBeNull();
      expect((r.data as any).app.trainingMode).toBe(false); // boolean kind: a real false for the owner, null for a plain member
    }
  });
  it('a stranger reads properties as null whichever route reaches the App', async () => {
    const App_ = App.properties;
    expect(await App_({ id: app.id, organizationId: null, ownerUserId: owner.id }, {}, as(stranger.id))).toBeNull();
    expect(await App_({ id: app.id, organizationId: null, ownerUserId: owner.id }, {}, as(cook.id))).toEqual({ theme: 'dark' });
  });
});

// Jorge F1 / Rook P3-1: a withhold is only pinned when the field HAS a value for someone who may read it. This App has every
// withheld field set; the owner reads each real value and a plain member reads null, so deleting any one guard turns a pin red.
describe('#5636 every withheld field is populated, so each guard is pinned', () => {
  beforeEach(async () => {
    const team = await db.memory.create({ data: {
      id: generateId(), name: 'Team', urn: `mrteam-${generateId().slice(-6)}:team`, class: 'app', appId: app.id, ownerUserId: owner.id, sharedMemoryOfAgentId: agentId,
    } as never });
    const root = await db.node.create({ data: { memoryId: team.id, loc: 'chats:team', name: 'team', nodeType: 'chat' } });
    const channel = await db.channel.create({ data: { memoryId: team.id, loc: 'chats:team', name: 'team', chatRootNodeId: root.id } });
    const chat = await db.aiServiceConfig.create({ data: { id: generateId(), name: 'chat', appId: app.id, provider: 'anthropic', model: 'claude-y', apiKeyEncrypted: 'ciphertext-not-a-real-key' } });
    await db.app.update({ where: { id: app.id }, data: {
      defaultChannelId: channel.id, chatbotAiConfigId: chat.id, policy: { rules: [] }, expiresAt: new Date(Date.now() + 86_400_000), teamPausedAt: new Date(),
    } });
    const linked = await db.memory.create({ data: {
      id: generateId(), name: 'Linked', urn: `mrlinked-${generateId().slice(-6)}:linked`, class: 'knowledge', visibility: 'PUBLIC', ownerUserId: owner.id,
    } as never });
    await db.appMemoryLink.create({ data: { appId: app.id, memoryId: linked.id, attachedBy: owner.id } });
  });

  const SEL = 'policy expiresAt teamPausedAt chatbotAiConfigId defaultChannel { id } sharedMemory { id } attachedMemories { active }';
  const FIELDS = ['policy', 'expiresAt', 'teamPausedAt', 'chatbotAiConfigId', 'defaultChannel', 'sharedMemory', 'attachedMemories'];

  it('the owner reads a real value for each, so the pins below can fail', async () => {
    const r = await run(`query($r: ID!) { app(ref: $r) { ${SEL} } }`, as(owner.id), { r: app.id });
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    for (const f of FIELDS) expect((r.data as any).app[f], f).not.toBeNull();
    expect((r.data as any).app.attachedMemories).toHaveLength(1);
  });

  it('a plain member reads null for each of them', async () => {
    const r = await run(`query($r: ID!) { app(ref: $r) { ${SEL} } }`, as(cook.id), { r: app.id });
    expect(r.errors?.map((e) => e.message)).toBeUndefined();
    for (const f of FIELDS) expect((r.data as any).app[f], f).toBeNull();
  });
});

describe('#5636 the inverse install lists withhold the App from a plain member (hadron-internal#103)', () => {
  // Inverted by hadron-internal#103: `Agent.apps` answers "this App runs this Agent", the fact App.agents withholds from a plain
  // member (cor:dmo:050:02), so a plain member gets no row; an owner-role member keeps it. Full pins: resolvers.agentAppsMember103.test.ts.
  it('Agent.apps withholds the App from a plain member and a stranger, and lists it for an owner-role member', async () => {
    const A = (resolvers as any).Agent;
    const seenBy = async (id: string) => (await A.apps({ id: agentId }, {}, as(id))).map((a: { id: string }) => a.id);
    expect(await seenBy(cook.id)).not.toContain(app.id);
    expect(await seenBy(stranger.id)).not.toContain(app.id);
    expect(await seenBy(boss.id)).toContain(app.id);
  });
});

// Bianca F1: the projection is a denylist, so a future App field would be member-visible by default. This test walks the App type
// itself: every field a plain member can read must be named in the pinned projection, or answer null / be refused.
// #5744: the walk reaches fields that take a REQUIRED argument (the arguments come from an explicit fixture map, and a field
// missing from it fails the walk), and a field counts as withheld only as a successful null or the authorization refusal AT ITS
// OWN response path; an error anywhere else withholds nothing.
type ProbeResult = { data?: any; errors?: readonly { path?: readonly (string | number)[]; extensions?: Record<string, unknown> }[] };

/**
 * The member-visible verdict of ONE probed App field: 'withheld' (a successful null, or the FORBIDDEN refusal at its own path),
 * 'leak', or 'unproven' (nothing was actually answered: no `app` object or no such key, so a null proves nothing, #5744 blind F1).
 */
export function classifyAppFieldProbe(field: string, r: ProbeResult): 'withheld' | 'leak' | 'unproven' {
  const errors = r.errors ?? [];
  const app = r.data?.app;
  const answered = app !== null && typeof app === 'object' && Object.prototype.hasOwnProperty.call(app, field);
  if (answered && app[field] !== null) return 'leak';
  const refusedHere = errors.length > 0 && errors.every((e) => e.path?.length === 2 && e.path[0] === 'app' && e.path[1] === field && e.extensions?.code === 'FORBIDDEN');
  if (errors.length === 0) return answered ? 'withheld' : 'unproven'; // a null parent with no error reads nothing
  if (refusedHere) return 'withheld'; // a refused non-null field nulls its parent: no value is visible either way
  return 'leak'; // an error at another path, or another code, withholds nothing
}

/** Per-field required arguments for a field of `type App` (e.g. `'(code: "x")'`); a required-argument field with no entry fails the walk. */
const REQUIRED_ARG_FIXTURES: Record<string, string> = {};

async function appFieldInventory(
  sdl: string,
  probe: (selection: string) => Promise<ProbeResult>,
  projection: ReadonlySet<string>,
  argFixtures: Record<string, string>,
) {
  const { buildSchema, isCompositeType, isNonNullType, getNamedType } = await import('graphql');
  const App_ = (buildSchema(sdl) as any).getType('App');
  const leaks: string[] = [];
  const unproven: string[] = [];
  const missingFixture: string[] = [];
  let checked = 0;
  for (const f of Object.values(App_.getFields()) as any[]) {
    const needsArgs = f.args.some((a: any) => isNonNullType(a.type) && a.defaultValue === undefined); // a default makes the argument omittable
    if (needsArgs && argFixtures[f.name] === undefined) { missingFixture.push(f.name); continue; }
    const call = `${f.name}${needsArgs ? argFixtures[f.name] : ''}`;
    const sel = isCompositeType(getNamedType(f.type)) ? `${call} { __typename }` : call;
    const r = await probe(sel);
    checked++;
    const verdict = classifyAppFieldProbe(f.name, r);
    if (verdict === 'unproven') unproven.push(f.name);
    else if (!projection.has(f.name) && verdict === 'leak') leaks.push(f.name);
  }
  return { checked, leaks, unproven, missingFixture };
}

describe('#5636 exhaustive: every App field is in the pinned projection or withheld from a plain member', () => {
  const PROJECTION = new Set([
    'id', 'name', 'urn', 'description', 'appType', 'portalUrl', 'createdAt', 'updatedAt', 'organizationId', 'organization',
    'properties', 'propertiesRevision', 'selfJoin', 'viewerManages', 'viewerAppUserMemoryClasses',
    'role', // deprecated constant READER for every caller (#4464): it reveals nothing
  ]);
  it('lists the App type from the SDL and reads each field as a plain member', async () => {
    const { checked, leaks, unproven, missingFixture } = await appFieldInventory(
      typeDefs as string,
      (sel) => run(`query($r: ID!) { app(ref: $r) { ${sel} } }`, as(cook.id), { r: app.id }),
      PROJECTION,
      REQUIRED_ARG_FIXTURES,
    );
    expect(missingFixture).toEqual([]);
    expect(unproven).toEqual([]); // positive control: every probe really answered
    expect(checked).toBeGreaterThan(40);
    expect(leaks).toEqual([]);
  });

  // #5744 red-first: planted fields the old walk could not see. On main the first is skipped (it has a required argument).
  describe('the walk itself is pinned with planted fields', () => {
    const planted = `${typeDefs as string}\nextend type App { plantedGuarded(code: String!): String plantedOpen: String }`;
    const plantedApollo = new ApolloServer<Context>({
      typeDefs: planted,
      resolvers: { ...(resolvers as any), App: { ...App, plantedGuarded: () => 'exposed', plantedOpen: () => 'exposed' } },
    });
    const probePlanted = async (sel: string): Promise<ProbeResult> => {
      const res = await plantedApollo.executeOperation({ query: `query($r: ID!) { app(ref: $r) { ${sel} } }`, variables: { r: app.id } }, { contextValue: as(cook.id) });
      if (res.body.kind !== 'single') throw new Error('incremental');
      return res.body.singleResult as ProbeResult;
    };
    it('a probe that answers no app at all is reported unproven, not withheld', async () => {
      const r = await appFieldInventory(planted, async () => ({ data: { app: null } }), new Set(), { plantedGuarded: '(code: "x")' });
      expect(r.leaks).toEqual([]);
      expect(r.unproven.length).toBe(r.checked);
    });
    it('a required-argument field with no fixture fails the walk (it is never skipped silently)', async () => {
      const r = await appFieldInventory(planted, probePlanted, new Set(), {});
      expect(r.missingFixture).toEqual(['plantedGuarded']);
    });
    it('a required-argument field with a fixture is read, and its exposed value is flagged', async () => {
      const r = await appFieldInventory(planted, probePlanted, new Set(), { plantedGuarded: '(code: "x")' });
      expect(r.missingFixture).toEqual([]);
      expect(r.leaks).toContain('plantedGuarded');
      expect(r.leaks).toContain('plantedOpen');
    });
  });

  describe('classifyAppFieldProbe: withheld is a null, or the refusal at the field\'s own path', () => {
    const refusal = (path: (string | number)[], code = 'FORBIDDEN') => ({ path, extensions: { code } });
    it('accepts a successful null and the FORBIDDEN refusal at its own path', () => {
      expect(classifyAppFieldProbe('f', { data: { app: { f: null } } })).toBe('withheld');
      expect(classifyAppFieldProbe('f', { data: { app: null }, errors: [refusal(['app', 'f'])] })).toBe('withheld');
      expect(classifyAppFieldProbe('f', { data: { app: { f: null } }, errors: [refusal(['app', 'f'])] })).toBe('withheld');
    });
    it('flags an exposed value even when an error sits at another path', () => {
      expect(classifyAppFieldProbe('f', { data: { app: { f: 'x' } }, errors: [refusal(['app', 'other'])] })).toBe('leak');
      expect(classifyAppFieldProbe('f', { data: { app: { f: 'x' } } })).toBe('leak');
    });
    it('a null parent or a missing key with no error proves nothing (never a vacuous pass)', () => {
      expect(classifyAppFieldProbe('f', { data: { app: null } })).toBe('unproven');
      expect(classifyAppFieldProbe('f', { data: {} })).toBe('unproven');
      expect(classifyAppFieldProbe('f', { data: { app: { g: null } } })).toBe('unproven');
      expect(classifyAppFieldProbe('f', {})).toBe('unproven');
    });
    it('a required argument with a default is omittable and needs no fixture', async () => {
      const sdl = `${typeDefs as string}\nextend type App { plantedDefaulted(n: Int! = 3): String }`;
      const r = await appFieldInventory(sdl, async () => ({ data: { app: { plantedDefaulted: null } } }), new Set(), {});
      expect(r.missingFixture).toEqual([]);
    });
    it('does not accept an unrelated error as withholding', () => {
      expect(classifyAppFieldProbe('f', { data: { app: { f: null } }, errors: [refusal(['app', 'other'])] })).toBe('leak');
      expect(classifyAppFieldProbe('f', { data: { app: { f: null } }, errors: [refusal(['app', 'f'], 'INTERNAL_SERVER_ERROR')] })).toBe('leak');
      expect(classifyAppFieldProbe('f', { data: { app: { f: null } }, errors: [refusal(['app', 'f']), refusal(['app', 'other'])] })).toBe('leak');
      expect(classifyAppFieldProbe('f', { errors: [{ extensions: { code: 'FORBIDDEN' } }] })).toBe('leak'); // no path
    });
  });
  it('the column guards are the ones the App type serves (a hand-written resolver cannot silently replace one)', async () => {
    const { MEMBER_WITHHELD_APP_COLUMNS, memberWithheldAppColumns } = await import('./resolvers.types.js');
    for (const f of MEMBER_WITHHELD_APP_COLUMNS) expect(App[f], f).toBe(memberWithheldAppColumns[f]);
  });
});

// Bianca F2: the shared predicates admit any-role members now. Every call site is listed here with why it is member-admissible; a
// new caller fails this inventory until someone reads it and adds it (a site that must stay withheld needs appMemberOnlyView).
describe('#5636 call-site inventory of requireAppRead / canReadApp / loadReadableNestedApp', () => {
  it('matches the audited list', async () => {
    const { execSync } = await import('node:child_process');
    const out = execSync(
      `grep -rnoE "(requireAppRead|canReadApp|loadReadableNestedApp)\\\\(" src --include=*.ts --exclude=*.test.ts --exclude-dir=generated | sed -E 's/:[0-9]+:/ /' | sort | uniq -c`,
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    const got = out.trim().split('\n').map((l) => l.trim().replace(/\s+/g, ' ')).sort();
    expect(got).toEqual([
      // admission points: the App record the member may read (identity + properties only; children are guarded per field)
      '1 src/api/graphql/schema/resolvers.appProperties.ts requireAppRead(', // properties: R2, a member reads them
      '1 src/api/graphql/schema/resolvers.helpers.ts requireAppRead(', // the definition
      '1 src/api/graphql/schema/resolvers.helpers.ts canReadApp(', // the definition
      '1 src/api/graphql/schema/resolvers.query.app.ts requireAppRead(', // app(ref:)
      '1 src/api/graphql/schema/resolvers.query.node.ts canReadApp(', // resolveUrn
      '1 src/api/graphql/schema/resolvers.query.org.ts requireAppRead(', // resolveUrn (the same gate)
      '1 src/api/graphql/schema/resolvers.questions.ts canReadApp(', // #5280 questions(askedByAppRef:): only narrows the list (each question keeps its own memory read gate), and names an App the member may already read
      '1 src/api/graphql/schema/resolvers.worker.ts requireAppRead(', // Worker.app: a nested App, projection applies
      // nested App objects: each returns the App, whose own fields are then projected per field
      '2 src/api/graphql/schema/resolvers.types.ts canReadApp(', // App.selfJoin and App.canDelete independently recheck App read access
      '7 src/api/graphql/schema/resolvers.types.ts loadReadableNestedApp(', // the definition + AppGrant.app, App.attachedMemories (then withheld from a member), App.members and memberCount (roster guard decides first), AppMember.app, one more nested app
      '2 src/api/graphql/schema/resolvers.types.ts requireAppRead(', // the nested loader + the run's app
    ].sort());
  });
});

// Jorge F5/F6 (delta): the member-only verdict is memoized per request context. A verdict kept across contexts would hand one
// caller's answer to another, so owner and member read the same field of the same App in both orders, each on its own context.
describe('#5636 the per-request verdict is per caller, and fails closed', () => {
  const read = async (id: string) => (await run('query($r: ID!) { app(ref: $r) { sessionTimeoutSeconds trainingMode } }', as(id), { r: app.id })).data as any;
  it('owner then member, member then owner: each caller keeps their own answer', async () => {
    for (const order of [[owner, cook], [cook, owner]]) {
      const got = new Map<string, any>();
      for (const who of order) got.set(who.id, (await read(who.id)).app);
      expect(got.get(owner.id).sessionTimeoutSeconds, 'owner').not.toBeNull();
      expect(got.get(owner.id).trainingMode, 'owner').toBe(false);
      expect(got.get(cook.id).sessionTimeoutSeconds, 'member').toBeNull();
      expect(got.get(cook.id).trainingMode, 'member').toBeNull();
    }
  });
  it('one context asked about the same App twice decides it once and stays consistent', async () => {
    const ctx = as(cook.id);
    const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    expect(await App.sessionTimeoutSeconds(row, {}, ctx)).toBeNull();
    expect(await App.trainingMode(row, {}, ctx)).toBeNull();
  });
  it('a parent with no id is withheld, and a deleted App is withheld from a member (fail closed)', async () => {
    expect(await App.sessionTimeoutSeconds({}, {}, as(cook.id))).toBeNull();
    const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await App.sessionTimeoutSeconds(row, {}, as(cook.id))).toBeNull();
    expect(await App.sessionTimeoutSeconds(row, {}, as(owner.id))).not.toBeNull(); // the owner keeps their own columns
  });
});
