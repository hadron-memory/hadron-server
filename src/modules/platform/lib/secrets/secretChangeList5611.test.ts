/**
 * #5611 (companion of hadron-cli#3332): `secretChangeRequests` lists the caller's OWN open secret change requests.
 * hrn:node:hadronmemory.com:specs:cor:sec:070:02 (Proposed line "Listing one's own open requests"). Real database.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { buildSchema, graphql, printSchema } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { deploymentSchema } from '../../../../composition/api/graphql/schema/deploymentSchema.js';
import { upsertPlatformActions } from '../grants/actions.js';

let userId: string, otherId: string, appId: string;
const ctx = (over: Record<string, unknown> = {}): Context => ({ db, userId, roles: [], ...over } as unknown as Context);
const list = (c: Context = ctx()) => (resolvers.Query as any).secretChangeRequests({}, {}, c) as Promise<Array<{ id: string; state: string }>>;
const error = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected refusal'); }, (e) => e);
async function stage(name: string, as: () => Context = ctx): Promise<string> {
  const e = await error(resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name, kind: 'generic', value: 'v', protected: true }, as()));
  expect(e.extensions?.code).toBe('SECRET_PROTECTED_NEEDS_PASSKEY');
  return e.extensions.requestId as string;
}
const setState = (id: string, state: string) => db.$executeRaw`UPDATE secret_change_requests SET state=${state}, ended_at=(clock_timestamp() AT TIME ZONE 'UTC') WHERE id=${id}`;

beforeEach(async () => {
  vi.stubEnv('SECRET_ROOT_KEY', '22'.repeat(32)); vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'localhost'); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', 'http://localhost:4000');
  await cleanDb(db); await upsertPlatformActions(db);
  userId = (await db.user.create({ data: { email: `${generateId()}@l5611.test` } })).id;
  otherId = (await db.user.create({ data: { email: `${generateId()}@l5611.test` } })).id;
  appId = (await db.app.create({ data: { ownerUserId: userId, name: 'List 5611', urn: `${generateId().toLowerCase()}:l5611` } })).id;
  await db.appMember.create({ data: { appId, userId: otherId, role: 'owner' } });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('#5611 secretChangeRequests', () => {
  it('lists exactly the two open requests of the caller, newest first, with the single read\'s fields', async () => {
    // a pause between the stagings, so the order never rests on two rows sharing a millisecond (blind P3)
    const a = await stage('a'); await new Promise((r) => setTimeout(r, 15)); const b = await stage('b');
    const rows = await list();
    expect(rows.map(r => r.id)).toEqual([b, a]);
    const single = await (resolvers.Query as any).secretChangeRequest({}, { id: a }, ctx());
    expect(rows.find(r => r.id === a)).toEqual(single);
    expect(rows.every(r => r.state === 'open')).toBe(true);
    expect(Object.keys(rows[0]).sort()).toEqual(['ceremonyUrl', 'createdAt', 'expiresAt', 'id', 'operation', 'state']);
  });

  it.each(['withdrawn', 'completed', 'declined', 'stale', 'expired'])('does not list a %s request', async (state) => {
    const a = await stage('a'); const b = await stage('b');
    await setState(a, state);
    expect((await list()).map(r => r.id)).toEqual([b]);
  });

  it('does not list a request that expired but has not been swept, judged on the database clock like the single read', async () => {
    const b = await stage('b'); const a = `exp-${generateId()}`;
    await db.$executeRaw`INSERT INTO secret_change_requests (id,app_id,secret_name,secret_kind,metadata,operation,requester_id,state,snapshot,write_version,expires_at)
      VALUES (${a},${appId},'expired','generic','{}'::jsonb,'DELETE',${userId},'open','snap',false,(clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second')`;
    expect((await list()).map(r => r.id)).toEqual([b]);
    expect((await (resolvers.Query as any).secretChangeRequest({}, { id: a }, ctx())).state).toBe('expired');
  });

  it('a withdrawn request disappears from the list', async () => {
    const a = await stage('a');
    expect(await (resolvers.Mutation as any).withdrawSecretChangeRequest({}, { id: a }, ctx())).toBe(true);
    expect(await list()).toEqual([]);
  });

  it('never lists another user\'s request, and a caller with none gets an empty list', async () => {
    await stage('theirs', () => ctx({ userId: otherId }));
    expect(await list()).toEqual([]);
    const mine = await stage('mine');
    expect((await list()).map(r => r.id)).toEqual([mine]);
    expect((await list(ctx({ userId: otherId }))).length).toBe(1);
  });

  it('every non-person caller gets the same empty answer as a person with none (no existence oracle)', async () => {
    await stage('mine');
    const none = await list(ctx({ userId: (await db.user.create({ data: { email: `${generateId()}@l5611.test` } })).id }));
    expect(none).toEqual([]);
    for (const over of [{ impersonation: {} }, { appKeyId: 'k' }, { userId: undefined }, { sessionBindingRefused: true }, { clientId: 'run:some-run' }]) expect(await list(ctx(over))).toEqual(none);
  });

  it('is bounded at exactly 100, the newest first (blind P2-3)', async () => {
    await db.$executeRawUnsafe(`INSERT INTO secret_change_requests
      (id,app_id,secret_name,secret_kind,metadata,operation,requester_id,state,snapshot,write_version,created_at,expires_at)
      SELECT 'bulk-' || lpad(g::text,4,'0'), $1, 'n' || g, 'generic', '{}'::jsonb, 'DELETE', $2, 'open', 'snap', false,
        (clock_timestamp() AT TIME ZONE 'UTC') - g * interval '1 second', (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 hour'
      FROM generate_series(1, 105) g`, appId, userId);
    const rows = await list();
    expect(rows.length).toBe(100);
    expect(rows[0].id).toBe('bulk-0001');
    expect(rows[99].id).toBe('bulk-0100');
  });

  it('reads the database clock once per call and never returns a null row or a non-open row (blind P2-1, P2-2)', async () => {
    await stage('a'); await stage('b');
    let clockReads = 0, statements = 0;
    const counting = new Proxy(db, { get: (t, k, r) => k === '$queryRaw'
      ? (q: TemplateStringsArray, ...v: unknown[]) => { statements++; if (q.join('?').includes('clock_timestamp')) clockReads++; return (t as any).$queryRaw(q, ...v); }
      : Reflect.get(t, k, r) });
    const rows = await list(ctx({ db: counting }));
    expect(statements).toBe(1);
    expect(clockReads).toBe(1);
    expect(rows.length).toBe(2);
    expect(rows.every(r => r !== null && r.state === 'open')).toBe(true);
  });
});

describe('#5611 deployment surface', () => {
  it('is absent from the schema and resolvers when signing is off, present when on', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
    const off = deploymentSchema();
    expect(buildSchema(off.typeDefs).getQueryType()?.getFields()).not.toHaveProperty('secretChangeRequests');
    expect(off.resolvers.Query).not.toHaveProperty('secretChangeRequests');
    expect(printSchema(buildSchema(off.typeDefs))).not.toMatch(/secretChangeRequests/);
    const r = await graphql({ schema: buildSchema(off.typeDefs), source: '{ secretChangeRequests { id } }' });
    expect(r.errors?.[0].message).toBe('Cannot query field "secretChangeRequests" on type "Query".');
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    expect(buildSchema(deploymentSchema().typeDefs).getQueryType()?.getFields()).toHaveProperty('secretChangeRequests');
  });
});
