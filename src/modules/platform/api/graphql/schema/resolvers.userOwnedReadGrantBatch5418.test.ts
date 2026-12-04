/**
 * #5418 fix head after 38f53213, two seat findings that need the grant judge observed or steered, so they live apart from
 * `resolvers.userOwnedReadGrant5418.test.ts` (which runs the real judge untouched):
 *
 *  - SECOND P2: the key's `memories` list judged the App's grants once per user-owned row (the record gate's grant arm, asked
 *    point-wise inside the list loop), so the work grew with the whole granted set before pagination, even at `limit: 1`. The
 *    list now shares one per-list snapshot (`MemoryRecordReadBatch.grantReach`): the judge runs once per list, whatever the
 *    number of granted memories, and the list still equals what the point read (`memory(ref:)`) answers, per memory.
 *  - LOCAL P3: the grant arm's ORDER is load-bearing (hrn:node:hadronmemory.com:specs:cor:acl:140:02; #1719 R5a): the
 *    personal/private branch answers first on MCP's row gate and GraphQL's record gate, whatever the judge says. The live target
 *    rule never lets a grant name such a memory, so only a judge steered to name one shows the order; these pins inject it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { canReadMemory } from '../../../../core/mcp/access-control.js';
import { filterReadableMemoryRecords, MEMORY_RECORD_GATE_SELECT } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../../lib/grants/grantFixtures3668.js';

/** Memory ids the judge is made to name on top of what it really finds (the ordering pins); empty means the real judge. */
const injected = new Set<string>();
const reachCalls = vi.hoisted(() => ({ n: 0 }));

vi.mock('../../../lib/grants/readGrant.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/grants/readGrant.js')>();
  return {
    ...actual,
    grantReadReachFor: async (...args: Parameters<typeof actual.grantReadReachFor>) => {
      reachCalls.n += 1;
      const real = await actual.grantReadReachFor(...args);
      const only = args[2];
      for (const id of injected) if (!only || only.includes(id)) real.add(id);
      return real;
    },
  };
});
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const server = new ApolloServer<Context>({ typeDefs, resolvers });

let org: { id: string; urn: string };
let alice: string;
let admin: string;
let app: { id: string; urn: string };
let keyId: string;

const keyAuth = (): AuthContext => ({ appId: app.id, appKeyId: keyId, roles: [], clientId: `app:${app.id}` } as AuthContext);
const runAuth = (): AuthContext => ({ appId: app.id, roles: [], clientId: `run:r5418b-${generateId().slice(-8)}` } as AuthContext);
const ctxOf = (auth: AuthContext): Context => ({ db, ...auth } as unknown as Context);

async function gql(auth: AuthContext, query: string, variables: Record<string, unknown> = {}) {
  const res = await server.executeOperation({ query, variables }, { contextValue: ctxOf(auth) });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as { data?: Record<string, any> | null; errors?: Array<{ message: string }> };
}
const MEMORY = `query($ref: ID!) { memory(ref: $ref) { id } }`;
const LIST = (limit: number) => `query { memories(limit: ${limit}) { items { id } total } }`;

async function userOwned(cls: 'knowledge' | 'group') {
  return db.memory.create({
    data: { id: generateId(), name: `u-${generateId().slice(-6)}`, urn: `alice-${generateId().slice(-8)}:${cls}`, class: cls, visibility: null, ownerUserId: alice } as never,
  });
}
/** An ACTIVE `memory.read` grant naming `memoryId`, optionally limited to one `branch` (BLIND P3 at d812c85a: typed, and the
 *  memory it names can never be overwritten by an option). */
async function activeGrant(memoryId: string, opts: { branch?: string } = {}) {
  const values = opts.branch === undefined ? { memory: memoryId } : { memory: memoryId, branch: opts.branch };
  return insertGrantUnguarded({ appId: app.id, userId: alice } as World, {
    user_id: null, grantee_app_id: app.id, issuer_user_id: alice, action: 'memory.read', action_values: values,
    activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: alice,
  } as never);
}

beforeEach(async () => {
  injected.clear();
  reachCalls.n = 0;
  await cleanDb(db);
  await upsertPlatformActions(db);
  org = (await createDbOrgAndGraph(db, { orgName: 'uo5418c', graphName: 'base' })).org;
  const person = async (h: string) =>
    (await db.user.create({ data: { id: generateId(), handle: `${h}-${generateId().slice(-6)}`, roles: [] } as never })).id;
  [alice, admin] = [await person('alice'), await person('admin')];
  await db.orgMember.create({ data: { organizationId: org.id, userId: alice, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never });
  await db.appMember.create({ data: { appId: app.id, userId: alice, role: 'member' } });
  keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
  await db.$executeRawUnsafe(
    `INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), keyId, admin);
});

describe("SECOND P2: the key's memories list judges the App's grants once, however many it holds", () => {
  it('one judge call for one granted user-owned memory and for twelve, at any limit', async () => {
    const calls = async (limit: number) => { reachCalls.n = 0; const r = await gql(keyAuth(), LIST(limit)); return { n: reachCalls.n, r }; };

    const first = await userOwned('knowledge');
    await activeGrant(first.id);
    const one = await calls(200);
    expect(one.r.errors).toBeUndefined();
    expect(one.r.data?.memories?.items.map((m: { id: string }) => m.id)).toEqual([first.id]);

    for (let i = 0; i < 11; i++) await activeGrant((await userOwned(i % 2 ? 'group' : 'knowledge')).id);
    const twelve = await calls(200);
    expect(twelve.r.data?.memories?.total).toBe(12);
    const page = await calls(1);
    expect(page.r.data?.memories?.items).toHaveLength(1);

    // Before the fix: 1 + 1 per row (2 for one memory, 13 for twelve, 13 at limit 1).
    expect({ one: one.n, twelve: twelve.n, limitOne: page.n }).toEqual({ one: 1, twelve: 1, limitOne: 1 });
  });

  it('the list equals the point read, memory by memory, and a later request judges afresh', async () => {
    const granted = [await userOwned('knowledge'), await userOwned('group')];
    const ungranted = await userOwned('knowledge');
    for (const m of granted) await activeGrant(m.id);
    // BLIND delta P2: a GraphQL error or missing data throws, never reads as "not listed" or "not served".
    const listedIds = async () => {
      const r = await gql(keyAuth(), LIST(200));
      if (r.errors?.length || !r.data?.memories) throw new Error(`memories: ${JSON.stringify(r)}`);
      return new Set((r.data.memories.items as Array<{ id: string }>).map((m) => m.id));
    };
    const point = async (id: string) => {
      const r = await gql(keyAuth(), MEMORY, { ref: id });
      if (r.errors?.length || !r.data || !('memory' in r.data)) throw new Error(`memory(ref:): ${JSON.stringify(r)}`);
      if (r.data.memory === null) return false;
      if (r.data.memory.id !== id) throw new Error(`memory(ref:) served another memory: ${JSON.stringify(r)}`);
      return true;
    };
    const both = async (id: string) => ({ id, listed: (await listedIds()).has(id), point: await point(id) });

    // Before the revoke: both granted memories are served on both paths, the ungranted one on neither.
    expect(await both(granted[0].id)).toEqual({ id: granted[0].id, listed: true, point: true });
    expect(await both(granted[1].id)).toEqual({ id: granted[1].id, listed: true, point: true });
    expect(await both(ungranted.id)).toEqual({ id: ungranted.id, listed: false, point: false });

    // No snapshot outlives its request: a grant revoked between two lists leaves the second, and only that one.
    await db.$executeRawUnsafe(`UPDATE grants SET revoked_at = now(), revoked_by = $1 WHERE grantee_app_id = $2 AND action_values->>'memory' = $3`,
      alice, app.id, granted[0].id);
    expect(await both(granted[0].id)).toEqual({ id: granted[0].id, listed: false, point: false });
    expect(await both(granted[1].id)).toEqual({ id: granted[1].id, listed: true, point: true });
  });
});

describe('LOCAL P3: personal and private answer before the grant arm, whatever the judge names', () => {
  it.each(['personal', 'private'] as const)('a judge that names a %s memory opens it on neither MCP\'s row gate nor GraphQL\'s memory(ref:)', async (cls) => {
    const m = await db.memory.create({
      data: { id: generateId(), name: 'p', urn: `alice-${generateId().slice(-8)}:${cls}`, class: cls, visibility: null, userId: alice, ownerUserId: alice } as never,
    });
    // Control: the same injection DOES open a user-owned knowledge memory the App holds no grant for, so the steer reaches both gates.
    const k = await userOwned('knowledge');
    injected.add(m.id);
    injected.add(k.id);
    for (const auth of [keyAuth(), runAuth()]) {
      expect(await canReadMemory(db as never, auth, k.id)).toBe(true);
      expect(await gql(auth, MEMORY, { ref: k.id })).toEqual({ data: { memory: { id: k.id } } });
      expect(await canReadMemory(db as never, auth, m.id)).toBe(false);
      expect(await gql(auth, MEMORY, { ref: m.id })).toEqual({ data: { memory: null } }); // no errors, an explicit null
    }
  });
});

describe('SEC10 P3: a batched record-gate call reads the whole-memory reach only', () => {
  it('filterReadableMemoryRecords refuses a memory only a branch grant names, and serves one a whole grant names', async () => {
    const branchOnly = await userOwned('knowledge');
    const whole = await userOwned('group');
    const inBranch = await db.node.create({ data: { id: generateId(), memoryId: branchOnly.id, loc: 'docs:a', name: 'A', content: 'in' } as never });
    await activeGrant(branchOnly.id, { branch: 'docs' });
    await activeGrant(whole.id);
    const rows = await db.memory.findMany({ where: { id: { in: [branchOnly.id, whole.id] } }, select: MEMORY_RECORD_GATE_SELECT });
    for (const auth of [keyAuth(), runAuth()]) {
      // Positive control (BLIND P3 at d812c85a): the branch grant is live and honoured, it serves a node inside `docs`...
      expect(await gql(auth, `query($ref: ID!) { node(ref: $ref) { id } }`, { ref: inBranch.id })).toEqual({ data: { node: { id: inBranch.id } } });
      // ...and still never admits the memory record through the batched record gate.
      const readable = (await filterReadableMemoryRecords(ctxOf(auth), rows)).map((m) => m.id);
      expect(readable).toEqual([whole.id]);
    }
  });
});
