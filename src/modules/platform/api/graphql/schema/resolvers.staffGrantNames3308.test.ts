/** #3308 PR A: provision the two named grants before staffing/member enforcement is deployed. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { readFileSync } from 'node:fs';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { wakeStampsFor } from '../../../../team/lib/tickers/postStamp.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
const M = resolvers.Mutation as any;
const names = [['WORKERS_STAFF', 'workers.staff'], ['APP_MEMBERS', 'app.members']] as const;
let f: Awaited<ReturnType<typeof fixture>>;
async function fixture() {
 const holder = await db.user.create({ data: { handle: 'grant-owner', roles: ['READER'] } });
 const target = await db.user.create({ data: { handle: 'grant-target', roles: ['READER'] } });
 const org = await db.organization.create({ data: { name: 'Grant names', urn: 'grant3308.test' } });
 await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'ADMIN' } });
 const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: 'grant3308.test:team' } });
 await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'owner' } });
 const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: 'grant3308.test:role' } });
 await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
 const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'GrantHolder', slug: 'grant-holder', heldByUserId: holder.id } });
 const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: holder.id, tool: 'vitest' } });
 return { holder, target, org, app, agent, worker, session };
}
beforeEach(async () => { await cleanDb(db); f = await fixture(); });
const person = (extra: Partial<Context> = {}): Context => ({ db, userId: f.holder.id, roles: ['READER'], ...extra });
const grant = (name: string, c = person(), extra = {}) => M.grantApp({}, { appRef: f.app.id, workerRef: f.worker.id, name, ...extra }, c);

describe('#3308 staged grant-name provisioning', () => {
 for (const [wire, stored] of names) {
  it(`${wire}: manager gives the named grant, idempotently, and revokes it`, async () => {
   const row = await grant(wire);
   expect(row).toMatchObject({ appId: f.app.id, granteeWorkerId: f.worker.id, name: stored, grantedBy: f.holder.id, revokedAt: null });
   expect((await grant(wire)).id).toBe(row.id);
   expect(await db.appGrant.count({ where: { appId: f.app.id, name: stored, revokedAt: null } })).toBe(1);
   await M.revokeAppGrant({}, { appRef: f.app.id, workerRef: f.worker.id, name: wire }, person());
   expect((await db.appGrant.findUniqueOrThrow({ where: { id: row.id } })).revokedAt).not.toBeNull();
  });
  it(`${wire}: the database accepts the new closed-list value`, async () => {
   await expect(db.appGrant.create({ data: { appId: f.app.id, granteeWorkerId: f.worker.id, name: stored, grantedBy: f.holder.id } })).resolves.toMatchObject({ name: stored, grantedBy: f.holder.id });
  });
  for (const claim of [undefined, { kind: 'LIVE_CHAT', ref: 'client-chat:turn-1' }]) {
   it(`${wire}: worker cannot give itself a grant (${claim ? 'claimed instruction' : 'no instruction'})`, async () => {
    await expect(grant(wire, person({ sessionId: f.session.id }), { instruction: claim })).rejects.toMatchObject({ extensions: { code: 'APP_GRANT_FORBIDDEN' } });
    expect(await db.appGrant.count({ where: { appId: f.app.id } })).toBe(0);
   });
  }
  it(`${wire}: real GraphQL enum input/output round-trips the stored name`, async () => {
   const server = new ApolloServer<Context>({ typeDefs, resolvers });
   try {
    const result = await server.executeOperation({ query: `mutation($a:String!,$w:String!){grantApp(appRef:$a,workerRef:$w,name:${wire}){name revokedAt}}`, variables: { a: f.app.id, w: f.worker.id } }, { contextValue: person() });
    expect(result.body.kind).toBe('single');
    if (result.body.kind !== 'single') throw new Error('Expected one response');
    expect(result.body.singleResult.errors).toBeUndefined();
    expect(result.body.singleResult.data).toMatchObject({ grantApp: { name: wire, revokedAt: null } });
   } finally { await server.stop(); }
  });
 }
 for (const [wire] of names) it(`${wire}: does not grant ticker subscriptions or broadcast wakes`, async () => {
  await grant(wire);
  const target = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: f.app.id, agentId: f.agent.id, name: 'OtherWorker', slug: 'other-worker' } });
  const ticker = await M.createTicker({}, { appRef: f.app.id, input: { name: 'Ticker', cadenceSeconds: 600 } }, person());
  const workerCtx = person({ sessionId: f.session.id });
  const subscribe = () => runAsActor({ workerId: f.worker.id, agentId: f.agent.id }, () => M.subscribeWorker({}, { tickerRef: ticker.id, workerRef: target.id }, workerCtx));
  await expect(subscribe()).rejects.toMatchObject({ extensions: { code: 'SUBSCRIBE_FORBIDDEN' } });
  const stamps = () => runAsActor({ workerId: f.worker.id, agentId: f.agent.id }, () => db.$transaction(tx => wakeStampsFor(workerCtx, tx, f.app, f.worker.id, ['all'])));
  expect(await stamps()).toEqual({});
  await grant('TICKER_SUBSCRIBE_WORKERS');
  expect(await stamps()).toEqual({ broadcastWakes: true });
  await expect(subscribe()).resolves.toBeTruthy();
 });
 it('schema-only migration upgrades the old CHECK, replays, preserves grants and creates no grants itself', async () => {
  const existing = await grant('TICKER_SUBSCRIBE_WORKERS');
  // #3341: a REVOKED grant is preserved as it is; a migration that revived it would fail here.
  const revokedSibling = await db.appGrant.create({ data: { appId: f.app.id, granteeWorkerId: f.worker.id, name: 'ticker.subscribe-workers', grantedBy: f.holder.id, revokedAt: new Date('2026-01-01T00:00:00Z'), revokedBy: f.holder.id } });
  const live = await db.appGrant.findUniqueOrThrow({ where: { id: existing.id } });
  const before = [live, revokedSibling].sort((x, y) => x.id.localeCompare(y.id));
  const sql = readFileSync(new URL('../../../../../../prisma/migrations/20261103160000_staff_member_grant_names/migration.sql', import.meta.url), 'utf8');
  const sentinel = new Error('rollback sentinel');
  const constraintDef = async () => (await db.$queryRaw<Array<{ def: string }>>`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_app_grants_shape'`)[0].def;
  const original = await constraintDef();
  // #3341: the replay runs in one transaction that always ends in the sentinel, so its DDL is rolled back and
  // the shared test database keeps the constraint it started with.
  await expect(db.$transaction(async tx => {
   await tx.$executeRawUnsafe('ALTER TABLE app_grants DROP CONSTRAINT chk_app_grants_shape');
   await tx.$executeRawUnsafe("ALTER TABLE app_grants ADD CONSTRAINT chk_app_grants_shape CHECK(name IN ('ticker.subscribe-workers'))");
   for (let replay = 0; replay < 2; replay++) {
    for (const statement of sql.split(';').filter(part => part.trim())) await tx.$executeRawUnsafe(statement);
    expect((await tx.appGrant.findMany({ where: { appId: f.app.id } })).sort((x, y) => x.id.localeCompare(y.id))).toEqual(before);
   }
   for (const [, name] of names) await tx.appGrant.create({ data: { appId: f.app.id, granteeWorkerId: f.worker.id, name, grantedBy: f.holder.id } });
   await tx.$executeRawUnsafe('SAVEPOINT invalid_name');
   await expect(tx.appGrant.create({ data: { appId: f.app.id, granteeWorkerId: f.worker.id, name: 'unknown.grant', grantedBy: f.holder.id } })).rejects.toThrow(/chk_app_grants_shape/);
   await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT invalid_name');
   expect(await tx.appGrant.count({ where: { appId: f.app.id } })).toBe(4);
   throw sentinel;
  })).rejects.toBe(sentinel);
  expect(await constraintDef()).toBe(original);
  expect(await db.appGrant.count({ where: { appId: f.app.id } })).toBe(2);
 });
 it('unknown names remain rejected at both the mutation and the database', async () => {
  await expect(grant('UNKNOWN_GRANT')).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  await expect(db.appGrant.create({ data: { appId: f.app.id, granteeWorkerId: f.worker.id, name: 'unknown.grant', grantedBy: f.holder.id } })).rejects.toThrow(/chk_app_grants_shape/);
  expect(await db.appGrant.count({ where: { appId: f.app.id } })).toBe(0);
 });
 it('the existing ticker grant remains supported', async () => {
  expect((await grant('TICKER_SUBSCRIBE_WORKERS')).name).toBe('ticker.subscribe-workers');
 });
 it('the legacy API can still issue app.members but that unsigned grant no longer admits member-add', async () => {
  await grant('APP_MEMBERS');
  await expect(M.ensureAppMember({}, { appRef: f.app.id, userRef: f.target.id, role: 'owner' }, person({ sessionId: f.session.id }))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  expect(await db.appGrant.count({ where: { appId: f.app.id, name: 'app.members', revokedAt: null } })).toBe(1);
  expect(await db.appMember.findUnique({ where: { appId_userId: { appId: f.app.id, userId: f.target.id } } })).toBeNull();
 });
});
