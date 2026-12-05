/**
 * #3125 S1 — `App.properties` and `setAppProperties` (cor:dmo:050:02, cor:dmo:050:20; V33, V34, V43, V44, V47; Ask 5).
 * #4085 retired the task-integration namespace (cor:agt:120:01): `taskIntegrations` is an ordinary key, stored and read
 * back as written, never validated or rewritten.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, type GraphQLObjectType } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { canonicalJson } from '../../../../proj/lib/agentTasks/properties.js';
import { APP_PROPERTIES_MAX_BYTES, checkAppPropertiesShape } from '../../../lib/appProperties.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as any;
const A = (resolvers as any).App ?? {};

let orgId: string, appId: string, appUrn: string, otherAppId: string, personalAppId: string, agentId: string;
let manager: { id: string }, owner: { id: string }, member: { id: string }, outsider: { id: string }, personalOwner: { id: string };
let ada: { id: string; slug: string };

const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra });
const set = (properties: unknown, c = ctx(manager.id), appRef = appId, expectedRevision?: number) =>
  Promise.resolve().then(() => M.setAppProperties({}, { appRef, properties, expectedRevision }, c));
const read = async (c = ctx(manager.id), id = appId) => {
  const row = await db.app.findUniqueOrThrow({ where: { id } });
  return { properties: await A.properties(row, {}, c), revision: await A.propertiesRevision(row, {}, c) };
};
const events = () => db.agentTeamEvent.findMany({ where: { appId, type: 'app.properties-changed' }, orderBy: { createdAt: 'asc' } });
const stored = async (id = appId) => db.app.findUniqueOrThrow({ where: { id }, select: { properties: true, propertiesRevision: true } });
async function refused(p: Promise<unknown>, code: string, path?: string) {
  const e = await p.then(() => null, (err) => err);
  expect(e, `expected ${code}`).not.toBeNull();
  expect(e.extensions?.code).toBe(code);
  if (path !== undefined) expect(e.extensions?.path).toBe(path);
  return e as Error;
}

/** The shape the retired namespace validated. It is an arbitrary value now. */
const integration = (over: Record<string, unknown> = {}) => ({
  name: 'github', provider: 'github',
  repositories: ['Hadron-Memory/Hadron-Server', 'hadron-memory/hadron-cli'],
  readyLabel: 'cleared', excludeLabels: ['wontfix', 'Epic'],
  teams: [{ lead: 'Ada', label: 'team-ada' }],
  ...over,
});

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Props', urn: `props-${generateId()}.example` } });
  orgId = org.id;
  const user = () => db.user.create({ data: { handle: `props-${generateId()}`, roles: ['READER'] } });
  [manager, owner, member, outsider, personalOwner] = await Promise.all([user(), user(), user(), user(), user()]);
  await db.orgMember.create({ data: { organizationId: orgId, userId: manager.id, role: 'ADMIN' } });
  appUrn = `${org.urn}:team`;
  appId = (await db.app.create({ data: { name: 'Team', urn: appUrn, organizationId: orgId } })).id;
  otherAppId = (await db.app.create({ data: { name: 'Other', urn: `${org.urn}:other`, organizationId: orgId } })).id;
  personalAppId = (await db.app.create({ data: { name: 'Mine', urn: `mine-${generateId()}:mine`, ownerUserId: personalOwner.id } })).id;
  await db.appMember.create({ data: { appId, userId: owner.id, role: 'owner' } });
  await db.appMember.create({ data: { appId, userId: member.id, role: 'member' } });
  agentId = (await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: orgId } })).id;
  const worker = (app: string, name: string, slug: string) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app, agentId, name, slug, heldByUserId: manager.id, heldAt: new Date() }, select: { id: true, slug: true } });
  ada = await worker(appId, 'Ada', 'ada');
});

describe('#3125 S1 SDL', () => {
  it('App carries properties and propertiesRevision, and setAppProperties takes appRef, properties and expectedRevision', () => {
    const schema = buildSchema(typeDefs);
    const app = schema.getType('App') as GraphQLObjectType;
    expect(String(app.getFields().properties?.type)).toBe('JSON');
    expect(String(app.getFields().propertiesRevision?.type)).toBe('Int');
    const m = schema.getMutationType()!.getFields().setAppProperties!;
    expect(m.args.map((a) => `${a.name}:${String(a.type)}`)).toEqual(['appRef:String!', 'properties:JSON', 'expectedRevision:Int', 'instruction:ActInstructionInput']);
    expect(String(m.type)).toBe('App!');
  });
});

describe('#3125 S1 round trip (V34)', () => {
  it('a manager writes an object, a reader of the App reads it back as written, and null clears it', async () => {
    const value = { notes: { tone: 'dry' }, taskIntegrations: [integration()] };
    const out = await set(value);
    expect(out.id).toBe(appId);
    const { properties, revision } = await read();
    expect(revision).toBe(1);
    // #4085: taskIntegrations is no longer normalised: repositories keep their case and a lead stays the text sent.
    expect(properties).toEqual(value);
    expect((await stored()).properties).toEqual(value);
    await set(null);
    expect(await read()).toEqual({ properties: null, revision: 2 });
    expect(await stored()).toEqual({ properties: null, propertiesRevision: 2 });
  });

  it('every manager arm writes; an App owner-member and an org admin both count', async () => {
    await set({ a: 1 }, ctx(owner.id));
    await set({ a: 2 }, ctx(manager.id));
    expect((await stored()).properties).toEqual({ a: 2 });
  });
});

describe('#3125 S1 write gate (V33, cor:dmo:050:20)', () => {
  const bad = { taskIntegrations: [{ name: 'BAD NAME', provider: 'nope' }], secret: 'must-not-echo' };
  it.each([
    ['an App member', () => ctx(member.id), 'FORBIDDEN'],
    ['a non-participant', () => ctx(outsider.id), 'APP_NOT_FOUND'],
    ['an impersonated manager', () => ctx(manager.id, { impersonation: { orgId, sessionId: generateId(), actorUserId: outsider.id, expiresAt: new Date(Date.now() + 60000) } } as Partial<Context>), 'FORBIDDEN'],
  ] as const)('%s is refused the same way whatever the object holds, and nothing is written', async (_who, c, code) => {
    for (const value of [{ ok: true }, bad, 'not an object']) await refused(set(value, c()), code);
    expect(await stored()).toEqual({ properties: null, propertiesRevision: 0 });
    expect(await events()).toEqual([]);
  });

  it('a manager\'s worker session is refused', async () => {
    for (const value of [{ ok: true }, bad]) await refused(runAsActor({ workerId: ada.id, agentId }, () => set(value)), 'FORBIDDEN');
    expect(await stored()).toEqual({ properties: null, propertiesRevision: 0 });
  });

  it('an App key is refused as a missing App', async () => {
    const key = await db.appKey.create({ data: { appId, label: 'Host', keyHash: generateId(), keyPreview: 'test' } });
    await refused(set({ ok: true }, ctx(undefined, { appId, appKeyId: key.id } as Partial<Context>)), 'APP_NOT_FOUND');
    expect(await stored()).toEqual({ properties: null, propertiesRevision: 0 });
  });
});

describe('#3125 S1 validation (V44, V47)', () => {
  it('a non-object is refused', async () => {
    for (const value of [[1], 'x', 3, true]) await refused(set(value), 'PROPERTIES_NOT_AN_OBJECT');
  });

  it('over 16 KiB is refused, and over 64 levels names the path', async () => {
    await refused(set({ big: 'x'.repeat(16 * 1024) }), 'PROPERTIES_TOO_LARGE');
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 64; i++) { const next = {}; deep.n = next; deep = next; }
    const e = await refused(set(root), 'PROPERTIES_TOO_LARGE');
    expect((e as any).extensions.path).toBe(Array(64).fill('n').join('.'));
    expect(await stored()).toEqual({ properties: null, propertiesRevision: 0 });
  });

  it.each([
    ['a list of malformed integrations', [{ name: 'BAD NAME', provider: 'nope' }]],
    ['a string', 'x'],
    ['a list with a duplicate name', [integration(), integration()]],
    ['an unknown lead and an unknown provider', [integration({ provider: 'gitlab', teams: [{ lead: 'Nobody', label: 'team-x' }] })]],
    ['a label with an invisible format character', [integration({ readyLabel: 'clea\u200Bred' })]],
  ])('#4085: taskIntegrations as %s is an ordinary value, stored as written and never refused', async (_what, value) => {
    await set({ taskIntegrations: value });
    expect(await stored()).toEqual({ properties: { taskIntegrations: value }, propertiesRevision: 1 });
    expect((await read()).properties).toEqual({ taskIntegrations: value });
  });
});

describe('#3176 (rulings:0071 = B): an App with no organization holds properties like any other', () => {
  const { teams: _teams, ...noTeams } = integration();

  it('its owner writes taskIntegrations next to other keys; it is stored and the revision bumps', async () => {
    await set({ notes: 1 }, ctx(personalOwner.id), personalAppId);
    await set({ notes: 2, taskIntegrations: [noTeams] }, ctx(personalOwner.id), personalAppId);
    const row = await stored(personalAppId);
    expect(row.propertiesRevision).toBe(2);
    expect(row.properties).toMatchObject({ notes: 2, taskIntegrations: [{ name: 'github', provider: 'github' }] });
  });

  it('a non-manager of an org-less App gets the gate refusal first, whatever the object holds', async () => {
    await refused(set({ taskIntegrations: [noTeams] }, ctx(outsider.id), personalAppId), 'APP_NOT_FOUND');
    await refused(set({ taskIntegrations: [{ bad: true }] }, ctx(outsider.id), personalAppId), 'APP_NOT_FOUND');
    expect(await stored(personalAppId)).toEqual({ properties: null, propertiesRevision: 0 });
  });
});

describe('#3125 S1 expected revision (V34)', () => {
  it('a stale expectedRevision is refused and a current one is accepted', async () => {
    await set({ a: 1 });
    await refused(set({ a: 2 }, ctx(manager.id), appId, 0), 'APP_PROPERTIES_CONFLICT');
    expect((await stored()).properties).toEqual({ a: 1 });
    await set({ a: 2 }, ctx(manager.id), appId, 1);
    expect(await stored()).toEqual({ properties: { a: 2 }, propertiesRevision: 2 });
  });

  it('two concurrent writes with the same expectedRevision: exactly one wins', async () => {
    const results = await Promise.allSettled([
      set({ who: 'first' }, ctx(manager.id), appId, 0),
      set({ who: 'second' }, ctx(owner.id), appId, 0),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const loser = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason.extensions.code).toBe('APP_PROPERTIES_CONFLICT');
    expect((await stored()).propertiesRevision).toBe(1);
  });

  it('an identical write changes no revision', async () => {
    await set({ a: 1, b: [1, 2] });
    await set({ b: [1, 2], a: 1 }, ctx(manager.id), appId, 1);
    await set({}, ctx(manager.id), appId, 1);
    await set(null, ctx(manager.id), appId, 2);
    expect((await stored()).propertiesRevision).toBe(2);
  });

  // PR #3131 blind P2 (Atilla): change detection must look at OWN keys only. With `in`, a prototype-named key read as
  // present on an empty object, so its write or removal was dropped as a no-op.
  for (const key of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__defineGetter__']) {
    it(`a top-level key named ${key} is stored, bumps the revision and records an event, on write and on removal`, async () => {
      const value = JSON.parse(`{"${key}": {}}`); // own key, as a GraphQL variable or MCP JSON arrives
      await set(value);
      const after = await stored();
      expect(after.propertiesRevision).toBe(1);
      expect(JSON.stringify(after.properties)).toBe(`{"${key}":{}}`);
      await set({}, ctx(manager.id), appId, 1);
      expect(await stored()).toEqual({ properties: null, propertiesRevision: 2 });
      expect((await events()).map((r) => (r.payload as any).keys)).toEqual([[key], [key]]);
    });
  }

  // The Prisma JSON writer drops an own `__proto__` key, so it could never be stored as sent: refused at any depth,
  // naming the path, nothing written and no event. A non-manager still gets the manager-gate refusal first.
  for (const [json, path] of [
    ['{"__proto__": {}}', '__proto__'],
    ['{"a": {"b": [1, {"__proto__": 1}]}}', 'a.b[1].__proto__'],
    ['{"taskIntegrations": [], "__proto__": null}', '__proto__'],
  ] as const) {
    it(`refuses a key named __proto__ (${path}) with PROPERTIES_KEY_RESERVED and writes nothing`, async () => {
      await set({ keep: 1 });
      const e = await refused(set(JSON.parse(json), ctx(manager.id), appId, 1), 'PROPERTIES_KEY_RESERVED', path);
      expect(e.message).not.toMatch(/"/);
      expect(await stored()).toEqual({ properties: { keep: 1 }, propertiesRevision: 1 });
      expect(await events()).toHaveLength(1);
      const other = await set(JSON.parse(json), ctx(member.id)).then(() => null, (err) => err);
      expect(other?.extensions?.code).not.toBe('PROPERTIES_KEY_RESERVED');
    });
  }
});

describe('#3125 S1 audit event (V43)', () => {
  it('one event per changing write names exactly the changed top-level keys and the writer, never a value', async () => {
    await set({ a: 1, b: { deep: 'visible-value-1' } });
    await set({ a: 1, b: { deep: 'visible-value-2' }, c: true }, ctx(owner.id));
    await set({ b: { deep: 'visible-value-2' }, c: true, a: 1 }); // identical: no event
    await set({ c: true });
    await set(null);
    await set(null); // already clear: no event
    const rows = await events();
    expect(rows.map((r) => (r.payload as any).keys)).toEqual([['a', 'b'], ['b', 'c'], ['a', 'b'], ['c']]);
    expect(rows.map((r) => r.actorUserId)).toEqual([manager.id, owner.id, manager.id, manager.id]);
    expect(rows.every((r) => r.actorWorkerId === null)).toBe(true);
    expect(JSON.stringify(rows.map((r) => r.payload))).not.toContain('visible-value');
  });

  it('a refused write records nothing', async () => {
    await refused(set('x'), 'PROPERTIES_NOT_AN_OBJECT');
    await refused(set({ a: 1 }, ctx(member.id)), 'FORBIDDEN');
    await set({ a: 1 });
    await refused(set({ a: 2 }, ctx(manager.id), appId, 0), 'APP_PROPERTIES_CONFLICT');
    expect((await events()).map((r) => (r.payload as any).keys)).toEqual([['a']]);
  });
});

describe('#3125 S1 database invariant', () => {
  it('the migration carries a byte-identical copy of the invariants file', () => {
    const source = readFileSync(new URL('../../../../../../prisma/app-properties-invariants.sql', import.meta.url), 'utf8');
    const migration = readFileSync(new URL('../../../../../../prisma/migrations/20261101150000_app_properties/migration.sql', import.meta.url), 'utf8');
    expect(migration.endsWith(source)).toBe(true);
  });

  it('the CHECK refuses a non-object and a negative revision', async () => {
    await expect(db.$executeRawUnsafe(`UPDATE apps SET properties = '[1]'::jsonb WHERE id = '${appId}'`)).rejects.toThrow(/chk_apps_properties/);
    await expect(db.$executeRawUnsafe(`UPDATE apps SET properties_revision = -1 WHERE id = '${appId}'`)).rejects.toThrow(/chk_apps_properties/);
  });
});

describe('#3125 S1 size cap (#4085: measured on the object as sent, since nothing is rewritten on the way in)', () => {
  it('an object of exactly 16 KiB carrying taskIntegrations is stored, and one byte more is refused with nothing written', async () => {
    const value: Record<string, unknown> = { pad: '', taskIntegrations: [integration()] };
    value.pad = 'x'.repeat(APP_PROPERTIES_MAX_BYTES - Buffer.byteLength(canonicalJson(value), 'utf8'));
    expect(Buffer.byteLength(canonicalJson(value), 'utf8')).toBe(APP_PROPERTIES_MAX_BYTES);
    expect(() => checkAppPropertiesShape(value)).not.toThrow();
    await set(value);
    expect(await stored()).toEqual({ properties: value, propertiesRevision: 1 });
    await refused(set({ ...value, pad: `${value.pad}x` }, ctx(manager.id), appId, 1), 'PROPERTIES_TOO_LARGE', '');
    expect(await stored()).toEqual({ properties: value, propertiesRevision: 1 });
  });
});

describe('#3125 S1 read gate (PR #3131 security P2-1): App.properties reads like app(ref:)', () => {
  const apollo = new ApolloServer<Context>({ typeDefs, resolvers });
  const viaTickers = async (c: Context) => {
    const res = await apollo.executeOperation({
      query: 'query($a: String!) { tickers(appRef: $a) { app { id properties propertiesRevision } } }',
      variables: { a: appId },
    }, { contextValue: c });
    if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
    return res.body.singleResult;
  };
  beforeEach(async () => {
    await set({ taskIntegrations: [integration()], notes: 'team-only' });
    await db.ticker.create({ data: { tickCode: 'tick.props', appId, name: 'props', slug: 'props', cadenceSeconds: 600, ownerUserId: manager.id } });
  });

  // #5761 (Holger R1, R2): an App member outside the organization now reads the App like app(ref:) does, and properties are
  // in the member projection. Their membership is what admits it: with the row removed they read null again.
  it('an App member who is not an org member reads the value through tickers { app } (#5761), and null once removed', async () => {
    const out = await viaTickers(ctx(member.id));
    expect(out.errors).toBeUndefined();
    expect((out.data as any).tickers).toHaveLength(1);
    expect((out.data as any).tickers[0].app).toMatchObject({ id: appId, propertiesRevision: 1, properties: { notes: 'team-only' } });
    await db.appMember.delete({ where: { appId_userId: { appId, userId: member.id } } });
    expect(await read(ctx(member.id))).toEqual({ properties: null, revision: null });
  });

  it('an App key of the App (host key or not) reads null; an outsider reads null', async () => {
    const key = await db.appKey.create({ data: { appId, label: 'Host', keyHash: generateId(), keyPreview: 'test' } });
    for (const c of [ctx(undefined, { appId, appKeyId: key.id } as Partial<Context>), ctx(outsider.id)]) {
      expect(await read(c)).toEqual({ properties: null, revision: null });
    }
  });

  it('an org member, the org admin, an App owner-member and the user-owner read the value', async () => {
    const reader = await db.user.create({ data: { handle: `props-${generateId()}`, roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: reader.id, role: 'READER' } });
    for (const u of [reader.id, manager.id, owner.id]) {
      const r = await read(ctx(u));
      expect(r.revision).toBe(1);
      expect(r.properties).toMatchObject({ notes: 'team-only' });
    }
    const out = await viaTickers(ctx(manager.id));
    expect((out.data as any).tickers[0].app).toMatchObject({ propertiesRevision: 1, properties: { notes: 'team-only' } });
    await set({ mine: true }, ctx(personalOwner.id), personalAppId);
    expect(await read(ctx(personalOwner.id), personalAppId)).toEqual({ properties: { mine: true }, revision: 1 });
    expect(await read(ctx(manager.id), personalAppId)).toEqual({ properties: null, revision: null });
  });

  it('setAppProperties returns an App its writer can read back, even an App owner-member outside the org', async () => {
    const res = await apollo.executeOperation({
      query: 'mutation($a: String!, $p: JSON) { setAppProperties(appRef: $a, properties: $p) { properties propertiesRevision } }',
      variables: { a: appId, p: { notes: 'owner-wrote' } },
    }, { contextValue: ctx(owner.id) });
    if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
    expect(res.body.singleResult.errors).toBeUndefined();
    expect((res.body.singleResult.data as any).setAppProperties).toEqual({ properties: { notes: 'owner-wrote' }, propertiesRevision: 2 });
  });
});
