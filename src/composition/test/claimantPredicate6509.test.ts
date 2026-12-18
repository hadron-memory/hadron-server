/**
 * #6509 (cor:api:040:03, cor:urn:030:02 ruling 0221; cor:acl:010:01; cor:acl:140:02 Proposed for the branch arm): ONE claimant
 * predicate on every door. An address held by several live claimants refuses as ambiguous when the caller can read at least one
 * of them, and "reads a claimant" is whatever the single read admits for that claimant and that caller, never a per-door choice.
 *
 * The four sites, for the same pure App key and the same refs:
 *   MCP `hadron_get_nodes` (memory group and moved-node fallback), GraphQL `nodeBatch(refs:)`, GraphQL `node(ref:)`,
 *   MCP `hadron_get_node` (the reference door, already settled by #5891).
 * Claimants are [foreign, X]: the foreign one the key cannot read, X varies:
 *   memory claimants (two live memories hold the legacy address): whole read, branch-only grant, PUBLIC knowledge, unreadable;
 *   node claimants (a moved-node alias names two nodes): whole read, a branch grant containing the node, a branch elsewhere in the
 *   memory, PUBLIC knowledge, unreadable.
 * Counts as read => the whole call is refused as ambiguous. Does not count => the entry is unavailable, byte-identical to a
 * never-existing address.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant, node } from '../../modules/platform/lib/grants/branchReadFixtures5982.js';

vi.setConfig({ testTimeout: 180_000 });

const AMBIGUOUS = /AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/;
const server = new ApolloServer<Context>({ typeDefs, resolvers });
const keyCtx = (): Context => ({ db, ...keyAuth() } as unknown as Context);
const mcp = () => createTestableMcpServer(keyAuth());

type Outcome = 'refused' | 'unavailable' | 'read' | 'error';
type Door = 'mcpBatch' | 'gqlBatch' | 'gqlNode' | 'mcpNode';
const DOORS: Door[] = ['mcpBatch', 'gqlBatch', 'gqlNode', 'mcpNode'];

async function gql(query: string, variables: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: keyCtx() });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as { data?: Record<string, any> | null; errors?: Array<{ message: string }> };
}

/** What a door answers for `ref` (with `readable` alongside in the batch forms): the raw text, for byte comparison. */
async function ask(door: Door, ref: string, readable: string): Promise<string> {
  try {
    if (door === 'mcpBatch') return JSON.stringify(await mcp().callToolText('hadron_get_nodes', { refs: [ref, readable] }));
    if (door === 'mcpNode') return JSON.stringify(await mcp().callToolText('hadron_get_node', { urn: ref }));
    if (door === 'gqlBatch') {
      return JSON.stringify(await gql('query($refs: [ID!]) { nodeBatch(refs: $refs) { nodes { id content } unavailable } }', { refs: [ref, readable] }));
    }
    return JSON.stringify(await gql('query($ref: ID!) { node(ref: $ref) { id loc content } }', { ref }));
  } catch (e) {
    return `thrown ${(e as Error).name}: ${(e as Error).message}`;
  }
}
/** Four shapes, so a read, a fault and a concealment can never pass for one another: a refusal, an error, a served node, a miss. */
const outcomeOf = (text: string): Outcome => {
  if (AMBIGUOUS.test(text)) return 'refused';
  if (/^thrown |"errors":/.test(text)) return 'error';
  return text.includes('marker6509') ? 'read' : 'unavailable';
};

/** `except`: doors whose answer is settled by something other than the claimant predicate (read ADMISSION, not ambiguity). */
interface Scenario { addr: string; expected: Outcome; names: string[]; except?: Partial<Record<Door, Outcome>> }
const want = (s: Scenario, door: Door): Outcome => s.except?.[door] ?? s.expected;
const scenarios = new Map<string, Scenario>();
let readableUrn: string;
let readableId: string;
const MISSING = 'nothing6509:gone:docs';

const mem = async (legacyUrn: string | null, visibility?: 'PUBLIC') => {
  const m = await alicesMemory();
  if (legacyUrn) await db.memory.update({ where: { id: m.id }, data: { legacyUrn } });
  if (visibility) await db.memory.update({ where: { id: m.id }, data: { visibility } });
  return m as unknown as { id: string; urn: string };
};

beforeEach(async () => {
  await seedBranchRig('cl6509');
  scenarios.clear();
  const own = await mem(null);
  await node(own.id, 'docs', 'readable6509');
  await activeGrant({ memory: own.id });
  readableId = (await db.node.findFirstOrThrow({ where: { memoryId: own.id, loc: 'docs' }, select: { id: true } })).id;
  readableUrn = `hrn:node:${own.urn}:docs`;

  // Memory claimants: the legacy address is held by [foreign, X]; both hold a node at `docs`.
  const memoryCase = async (key: string, expected: Outcome, setup: (x: { id: string }) => Promise<void>, pub = false, loc = 'docs') => {
    const addr = `mem6509:${key}`;
    const foreign = await mem(addr);
    const x = await mem(addr, pub ? 'PUBLIC' : undefined);
    for (const m of [foreign, x]) await node(m.id, 'docs', 'marker6509');
    await db.node.create({ data: { id: generateId(), memoryId: x.id, loc: 'other', name: 'other', content: 'm' } as never });
    await setup(x);
    scenarios.set(`memory ${key}`, { addr: `hrn:node:${addr}:${loc}`, expected, names: [foreign.id, foreign.urn, x.id, x.urn] });
  };
  await memoryCase('whole', 'refused', (x) => activeGrant({ memory: x.id }).then(() => undefined));
  await memoryCase('branch-only', 'refused', (x) => activeGrant({ memory: x.id, branch: 'docs' }).then(() => undefined));
  await memoryCase('public', 'refused', async () => undefined, true);
  await memoryCase('unreadable', 'unavailable', async () => undefined);
  // The memory-address predicate is memory-level (the single read's): a branch grant on the memory counts even when the
  // requested loc is outside the branch.
  await memoryCase('branch-not-containing-loc', 'refused', (x) => activeGrant({ memory: x.id, branch: 'docs' }).then(() => undefined), false, 'other');

  // Node claimants: a moved-node alias `<addr>:docs` names [foreign node, X node].
  const nodeCase = async (
    key: string, expected: Outcome, setup: (x: { id: string }) => Promise<void>, pub = false,
    opts: { target?: string; single?: boolean; except?: Scenario['except'] } = {},
  ) => {
    const addr = `nod6509:${key}`;
    const target = opts.target ?? 'docs';
    const foreign = await mem(null);
    const x = await mem(null, pub ? 'PUBLIC' : undefined);
    const fnode = await node(foreign.id, 'docs', 'marker6509');
    for (const loc of new Set(['docs', 'other', 'docs2', 'docs:api'])) await node(x.id, loc, 'marker6509');
    const xnode = await db.node.findFirstOrThrow({ where: { memoryId: x.id, loc: target } });
    await setup(x);
    await db.urnAlias.createMany({
      data: (opts.single ? [xnode] : [fnode, xnode]).map((n, i) => ({
        id: `a6509-${key}-${i}`, urn: `${addr}:docs`, entityType: 'NODE' as const, entityId: n.id, reason: 'RENAME' as const,
      })),
    });
    scenarios.set(`node ${key}`, { addr: `hrn:node:${addr}:docs`, expected, except: opts.except, names: [foreign.id, foreign.urn, x.id, x.urn, fnode.id, xnode.id] });
  };
  await nodeCase('whole', 'refused', (x) => activeGrant({ memory: x.id }).then(() => undefined));
  await nodeCase('branch-contains-node', 'refused', (x) => activeGrant({ memory: x.id, branch: 'docs' }).then(() => undefined));
  await nodeCase('branch-elsewhere', 'unavailable', (x) => activeGrant({ memory: x.id, branch: 'other' }).then(() => undefined));
  await nodeCase('public', 'refused', async () => undefined, true);
  await nodeCase('unreadable', 'unavailable', async () => undefined);
  // The branch boundary: a node under the granted prefix counts, a sibling sharing only a string prefix does not.
  await nodeCase('branch-descendant', 'refused', (x) => activeGrant({ memory: x.id, branch: 'docs' }).then(() => undefined), false, { target: 'docs:api' });
  await nodeCase('branch-sibling-prefix', 'unavailable', (x) => activeGrant({ memory: x.id, branch: 'docs' }).then(() => undefined), false, { target: 'docs2' });
  // A moved node with ONE claimant is not ambiguous: it is read through, or concealed, by the single read's own gate.
  await nodeCase('moved-whole', 'read', (x) => activeGrant({ memory: x.id }).then(() => undefined), false, { single: true });
  // Read ADMISSION by a branch is not uniform and is not what #6509 decides: GraphQL node(ref:) and MCP hadron_get_nodes serve a
  // moved node inside the branch, and since #7034 so does MCP hadron_get_node; GraphQL nodeBatch (not a branch surface, #5412)
  // answers as a miss until #7037. Pinned as it is today.
  await nodeCase('moved-branch-inside', 'read', (x) => activeGrant({ memory: x.id, branch: 'docs' }).then(() => undefined), false,
    { single: true, except: { gqlBatch: 'unavailable' } });
  await nodeCase('moved-branch-outside', 'unavailable', (x) => activeGrant({ memory: x.id, branch: 'other' }).then(() => undefined), false, { single: true });
});

describe('#6509: one claimant predicate on every door', () => {
  for (const door of DOORS) {
    it(`${door}: refuses when a claimant counts as read, conceals when none does`, async () => {
      const got: Record<string, Outcome> = {};
      const expected: Record<string, Outcome> = {};
      await Promise.all([...scenarios].map(async ([name, s]) => {
        got[name] = outcomeOf(await ask(door, s.addr, readableUrn));
        expected[name] = want(s, door);
      }));
      expect(got).toEqual(expected);
    });

    it(`${door}: a refusal names no claimant, and a concealed address is byte-identical to a never-existing one`, async () => {
      const missing = await ask(door, `hrn:node:${MISSING}`, readableUrn);
      expect(outcomeOf(missing), 'the never-existing address is a clean miss, not a fault').toBe('unavailable');
      await Promise.all([...scenarios].map(async ([name, s]) => {
        const text = await ask(door, s.addr, readableUrn);
        // A node the caller is served legitimately names itself; a refusal or a miss names no claimant.
        if (want(s, door) !== 'read') for (const n of s.names) expect(text, name).not.toContain(n);
        if (want(s, door) === 'unavailable') {
          expect(text.replaceAll(s.addr, 'REF'), name).toBe(missing.replaceAll(`hrn:node:${MISSING}`, 'REF'));
        }
      }));
    });
  }

  it('the doors agree: the same caller and refs answer the same on all four', async () => {
    await Promise.all([...scenarios].map(async ([name, s]) => {
      if (s.except) return; // admission differs by door there (see the scenario's note); the predicate cases all agree
      const outcomes = await Promise.all(DOORS.map(async (d) => outcomeOf(await ask(d, s.addr, readableUrn))));
      expect({ name, outcomes }, name).toEqual({ name, outcomes: DOORS.map(() => s.expected) });
    }));
  });

  it('positive control: the readable ref alone is served by both batch doors, so the refusal pin is not vacuous', async () => {
    for (const door of ['mcpBatch', 'gqlBatch'] as const) {
      expect(await ask(door, readableUrn, readableUrn), door).toContain(readableId);
    }
  });

  it('a refusal returns nothing of the rest of the batch', async () => {
    for (const door of ['mcpBatch', 'gqlBatch'] as const) {
      await Promise.all([...scenarios].map(async ([name, s]) => {
        if (s.expected !== 'refused') return;
        expect(await ask(door, s.addr, readableUrn), `${door} ${name}`).not.toContain(readableId);
      }));
    }
  });

  it('an id-only nodeBatch never loads the branch map (the request memo stays empty); a judged address loads it', async () => {
    const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<unknown>>;
    const idOnly = keyCtx();
    await Q.nodeBatch({}, { refs: [readableId] }, idOnly);
    expect(idOnly.branchScopeCache).toBeUndefined();
    const judged = keyCtx();
    await Q.nodeBatch({}, { refs: [scenarios.get('memory unreadable')!.addr] }, judged);
    expect(judged.branchScopeCache).toBeDefined();
  });
});
