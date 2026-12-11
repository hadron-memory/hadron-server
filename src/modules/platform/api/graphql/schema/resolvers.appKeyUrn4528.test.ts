/**
 * hadron-server#4528 — `AppKey.urn` and the `appkey` arm of `resolveUrn`
 * (hrn:node:hadronmemory.com:specs:cor:urn:010:01, App key row, Decided: Holger's answer A, 2026-11-26).
 *
 * The shape is `hrn:appkey:<root>:<app-slug>:<key-id>`: the App's current root and slug, the key's id as the leaf
 * (never its label, preview or hash), computed on read through urn-lib's `composeAppKeyUrnV2`, never by hand.
 * `resolveUrn` answers it as an identity only, behind the gate `App.keys` applies (whoever manages the App, as
 * themselves, never through a worker session; hrn:node:hadronmemory.com:specs:cor:dmo:050:05,
 * hrn:node:hadronmemory.com:specs:cor:dmo:050:12 S6), with the key looked up inside the resolved App. Every refusal is
 * the one null, compared as the whole response (hrn:node:hadronmemory.com:specs:cor:api:140:02).
 *
 * The expected URNs are spelled by hand on purpose: these pins state the contract.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { recordUrnRename } from '../../../../core/lib/urnAlias.js';
import * as urnLib from '../../../../../shared/lib/urn.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../shared/lib/urn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../shared/lib/urn.js')>();
  // A pass-through spy: the server's one composer, observable, so a hand-built URN fails the helper pin below.
  return { ...actual, composeAppKeyUrnV2: vi.fn(actual.composeAppKeyUrnV2) };
});

const server = new ApolloServer<Context>({ typeDefs, resolvers });
async function gql(query: string, c: Context, variables?: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: c });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
  return res.body.singleResult;
}

const RESOLVE = 'query($u: String!) { resolveUrn(urn: $u) { kind id memoryId organizationId fragment } }';
const PAGE = 'query($a: ID!) { appKeysPage(appRef: $a) { items { id urn } } }';

let orgUrn: string;
let orgId: string;
let users: Record<'admin' | 'member' | 'outsider', string>;
let app: { id: string; urn: string };
let otherApp: { id: string; urn: string };
let key: { id: string };
let otherKey: { id: string };

const as = (name: keyof typeof users, extra: Partial<Context> = {}): Context => ({ db, userId: users[name], roles: ['READER'], ...extra });
const keyUrn = (appUrn: string, keyId: string) => `hrn:appkey:${appUrn}:${keyId}`;
const resolve = (u: string, c: Context) => gql(RESOLVE, c, { u });

beforeEach(async () => {
  await cleanDb(db);
  vi.mocked(urnLib.composeAppKeyUrnV2).mockClear();
  const s = generateId().toLowerCase();
  orgUrn = `ak4528-${s}.example`;
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'ak-org', urn: orgUrn } })).id;
  users = {
    admin: (await db.user.create({ data: { handle: `ak-admin-${s}` } })).id,
    member: (await db.user.create({ data: { handle: `ak-member-${s}` } })).id,
    outsider: (await db.user.create({ data: { handle: `ak-out-${s}` } })).id,
  };
  await db.orgMember.create({ data: { organizationId: orgId, userId: users.admin, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: users.member, role: 'READER' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'Keys', urn: `${orgUrn}:keys` } });
  otherApp = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'Other', urn: `${orgUrn}:other` } });
  await db.appMember.create({ data: { appId: app.id, userId: users.member, role: 'member' } });
  key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: generateId(), keyPreview: 'hdr_app_x...1', label: 'ops' } });
  otherKey = await db.appKey.create({ data: { id: generateId(), appId: otherApp.id, keyHash: generateId(), keyPreview: 'hdr_app_y...2' } });
});

describe('#4528 AppKey.urn', () => {
  it('appKeysPage returns hrn:appkey:<root>:<app-slug>:<key-id> for a seeded key', async () => {
    const res = await gql(PAGE, as('admin'), { a: app.id });
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({ appKeysPage: { items: [{ id: key.id, urn: keyUrn(app.urn, key.id) }] } });
  });

  it('appKeys and App.keys return the same urn', async () => {
    const res = await gql('query($a: ID!) { appKeys(appRef: $a) { urn } app(ref: $a) { keys { urn } } }', as('admin'), { a: app.id });
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({ appKeys: [{ urn: keyUrn(app.urn, key.id) }], app: { keys: [{ urn: keyUrn(app.urn, key.id) }] } });
  });

  it('createAppKey returns it for the new key', async () => {
    const res = await gql('mutation($a: ID!) { createAppKey(appRef: $a, label: "new") { key { id urn } } }', as('admin'), { a: app.id });
    expect(res.errors).toBeUndefined();
    const created = (res.data as any).createAppKey.key;
    expect(created.urn).toBe(keyUrn(app.urn, created.id));
  });

  it('the leaf is the id, never the label or the preview', async () => {
    const res = await gql(PAGE, as('admin'), { a: app.id });
    const urn = (res.data as any).appKeysPage.items[0].urn as string;
    expect(urn.endsWith(`:${key.id}`)).toBe(true);
    expect(urn).not.toContain('ops');
    expect(urn).not.toContain('hdr_app');
  });

  it('the field is unreachable for a caller who cannot read the key list', async () => {
    const res = await gql(PAGE, as('member'), { a: app.id });
    expect(res.data).toBeNull();
    expect(res.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  });

  it('is composed through urn-lib composeAppKeyUrnV2, never by hand', async () => {
    vi.mocked(urnLib.composeAppKeyUrnV2).mockReturnValueOnce('hrn:appkey:sentinel:from-the-helper:0');
    const res = await gql(PAGE, as('admin'), { a: app.id });
    expect(urnLib.composeAppKeyUrnV2).toHaveBeenCalledWith(orgUrn, 'keys', key.id);
    expect((res.data as any).appKeysPage.items[0].urn).toBe('hrn:appkey:sentinel:from-the-helper:0');
  });

  it('no production file spells the hrn:appkey: prefix itself', () => {
    const roots = ['src/composition/api/graphql/schema/resolvers.types.ts', 'src/modules/core/api/graphql/schema/resolvers.query.node.ts', 'src/modules/platform/api/graphql/schema/resolvers.urnKinds.ts', 'src/modules/platform/lib/entityRef/appKeyRef.ts'];
    for (const file of roots) expect(readFileSync(file, 'utf8'), file).not.toMatch(/hrn:appkey:\$\{|['"`]hrn:appkey:['"`]/);
  });
});

describe('#4528 resolveUrn appkey arm', () => {
  it('round trip: the emitted URN resolves to the same key', async () => {
    const page = await gql(PAGE, as('admin'), { a: app.id });
    const urn = (page.data as any).appKeysPage.items[0].urn as string;
    const res = await resolve(urn, as('admin'));
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({ resolveUrn: { kind: 'appkey', id: key.id, memoryId: null, organizationId: orgId, fragment: null } });
  });

  it('every refusal is the identical null (whole response compared)', async () => {
    const miss = JSON.stringify(await resolve(keyUrn(app.urn, generateId()), as('admin')));
    expect(JSON.parse(miss)).toEqual({ data: { resolveUrn: null } });
    const good = keyUrn(app.urn, key.id);
    const cases: Array<[string, () => Promise<unknown>]> = [
      ['outsider', () => resolve(good, as('outsider'))],
      ['participant who does not manage keys', () => resolve(good, as('member'))],
      ['bound worker of a manager', () => runAsActor({ workerId: generateId(), agentId: generateId() }, () => resolve(good, as('admin')))],
      ['App key', () => resolve(good, { db, appId: app.id, roles: [] } as Context)],
      ['impersonated manager', () => resolve(good, as('admin', { impersonation: { sessionId: generateId(), actorUserId: users.outsider, orgId, expiresAt: new Date(Date.now() + 60000) } } as Partial<Context>))],
      ["another App's key id under this App's slug", () => resolve(keyUrn(app.urn, otherKey.id), as('admin'))],
      ['wrong arity (no key)', () => resolve(`hrn:appkey:${app.urn}`, as('admin'))],
      ['wrong arity (extra atom)', () => resolve(`${good}:x`, as('admin'))],
      ['unknown App', () => resolve(keyUrn(`${orgUrn}:nope`, key.id), as('admin'))],
      // SEC10 P3-1 on PR #5652: appKeysPage refuses a refused X-Hadron-Session binding and an App key id; so does the arm.
      ['manager with a refused session binding', () => resolve(good, as('admin', { sessionBindingRefused: true } as Partial<Context>))],
      ['manager credential carrying an App key id', () => resolve(good, as('admin', { appKeyId: generateId() } as Partial<Context>))],
    ];
    for (const [name, run] of cases) expect(JSON.stringify(await run()), name).toBe(miss);
  });

  it('App.keys refuses what appKeysPage refuses: a refused session binding and an App key id (SEC10 P3-1)', async () => {
    const q = 'query($a: ID!) { app(ref: $a) { keys { id } } }';
    for (const extra of [{ sessionBindingRefused: true }, { appKeyId: generateId() }] as Array<Partial<Context>>) {
      const res = await gql(q, as('admin', extra), { a: app.id });
      expect(res.errors?.[0]?.extensions?.code, JSON.stringify(Object.keys(extra))).toBe('FORBIDDEN');
    }
    const page = await gql(PAGE, as('admin', { sessionBindingRefused: true } as Partial<Context>), { a: app.id });
    expect(page.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  });

  it("a manager's plain run gets the key list's answer on appKeysPage, App.keys and the arm (SEC10 delta P2-1)", async () => {
    const run = as('admin', { appId: app.id, clientId: `run:${generateId()}`, roles: [] } as Partial<Context>);
    const page = await gql(PAGE, run, { a: app.id });
    expect(page.errors).toBeUndefined();
    expect((page.data as any).appKeysPage.items).toEqual([{ id: key.id, urn: keyUrn(app.urn, key.id) }]);
    const keys = await gql('query($a: ID!) { app(ref: $a) { keys { id urn } } }', run, { a: app.id });
    expect(keys.errors).toBeUndefined();
    expect((keys.data as any).app.keys).toEqual([{ id: key.id, urn: keyUrn(app.urn, key.id) }]);
    const res = await resolve(keyUrn(app.urn, key.id), run);
    expect(res.data).toMatchObject({ resolveUrn: { kind: 'appkey', id: key.id } });
  });

  it("a run that also carries an App key id, a refused binding or an impersonation is refused like any other caller (BLIND delta P2)", async () => {
    const runOf = (extra: Partial<Context>) => as('admin', { appId: app.id, clientId: `run:${generateId()}`, roles: [], ...extra } as Partial<Context>);
    const miss = JSON.stringify(await resolve(keyUrn(app.urn, generateId()), as('admin')));
    const extras: Array<[string, Partial<Context>]> = [
      ['App key id', { appKeyId: generateId() }],
      ['refused binding', { sessionBindingRefused: true }],
      ['impersonation', { impersonation: { sessionId: generateId(), actorUserId: users.outsider, orgId, expiresAt: new Date(Date.now() + 60000) } } as Partial<Context>],
      ['session id', { sessionId: generateId() } as Partial<Context>],
    ];
    for (const [name, extra] of extras) {
      const keys = await gql('query($a: ID!) { app(ref: $a) { keys { id } } }', runOf(extra), { a: app.id });
      expect(keys.errors?.[0]?.extensions?.code, name).toBe('FORBIDDEN');
      expect(JSON.stringify(await resolve(keyUrn(app.urn, key.id), runOf(extra))), name).toBe(miss);
    }
    const worker = await runAsActor({ workerId: generateId(), agentId: generateId() }, () => resolve(keyUrn(app.urn, key.id), runOf({})));
    expect(JSON.stringify(worker)).toBe(miss);
  });

  // #5710 (blind N1): the worker-actor run above is checked only through the arm.
  it('a worker-actor run is refused on App.keys', async () => {
    const run = as('admin', { appId: app.id, clientId: `run:${generateId()}`, roles: [] } as Partial<Context>);
    const keys = await runAsActor({ workerId: generateId(), agentId: generateId() }, () => gql('query($a: ID!) { app(ref: $a) { keys { id } } }', run, { a: app.id }));
    expect(keys.errors?.[0]).toMatchObject({ path: ['app', 'keys'], extensions: { code: 'FORBIDDEN' } });
  });

  // #5710 (blind N2): every run above carries the App's manager. A plain run holds only what its user holds
  // (hrn:node:hadronmemory.com:specs:cor:dmo:050:05, hrn:node:hadronmemory.com:specs:cor:dmo:050:12).
  it("a non-manager's plain run is refused on App.keys", async () => {
    const run = as('member', { appId: app.id, clientId: `run:${generateId()}`, roles: [] } as Partial<Context>);
    const keys = await gql('query($a: ID!) { app(ref: $a) { keys { id } } }', run, { a: app.id });
    expect(keys.errors?.[0]).toMatchObject({ path: ['app', 'keys'], extensions: { code: 'FORBIDDEN' } });
  });

  it("a non-manager's plain run gets the identical miss on the arm", async () => {
    const miss = JSON.stringify(await resolve(keyUrn(app.urn, generateId()), as('admin')));
    expect(JSON.parse(miss)).toEqual({ data: { resolveUrn: null } });
    const run = as('member', { appId: app.id, clientId: `run:${generateId()}`, roles: [] } as Partial<Context>);
    expect(JSON.stringify(await resolve(keyUrn(app.urn, key.id), run))).toBe(miss);
  });

  it('a revoked key names nothing: the arm resolves only the live keys the key list shows', async () => {
    const miss = JSON.stringify(await resolve(keyUrn(app.urn, generateId()), as('admin')));
    await db.appKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
    expect(JSON.stringify(await resolve(keyUrn(app.urn, key.id), as('admin')))).toBe(miss);
  });

  it('a worker session named by a persisted session row is refused the same way', async () => {
    const miss = JSON.stringify(await resolve(keyUrn(app.urn, generateId()), as('admin')));
    const agent = await db.agent.create({ data: { id: generateId(), name: 'W', urn: `${orgUrn}:w-agent`, organizationId: orgId } });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'W', slug: 'w' } });
    const session = await db.session.create({ data: { id: generateId(), userId: users.admin, workerId: worker.id } as any });
    expect(JSON.stringify(await resolve(keyUrn(app.urn, key.id), as('admin', { sessionId: session.id })))).toBe(miss);
  });

  it('after an App rename the old spelling still resolves and the emitted URN uses the new slug', async () => {
    const oldUrn = keyUrn(app.urn, key.id);
    const newAppUrn = `${orgUrn}:keys-renamed`;
    await db.app.update({ where: { id: app.id }, data: { urn: newAppUrn } });
    await recordUrnRename(db, { entityType: 'APP', entityId: app.id, oldUrn: app.urn, newUrn: newAppUrn });
    expect((await resolve(oldUrn, as('admin'))).data).toMatchObject({ resolveUrn: { kind: 'appkey', id: key.id } });
    const page = await gql(PAGE, as('admin'), { a: app.id });
    expect((page.data as any).appKeysPage.items[0].urn).toBe(keyUrn(newAppUrn, key.id));
  });
});
