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
 * Every pin compares wire output: GraphQL over the real HTTP server (formatError included) with a user API key, and
 * MCP through the registered tool handlers (the text a client receives).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { mintUserApiKey, type AuthContext } from '../../../middleware/auth.js';
import { resolvers, type Context } from './resolvers.js';
import { createTestableMcpServer } from '../../../mcp/server.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../test/startServerFixture.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<{ id: string }>>;

// Legacy addresses, in the lookup form the resolvers compute (bare, single colon).
const MISSING = 'gone5779:nothing';
const NONE = 'amb5779:none';
const ALL = 'amb5779:all';
const MIXED = 'amb5779:mixed';
const THREE = 'amb5779:three';

let server: Server;
let url: string;
let caller: { id: string };
let callerKey: string;
/** Every claimant id and current URN, none of which a refusal may carry. */
let claimantNames: string[];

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
  for (const n of ['u1', 'u2', 'u3', 'u4', 'u5']) u.push(await personal(other.id, `amb-${n}`));
  const r = [];
  for (const n of ['r1', 'r2', 'r3', 'r4']) r.push(await personal(caller.id, `amb-${n}`));
  // Set in this order so the readable claimant of THREE is the last of three (a fold that looks at two misses it).
  const holds: Array<[string, string]> = [
    [u[0]!.id, NONE], [u[1]!.id, NONE],
    [r[0]!.id, ALL], [r[1]!.id, ALL],
    [u[2]!.id, MIXED], [r[2]!.id, MIXED],
    [u[3]!.id, THREE], [u[4]!.id, THREE], [r[3]!.id, THREE],
  ];
  for (const [id, legacyUrn] of holds) await db.memory.update({ where: { id }, data: { legacyUrn } });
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
  'GraphQL node(ref:, memoryRef:)': (r) => gql('query($r: ID!) { node(ref: "no:such:loc", memoryRef: $r) { id } }', r),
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
  'MCP hadron_get_node': (r) => tool('hadron_get_node', { urn: `${r}:x` }),
};

describe('#5779: an ambiguous memory reference on a read door', () => {
  for (const [door, call] of Object.entries(doors)) {
    describe(door, () => {
      it('no claimant readable: answers exactly as a missing memory', async () => {
        expect(await call(NONE)).toBe(await call(MISSING));
      });

      it('every claimant readable: keeps the ambiguity answer (not the missing one, no claimant named)', async () => {
        const all = await call(ALL);
        if (door === 'MCP hadron_get_node') {
          // This door already conceals: it defers a memory-prefix ambiguity to the node reference, whose own fold
          // (isConcealedNodeRefAmbiguity) finds no node claimant at the loc, so even the all-readable case reads as
          // missing. Pinned as the control the issue asks for.
          expect(all).toBe(await call(MISSING));
        } else {
          expect(all).not.toBe(await call(MISSING));
          expect(all).toMatch(/AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/);
        }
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
    });
  }
});
