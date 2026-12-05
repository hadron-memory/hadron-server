/**
 * hadron-server#5695 — `App.keys` and `resolveUrn`'s `appkey` arm refuse an actor that carries an agent and no worker
 * (the shape a bound non-worker agent session publishes), as `appKeysPage` refuses it (`requireInstructedAct`). Whoever
 * manages the App manages its keys, and nobody else sees them (hrn:node:hadronmemory.com:specs:cor:dmo:050:05); the
 * only non-person arm is an instructed worker (hrn:node:hadronmemory.com:specs:cor:dmo:050:12 S6), which this shape is
 * not. One predicate, `isAppKeyInventoryReader`, decides both doors; the refusal on the arm is the one null, compared
 * as the whole response (hrn:node:hadronmemory.com:specs:cor:api:140:02).
 *
 * A plain user-backed run keeps `appKeysPage`'s answer whatever actor it carries (Xanthos ruling #71252,
 * `requireInstructedActKeepingRuns`), so the doors keep it too.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
async function gql(query: string, c: Context, variables?: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: c });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
  return res.body.singleResult;
}

const RESOLVE = 'query($u: String!) { resolveUrn(urn: $u) { kind id } }';
const PAGE = 'query($a: ID!) { appKeysPage(appRef: $a) { items { id } } }';
const KEYS = 'query($a: ID!) { app(ref: $a) { keys { id } } }';

let admin: string;
let app: { id: string; urn: string };
let key: { id: string };

const asAdmin = (extra: Partial<Context> = {}): Context => ({ db, userId: admin, roles: ['READER'], ...extra });
const keyUrn = (keyId: string) => `hrn:appkey:${app.urn}:${keyId}`;
/** The actor a bound non-worker agent session publishes: an agent, no worker. */
const asAgentActor = <T>(fn: () => Promise<T>) => runAsActor({ workerId: null, agentId: generateId() }, fn);

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().toLowerCase();
  const orgUrn = `ak5695-${s}.example`;
  const orgId = (await db.organization.create({ data: { id: generateId(), name: 'ak-org', urn: orgUrn } })).id;
  admin = (await db.user.create({ data: { handle: `ak5695-admin-${s}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'Keys', urn: `${orgUrn}:keys` } });
  key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: generateId(), keyPreview: 'hdr_app_x...1' } });
});

describe('#5695 an agent-without-worker actor on a manager credential', () => {
  it('appKeysPage refuses it (the baseline the doors match)', async () => {
    const page = await asAgentActor(() => gql(PAGE, asAdmin(), { a: app.id }));
    expect(page.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  });

  it('App.keys refuses it with FORBIDDEN', async () => {
    const res = await asAgentActor(() => gql(KEYS, asAdmin(), { a: app.id }));
    expect(res.errors?.[0]).toMatchObject({ path: ['app', 'keys'], extensions: { code: 'FORBIDDEN' } });
  });

  it('the appkey arm answers it the identical null (whole response compared)', async () => {
    const miss = JSON.stringify(await gql(RESOLVE, asAdmin(), { u: keyUrn(generateId()) }));
    expect(JSON.parse(miss)).toEqual({ data: { resolveUrn: null } });
    const res = await asAgentActor(() => gql(RESOLVE, asAdmin(), { u: keyUrn(key.id) }));
    expect(JSON.stringify(res)).toBe(miss);
  });

  it('the same manager with no agent on the actor still reads all three (control)', async () => {
    const page = await gql(PAGE, asAdmin(), { a: app.id });
    expect(page.errors).toBeUndefined();
    const keys = await gql(KEYS, asAdmin(), { a: app.id });
    expect(keys.data).toEqual({ app: { keys: [{ id: key.id }] } });
    const res = await gql(RESOLVE, asAdmin(), { u: keyUrn(key.id) });
    expect(res.data).toEqual({ resolveUrn: { kind: 'appkey', id: key.id } });
  });

  it("a manager's plain run carrying an agent actor keeps appKeysPage's answer on both doors (ruling #71252)", async () => {
    const run = asAdmin({ appId: app.id, clientId: `run:${generateId()}`, roles: [] } as Partial<Context>);
    const page = await asAgentActor(() => gql(PAGE, run, { a: app.id }));
    expect(page.errors).toBeUndefined();
    expect((page.data as any).appKeysPage.items).toEqual([{ id: key.id }]);
    const keys = await asAgentActor(() => gql(KEYS, run, { a: app.id }));
    expect(keys.data).toEqual({ app: { keys: [{ id: key.id }] } });
    const res = await asAgentActor(() => gql(RESOLVE, run, { u: keyUrn(key.id) }));
    expect(res.data).toEqual({ resolveUrn: { kind: 'appkey', id: key.id } });
  });
});
