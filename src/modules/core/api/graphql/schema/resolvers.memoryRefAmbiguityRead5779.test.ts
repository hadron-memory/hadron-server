/**
 * #5779 (cor:urn:030:02, ruling 0221; cor:api:140:03): an ambiguous memory reference on a READ door.
 *
 * A legacy memory address can be held by more than one live memory. When the caller can read NONE of those
 * claimants, every named read door answers exactly as it does for a memory that does not exist: the same code, the
 * same message, the same shape. When the caller can read ANY claimant (the mixed case included), the door keeps its
 * ambiguity refusal, identical to the all-readable one, naming no claimant and giving no count, and never resolves
 * silently to the readable one. Claimants are counted after liveness and before visibility, so a readable third
 * claimant behind two unreadable ones still answers ambiguous.
 *
 * Claimants come from both sources the resolvers read (a memory's `legacy_urn` and the URN alias map), a soft-deleted
 * claimant never counts, and every claimant memory holds a node at the loc the node doors ask for, so no door can pass
 * by finding nothing. The second block runs a pure App key, where a memory read only through a `memory.read` grant with
 * a `branch` counts as readable exactly on the doors that admit such a read, judged against the door's own answer for
 * that memory named directly.
 *
 * The user block compares wire output: GraphQL over the real HTTP server (formatError included) with a user API key,
 * and MCP through the registered tool handlers (the text a client receives).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { mintUserApiKey, type AuthContext } from '../../../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { upsertPlatformActions } from '../../../../platform/lib/grants/actions.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../../../platform/lib/grants/grantFixtures3668.js';
import { isConcealedMemoryRefAmbiguity } from '../../../lib/entityRef/memoryRef.js';
import { AmbiguousLegacyUrnError } from '../../../../../shared/lib/entityRef/errors.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<{ id: string }>>;

// Legacy addresses, in the lookup form the resolvers compute (bare, single colon).
const MISSING = 'gone5779:nothing';
const NONE = 'amb5779:none';
const ALL = 'amb5779:all';
const MIXED = 'amb5779:mixed';
const THREE = 'amb5779:three';
// Claimants by URN alias only: none readable, and the readable one last of three (alias rows walk in id order).
const ALIAS_NONE = 'amb5779:alias-none';
const ALIAS_THREE = 'amb5779:alias-three';
// Two unreadable live claimants and a soft-deleted one the caller owns: a deleted claimant never counts as readable.
const DELETED = 'amb5779:deleted';
// Claimants from BOTH sources at one address: an unreadable legacy claimant beside a readable alias claimant, and the
// reverse. Either source alone holds a single claimant, so only their union is ambiguous, and the readable claimant
// sits in a different source from the unreadable one each way round.
const SOURCES_LEGACY_U = 'amb5779:sources-legacy-u';
const SOURCES_ALIAS_U = 'amb5779:sources-alias-u';

let server: Server;
let url: string;
let caller: { id: string };
let callerKey: string;
/** Every claimant id and current URN, none of which a refusal may carry. */
let claimantNames: string[];
/** A node of the caller's own, outside every fixture address: a readable parentRel beside an ambiguous memoryUrn. */
let ownNodeUrn: string;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
});
afterAll(async () => { await closeServerIfStarted(server); });

beforeEach(async () => {
  await cleanDb(db);
  const mkUser = (h: string) => db.user.create({ data: { id: generateId(), handle: `${h}-${generateId().slice(-6)}`.toLowerCase(), roles: ['READER'] } });
  caller = await mkUser('c5779');
  const other = await mkUser('o5779');
  const personal = async (ownerId: string, name: string) =>
    M.createMemory(null, { name, memoryClass: 'personal' }, { db, userId: ownerId, roles: ['READER'] });
  // Unreadable to the caller: another user's personal memories. Readable: the caller's own.
  const u = [];
  for (let i = 0; i < 12; i++) u.push(await personal(other.id, `amb-u${i}`));
  const r = [];
  for (let i = 0; i < 8; i++) r.push(await personal(caller.id, `amb-r${i}`));
  // Legacy claimants. THREE's readable claimant is created after its two unreadable ones, so its id (UUIDv7) sorts
  // last; the resolvers read claimants in id order, so a fold that looks at two misses it (asserted below).
  const holds: Array<[string, string]> = [
    [u[0]!.id, NONE], [u[1]!.id, NONE],
    [r[0]!.id, ALL], [r[1]!.id, ALL],
    [u[2]!.id, MIXED], [r[2]!.id, MIXED],
    [u[3]!.id, THREE], [u[4]!.id, THREE], [r[3]!.id, THREE],
    [u[7]!.id, DELETED], [u[8]!.id, DELETED], [r[5]!.id, DELETED],
    [u[10]!.id, SOURCES_LEGACY_U], [r[7]!.id, SOURCES_ALIAS_U],
  ];
  for (const [id, legacyUrn] of holds) await db.memory.update({ where: { id }, data: { legacyUrn } });
  expect([u[3]!.id, u[4]!.id, r[3]!.id].sort().at(-1)).toBe(r[3]!.id);
  // Alias claimants, in the alias walk's order (alias row id ascending, 100 rows a page). ALIAS_THREE's two
  // unreadable claimants and 100 rows naming no memory come first, so its readable claimant is on the walk's SECOND
  // page: a walk that stops at two live claimants never reaches it, and the dead rows count for nothing.
  const aliases: Array<[string, string, string]> = [
    ['a5779-01', ALIAS_NONE, u[5]!.id], ['a5779-02', ALIAS_NONE, u[6]!.id],
    ['a5779-03', ALIAS_THREE, u[9]!.id], ['a5779-04', ALIAS_THREE, u[0]!.id],
    ...Array.from({ length: 100 }, (_, i): [string, string, string] => [`a5779-f${String(i).padStart(3, '0')}`, ALIAS_THREE, generateId()]),
    ['a5779-z', ALIAS_THREE, r[4]!.id],
    ['a5779-s1', SOURCES_LEGACY_U, r[6]!.id], ['a5779-s2', SOURCES_ALIAS_U, u[11]!.id],
  ];
  await db.urnAlias.createMany({
    data: aliases.map(([id, urn, entityId]) => ({ id, urn, entityType: 'MEMORY' as const, entityId, reason: 'RENAME' as const })),
  });
  await db.memory.update({ where: { id: r[5]!.id }, data: { deletedAt: new Date() } });
  // Every claimant holds a node at `x` (the loc the node doors ask for), so a door cannot pass by finding nothing.
  for (const m of [...u, ...r]) {
    await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'x', name: 'x', content: 'marker5779' } as never });
  }
  const own = await personal(caller.id, 'amb-own') as unknown as { id: string; urn: string };
  await db.node.create({ data: { id: generateId(), memoryId: own.id, loc: 'x', name: 'x', content: 'marker5779' } as never });
  ownNodeUrn = emitNodeUrnV2(own.urn, 'x');
  const rows = await db.memory.findMany({ where: { id: { in: [...u, ...r].map((m) => m.id) } }, select: { id: true, urn: true } });
  claimantNames = rows.flatMap((m) => [m.id, m.urn]);
  callerKey = (await mintUserApiKey(db, { userId: caller.id, createdBy: caller.id, label: '5779', issuedVia: 'portal' })).rawKey;
});

async function gql(query: string, ref: string): Promise<string> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${callerKey}` },
    body: JSON.stringify({ query, variables: { r: ref } }),
  });
  return `${response.status} ${JSON.stringify(await response.json())}`;
}

function mcp(): ReturnType<typeof createTestableMcpServer> {
  const auth = { userId: caller.id, roles: ['READER'], clientId: `user:${caller.id}` } as AuthContext;
  return createTestableMcpServer(auth, { sessionId: `s-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
}
/**
 * The tool's answer, or the error it throws: the test harness calls the handler directly, so a refusal the transport's
 * error boundary would render reaches the test as the thrown error. Its name and message are what that boundary renders.
 */
const tool = async (name: string, args: Record<string, unknown>) => {
  try {
    return JSON.stringify(await mcp().callTool(name, args));
  } catch (e) {
    return `thrown ${(e as Error).name}: ${(e as Error).message}`;
  }
};

/** Each named read door, as the wire answer to one memory reference. */
const doors: Record<string, (ref: string) => Promise<string>> = {
  'GraphQL memory(ref:)': (r) => gql('query($r: ID!) { memory(ref: $r) { id } }', r),
  'GraphQL node(ref:, memoryRef:)': (r) => gql('query($r: ID!) { node(ref: "x", memoryRef: $r) { id } }', r),
  'GraphQL nodeBatch(memory:, locPrefix:)': (r) => gql('query($r: ID!) { nodeBatch(memory: $r, locPrefix: "x") { nodes { id } } }', r),
  'GraphQL specDocument': (r) => gql('query($r: ID!) { specDocument(memoryRef: $r, loc: "x") { memoryId } }', r),
  'GraphQL specBacklinksPage': (r) => gql('query($r: ID!) { specBacklinksPage(memoryRef: $r, loc: "x") { total } }', r),
  'GraphQL specUnresolvedReferencesPage': (r) => gql('query($r: ID!) { specUnresolvedReferencesPage(memoryRef: $r) { total } }', r),
  'GraphQL skillPlan': (r) => gql('query($r: String!) { skillPlan(input: { intent: LINT, memories: [$r] }) { orphanAssessmentSkipped } }', r),
  'GraphQL usageEvents(memoryRef:)': (r) => gql('query($r: ID!) { usageEvents(memoryRef: $r) { id } }', r),
  'MCP hadron_find_nodes memoryUrn': (r) => tool('hadron_find_nodes', { query: 'x', memoryUrn: r }),
  'MCP hadron_find_nodes memoryUrns': (r) => tool('hadron_find_nodes', { query: 'x', memoryUrns: [r] }),
  'MCP hadron_get_nodes memoryUrn': (r) => tool('hadron_get_nodes', { memoryUrn: r, locPrefix: 'x' }),
  'MCP hadron_list_nodes': (r) => tool('hadron_list_nodes', { memoryUrn: r }),
  'MCP hadron_list_nodes parentRel': (r) => tool('hadron_list_nodes', { memoryUrn: r, parentRel: 'x' }),
  'MCP hadron_list_nodes qualified parentRel': (r) => tool('hadron_list_nodes', { parentRel: `hrn:node:${r}:x` }),
  'MCP hadron_list_nodes qualified parentRel + memoryUrn': (r) => tool('hadron_list_nodes', { parentRel: `hrn:node:${r}:x`, memoryUrn: r }),
  // The parentRel names a node the caller reads; only the memoryUrn beside it is ambiguous (the second reference).
  'MCP hadron_list_nodes readable parentRel + ambiguous memoryUrn': (r) => tool('hadron_list_nodes', { parentRel: ownNodeUrn, memoryUrn: r }),
  'MCP hadron_find_nodes parentRel': (r) => tool('hadron_find_nodes', { query: 'x', memoryUrn: r, parentRel: 'x' }),
  'MCP hadron_get_node': (r) => tool('hadron_get_node', { urn: `${r}:x` }),
  'MCP hadron_get_next_node': (r) => tool('hadron_get_next_node', { parent: `${r}:x` }),
  'MCP hadron_run_action': (r) => tool('hadron_run_action', { urn: `${r}:x` }),
  'MCP hadron_validate': (r) => tool('hadron_validate', { memoryUrn: r }),
  'MCP hadron_set_active_memory': (r) => tool('hadron_set_active_memory', { memoryUrn: r }),
};

describe('#5779: an ambiguous memory reference on a read door', () => {
  for (const [door, call] of Object.entries(doors)) {
    describe(door, () => {
      it('no claimant readable: answers exactly as a missing memory', async () => {
        expect(await call(NONE)).toBe(await call(MISSING));
      });

      it('every claimant readable: keeps the ambiguity answer (not the missing one, no claimant named)', async () => {
        const all = await call(ALL);
        // #5891: hadron_get_node included. It used to defer a memory-prefix ambiguity to the node reference, which reads
        // a prefix's former holders from the URN alias map only, so a legacy-only prefix read as missing even to a
        // caller who reads every claimant.
        expect(all).not.toBe(await call(MISSING));
        expect(all).toMatch(/AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/);
        for (const name of claimantNames) expect(all).not.toContain(name);
      });

      it('one readable and one unreadable claimant: the same answer as all readable, never the readable one', async () => {
        const mixed = await call(MIXED);
        expect(mixed).toBe(await call(ALL));
        for (const name of claimantNames) expect(mixed).not.toContain(name);
      });

      it('three claimants, the readable one last: still ambiguous', async () => {
        expect(await call(THREE)).toBe(await call(ALL));
      });

      it('claimants by URN alias: none readable answers as missing; the readable one last of three keeps ambiguity', async () => {
        expect(await call(ALIAS_NONE)).toBe(await call(MISSING));
        const three = await call(ALIAS_THREE);
        expect(three).toMatch(/AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/);
        for (const name of claimantNames) expect(three).not.toContain(name);
        expect(three).toBe(await call(ALL));
      });

      it('a soft-deleted claimant the caller could read does not count: answers as missing', async () => {
        expect(await call(DELETED)).toBe(await call(MISSING));
      });

      it('claimants from both sources (legacy and alias), one readable: keeps the ambiguity, either way round', async () => {
        for (const ref of [SOURCES_LEGACY_U, SOURCES_ALIAS_U]) {
          const out = await call(ref);
          expect(out).toMatch(/AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/);
          for (const name of claimantNames) expect(out).not.toContain(name);
          expect(out).toBe(await call(ALL));
        }
      });
    });
  }
});

describe('#5779: a write door keeps the ambiguity refusal (write-side concealment is #4761, not this fold)', () => {
  it('hadron_create_parent_node on an address with no readable claimant answers ambiguous, not missing', async () => {
    const create = (ref: string) => tool('hadron_create_parent_node', { urn: `hrn:node:${ref}:p5779`, name: 'p5779' });
    const none = await create(NONE);
    expect(none).toMatch(/AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/);
    expect(none).not.toBe(await create(MISSING));
    for (const name of claimantNames) expect(none).not.toContain(name);
    // loc-scope-ok: a refused create writes into NO memory, so the count spans them all.
    expect(await db.node.count({ where: { loc: 'p5779' } })).toBe(0);
  });
});

describe('#5779: the fold judges every claimant, in the order given', () => {
  const ambiguity = (ids: string[]) => Object.assign(new AmbiguousLegacyUrnError('a:b'), { candidateMemoryIds: ids });

  it('a readable claimant anywhere in the list keeps the ambiguity; none readable conceals it', async () => {
    const asked: string[] = [];
    const readable = (set: string[]) => async (id: string) => { asked.push(id); return set.includes(id); };
    expect(await isConcealedMemoryRefAmbiguity(ambiguity(['u1', 'u2', 'u3', 'r1']), readable(['r1']))).toBe(false);
    expect(asked).toEqual(['u1', 'u2', 'u3', 'r1']);
    expect(await isConcealedMemoryRefAmbiguity(ambiguity(['u1', 'u2', 'u3']), readable([]))).toBe(true);
  });

  it('anything but a memory ambiguity with its claimants is never concealed', async () => {
    const yes = async () => false;
    expect(await isConcealedMemoryRefAmbiguity(new AmbiguousLegacyUrnError('a:b'), yes)).toBe(false);
    expect(await isConcealedMemoryRefAmbiguity(new Error('x'), yes)).toBe(false);
  });
});

/**
 * A pure App key. Its memories: `branch` (read only through a `memory.read` grant with `branch: 'docs'`), `whole` (a
 * whole-memory grant), and three it cannot read. For each door, whether that door admits the branch-only memory is
 * observed by naming it directly and comparing with an unreadable memory named directly; the ambiguity fold must agree.
 */
describe('#5779: an App key, with a branch-only claimant', () => {
  const K_NONE = 'amb5779k:none';
  const K_BRANCH_MIXED = 'amb5779k:branch-mixed';
  const K_WHOLE_MIXED = 'amb5779k:whole-mixed';
  const apollo = new ApolloServer<Context>({ typeDefs, resolvers });
  let alice: string;
  let app: { id: string };
  let keyId: string;
  let branchUrn: string;
  let unreadableUrn: string;
  let names: string[];
  /** The branch-only memory's URN and its node ids: an admitting door's direct answer carries one of them. */
  let branchMarks: string[];

  /** A memory reference in the bare form a node reference is built from. */
  const bare = (r: string) => r.replace(/^hrn:mem:/, '');
  const keyAuth = (): AuthContext => ({ appId: app.id, appKeyId: keyId, roles: [], clientId: `app:${app.id}` } as AuthContext);
  async function kgql(query: string, ref: string): Promise<string> {
    const res = await apollo.executeOperation({ query, variables: { r: ref } }, { contextValue: { db, ...keyAuth() } as unknown as Context });
    if (res.body.kind !== 'single') throw new Error('incremental');
    const { data, errors } = res.body.singleResult;
    return JSON.stringify({ data, errors: errors?.map((e) => ({ message: e.message, code: e.extensions?.code })) });
  }
  const ktool = async (name: string, args: Record<string, unknown>) => {
    try {
      return await createTestableMcpServer(keyAuth()).callToolText(name, args);
    } catch (e) {
      return `thrown ${(e as Error).name}: ${(e as Error).message}`;
    }
  };
  /** Each door, with whether it admits a memory read only through a branch grant (observed in the test). */
  const kdoors: Record<string, (ref: string) => Promise<string>> = {
    'GraphQL memory(ref:)': (r) => kgql('query($r: ID!) { memory(ref: $r) { id } }', r),
    'GraphQL node(ref:, memoryRef:)': (r) => kgql('query($r: ID!) { node(ref: "docs:api", memoryRef: $r) { id } }', r),
    'GraphQL nodeBatch(memory:, locPrefix:)': (r) => kgql('query($r: ID!) { nodeBatch(memory: $r, locPrefix: "docs") { nodes { id } } }', r),
    'MCP hadron_find_nodes memoryUrn': (r) => ktool('hadron_find_nodes', { query: 'marker5779', mode: 'keyword', memoryUrn: r }),
    'MCP hadron_find_nodes memoryUrns': (r) => ktool('hadron_find_nodes', { query: 'marker5779', mode: 'keyword', memoryUrns: [r] }),
    'MCP hadron_get_nodes memoryUrn': (r) => ktool('hadron_get_nodes', { memoryUrn: r, locPrefix: 'docs' }),
    'MCP hadron_list_nodes': (r) => ktool('hadron_list_nodes', { memoryUrn: r }),
    'MCP hadron_list_nodes parentRel': (r) => ktool('hadron_list_nodes', { memoryUrn: r, parentRel: 'docs' }),
    'MCP hadron_list_nodes qualified parentRel': (r) => ktool('hadron_list_nodes', { parentRel: `hrn:node:${bare(r)}:docs` }),
    'MCP hadron_find_nodes parentRel': (r) => ktool('hadron_find_nodes', { query: 'marker5779', mode: 'keyword', memoryUrn: r, parentRel: 'docs' }),
    'MCP hadron_get_node': (r) => ktool('hadron_get_node', { urn: `hrn:node:${bare(r)}:docs:api` }),
    'MCP hadron_get_next_node': (r) => ktool('hadron_get_next_node', { parent: `${bare(r)}:docs` }),
    'MCP hadron_run_action': (r) => ktool('hadron_run_action', { urn: `${bare(r)}:docs:api` }),
    'MCP hadron_validate': (r) => ktool('hadron_validate', { memoryUrn: r }),
    'MCP hadron_set_active_memory': (r) => ktool('hadron_set_active_memory', { memoryUrn: r }),
    'GraphQL usageEvents(memoryRef:)': (r) => kgql('query($r: ID!) { usageEvents(memoryRef: $r) { id } }', r),
  };
  const BRANCH_DOORS = [
    'GraphQL node(ref:, memoryRef:)',
    'MCP hadron_find_nodes memoryUrn', 'MCP hadron_find_nodes memoryUrns', 'MCP hadron_get_nodes memoryUrn', 'MCP hadron_list_nodes',
    'MCP hadron_list_nodes parentRel', 'MCP hadron_list_nodes qualified parentRel', 'MCP hadron_find_nodes parentRel',
    // #5891 (FIT condition c): hadron_get_node reads a node inside a branch grant (#5412 section 5), so a claimant read
    // only through a branch counts as read on this door (cor:api:140:03: the door's own predicate for one memory).
    'MCP hadron_get_node',
  ];

  beforeEach(async () => {
    await upsertPlatformActions(db);
    const org = (await createDbOrgAndGraph(db, { orgName: 'k5779', graphName: 'base' })).org;
    alice = (await db.user.create({ data: { id: generateId(), handle: `alice-${generateId().slice(-6)}` } as never })).id;
    app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never });
    keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
    await db.$executeRawUnsafe(`INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), keyId, alice);
    const memory = async () => {
      const own = await db.organization.create({ data: { id: generateId(), name: `alice-${generateId().slice(-8)}`, urn: `alice-${generateId().slice(-8)}` } });
      await db.orgMember.create({ data: { organizationId: own.id, userId: alice, role: 'OWNER' } });
      const m = await db.memory.create({
        data: { id: generateId(), name: 'a', urn: `${own.urn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: own.id } as never,
      });
      for (const loc of ['docs', 'docs:api']) {
        await db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: loc, content: 'marker5779' } as never });
      }
      return m as unknown as { id: string; urn: string };
    };
    const grant = (values: Record<string, unknown>) => insertGrantUnguarded({ appId: app.id, userId: alice } as World, {
      user_id: null, grantee_app_id: app.id, issuer_user_id: alice, action: 'memory.read', action_values: values,
      activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: alice,
    } as never);
    const branch = await memory();
    const whole = await memory();
    const u = [await memory(), await memory(), await memory(), await memory()];
    await grant({ memory: branch.id, branch: 'docs' });
    await grant({ memory: whole.id });
    const holds: Array<[string, string]> = [
      [u[0]!.id, K_NONE], [u[1]!.id, K_NONE],
      [branch.id, K_BRANCH_MIXED], [u[2]!.id, K_BRANCH_MIXED],
      [whole.id, K_WHOLE_MIXED], [u[3]!.id, K_WHOLE_MIXED],
    ];
    for (const [id, legacyUrn] of holds) await db.memory.update({ where: { id }, data: { legacyUrn } });
    branchUrn = `hrn:mem:${branch.urn}`;
    unreadableUrn = `hrn:mem:${u[0]!.urn}`;
    names = [branch, whole, ...u].flatMap((m) => [m.id, m.urn]);
    branchMarks = [branch.urn, ...(await db.node.findMany({ where: { memoryId: branch.id }, select: { id: true } })).map((n) => n.id)];
  });

  for (const [door, call] of Object.entries(kdoors)) {
    describe(door, () => {
      it('no claimant readable: answers exactly as a missing memory', async () => {
        expect(await call(K_NONE)).toBe(await call(MISSING));
      });

      it('a wholly readable claimant beside an unreadable one: keeps the ambiguity answer', async () => {
        const out = await call(K_WHOLE_MIXED);
        expect(out).toMatch(/AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/);
        for (const name of names) expect(out).not.toContain(name);
      });

      it('a branch-only claimant counts as readable exactly where this door admits a branch-only read', async () => {
        const direct = await call(branchUrn);
        const admitsBranch = direct !== (await call(unreadableUrn));
        expect(admitsBranch).toBe(BRANCH_DOORS.includes(door));
        // Admission is the door actually answering with the branch memory, not merely a refusal that differs.
        expect(branchMarks.some((mark) => direct.includes(mark))).toBe(admitsBranch);
        const out = await call(K_BRANCH_MIXED);
        if (admitsBranch) {
          expect(out).toMatch(/AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/);
          for (const name of names) expect(out).not.toContain(name);
        } else {
          expect(out).toBe(await call(MISSING));
        }
      });
    });
  }
});

/**
 * #5891 (cor:urn:030:02, ruling 0221): hadron_get_node answers a claimant-reader with the SAME ambiguity refusal the
 * other MCP read doors give for the same memory reference: the same code and the same text, naming no claimant and
 * giving no count. A caller who reads no claimant keeps 'Memory not found.'.
 */
describe('#5891: hadron_get_node refuses an ambiguous memory prefix exactly as the other MCP read doors do', () => {
  for (const ref of [ALL, MIXED, THREE, ALIAS_THREE]) {
    it(`${ref}: the same refusal as hadron_list_nodes and hadron_find_nodes`, async () => {
      const out = await doors['MCP hadron_get_node']!(ref);
      expect(out).toMatch(/AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/);
      expect(out).toBe(await doors['MCP hadron_list_nodes']!(ref));
      expect(out).toBe(await doors['MCP hadron_find_nodes memoryUrn']!(ref));
      for (const name of claimantNames) expect(out).not.toContain(name);
      // No count of claimants: the text is the same for two claimants (ALL) and three (THREE).
      expect(out).toBe(await doors['MCP hadron_get_node']!(ALL));
    });
  }

  it('no claimant readable: Memory not found., unchanged', async () => {
    for (const ref of [NONE, ALIAS_NONE, DELETED]) {
      const out = await doors['MCP hadron_get_node']!(ref);
      expect(out).toContain('Memory not found.');
      expect(out).toBe(await doors['MCP hadron_get_node']!(MISSING));
    }
  });
});
