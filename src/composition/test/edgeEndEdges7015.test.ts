/**
 * hadron-server#7015: a node reached as an edge's end (`Edge.target`, `Edge.source`) answers its own `outgoingEdges` and
 * `incomingEdges`. Before the fix the end node was loaded without those relations, `batchReadEdges` returned the
 * missing relation as is, and the non-null list failed the whole query ("Cannot return null for non-nullable field").
 *
 * Done when (gate, issue comment 7776854451): every read in the issue's table returns the end node's list, or `[]`, and
 * that list is exactly what a direct read of the same node returns to the same caller, for a caller who cannot read a
 * far memory (hadron-internal#74, cor:api:140:03) and for a soft-deleted edge (#6635, cor:dmo:010:04).
 *
 * Lives in `composition/test`: it runs the assembled resolver map, which a `core` test may not import (#6867).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const schema = buildSchema(typeDefs);
async function run(source: string, ctx: Context) {
  return graphql({
    schema, source, contextValue: ctx,
    fieldResolver: (parent, args, context, info) => {
      const fields = resolvers[info.parentType.name as keyof typeof resolvers] as Record<string, Function> | undefined;
      const resolver = fields?.[info.fieldName];
      return typeof resolver === 'function' ? resolver(parent, args, context, info) : defaultFieldResolver(parent, args, context, info);
    },
  });
}
async function ok(source: string, ctx: Context): Promise<any> {
  const r = await run(source, ctx);
  expect(r.errors?.map((e) => e.message)).toBeUndefined();
  return r.data;
}

/** What a node's two lists show, as one comparable value: each edge's identity and its far end's id (null when concealed). */
const LISTS = 'id outgoingEdges { id loc name target { id } } incomingEdges { id loc name source { id } }';
type Lists = { id: string; outgoingEdges: unknown[]; incomingEdges: unknown[] };
const names = (n: Lists) => ({
  out: (n.outgoingEdges as Array<{ name: string }>).map((e) => e.name).sort(),
  in: (n.incomingEdges as Array<{ name: string }>).map((e) => e.name).sort(),
});

const context = (userId?: string, roles: Context['roles'] = []): Context => ({ db, userId, roles }) as Context;

let orgId: string, owner: string, member: string, alice: string, participant: string;
let shared: string, a: string, b: string, c: string;
const memory = (slug: string, data: Record<string, unknown>) =>
  db.memory.create({ data: { id: generateId(), name: slug, urn: `ee7015:${slug}`, vectorIndexEnabled: false, ...data } as never }).then((m) => m.id);
const edge = (name: string, memoryId: string, sourceId: string, targetId: string) =>
  db.edge.create({ data: { id: generateId(), loc: `e7015:${name}`, name, memoryId, sourceId, targetId } as never }).then((e) => e.id);

/** The direct read of a node: the list every edge-end read must equal. */
const direct = async (id: string, ctx: Context): Promise<Lists> => (await ok(`{ node(ref: "${id}") { ${LISTS} } }`, ctx)).node;

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'ee7015', urn: 'ee7015' } })).id;
  const user = async (handle: string, role?: 'READER' | 'OWNER') => {
    const u = await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test` } });
    if (role) await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: u.id, role } });
    return u.id;
  };
  owner = await user('ee7015-owner', 'OWNER');
  member = await user('ee7015-member', 'READER');
  alice = await user('ee7015-alice', 'READER');
  participant = await user('ee7015-participant');
  shared = await memory('shared', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
  a = (await createDbNode(db, { loc: 'a', memoryId: shared })).id;
  b = (await createDbNode(db, { loc: 'b', memoryId: shared })).id;
  c = (await createDbNode(db, { loc: 'c', memoryId: shared })).id;
  await edge('a-b', shared, a, b);
  await edge('b-c', shared, b, c);
});

describe('#7015 the issue\'s table, as the org owner', () => {
  it('node(ref:) → target.outgoingEdges and target.incomingEdges: b\'s lists, equal to a direct read of b', async () => {
    const data = await ok(`{ node(ref: "${a}") { outgoingEdges { target { ${LISTS} } } } }`, context(owner));
    const end = data.node.outgoingEdges[0].target as Lists;
    expect(end.id).toBe(b);
    expect(names(end)).toEqual({ out: ['b-c'], in: ['a-b'] });
    expect(end).toEqual(await direct(b, context(owner)));
  });

  it('node(ref:) → source.incomingEdges and source.outgoingEdges: b\'s lists, equal to a direct read of b', async () => {
    const data = await ok(`{ node(ref: "${c}") { incomingEdges { source { ${LISTS} } } } }`, context(owner));
    const end = data.node.incomingEdges[0].source as Lists;
    expect(end.id).toBe(b);
    expect(end).toEqual(await direct(b, context(owner)));
  });

  it('an end node with no outgoing edges answers [], not an error', async () => {
    const data = await ok(`{ node(ref: "${b}") { outgoingEdges { target { id outgoingEdges { name } } } } }`, context(owner));
    expect(data.node.outgoingEdges[0].target).toEqual({ id: c, outgoingEdges: [] });
  });

  it('two hops: an end node\'s end node answers too', async () => {
    const data = await ok(`{ node(ref: "${a}") { outgoingEdges { target { outgoingEdges { target { ${LISTS} } } } } } }`, context(owner));
    expect(data.node.outgoingEdges[0].target.outgoingEdges[0].target).toEqual(await direct(c, context(owner)));
  });

  it('nodeBatch → target.outgoingEdges: b\'s lists, equal to a direct read of b', async () => {
    const data = await ok(`{ nodeBatch(refs: ["${a}"]) { nodes { outgoingEdges { target { ${LISTS} } } } } }`, context(owner));
    expect(data.nodeBatch.nodes[0].outgoingEdges[0].target).toEqual(await direct(b, context(owner)));
  });

  it('edge(ref:) and edges → the ends\' lists, equal to direct reads', async () => {
    const data = await ok(`{ edges(filter: { memoryRef: "${shared}" }) { items { name source { ${LISTS} } target { ${LISTS} } } } }`, context(owner));
    const ab = (data.edges.items as Array<{ name: string; source: Lists; target: Lists }>).find((e) => e.name === 'a-b')!;
    expect(ab.source).toEqual(await direct(a, context(owner)));
    expect(ab.target).toEqual(await direct(b, context(owner)));
    const one = await ok(`{ edge(ref: "${ab.source.outgoingEdges[0] && (ab.source.outgoingEdges[0] as { id: string }).id}") { target { ${LISTS} } } }`, context(owner));
    expect(one.edge.target).toEqual(await direct(b, context(owner)));
  });
});

describe('#7015 the cost of many ends', () => {
  it('the ends one read reaches share one edge query per direction', async () => {
    for (let i = 0; i < 10; i++) {
      const end = (await createDbNode(db, { loc: `end-${i}`, memoryId: shared })).id;
      await edge(`a-end-${i}`, shared, a, end);
      await edge(`end-${i}-c`, shared, end, c);
    }
    const ctx = context(owner);
    const findMany = vi.spyOn(ctx.db.edge, 'findMany');
    try {
      const data = await ok(`{ node(ref: "${a}") { outgoingEdges { target { id outgoingEdges { name } incomingEdges { name } } } } }`, ctx);
      expect(data.node.outgoingEdges).toHaveLength(11);
      expect(findMany).toHaveBeenCalledTimes(2);
    } finally {
      findMany.mockRestore();
    }
  });
});

describe('#7015 a far memory the caller cannot read (hadron-internal#74)', () => {
  let far: string;
  beforeEach(async () => {
    const mem = await memory('alice-private', { class: 'private', userId: alice, ownerUserId: alice });
    far = (await createDbNode(db, { loc: 'far', memoryId: mem })).id;
    await edge('b-far', shared, b, far);
    await edge('far-b', mem, far, b);
  });

  it('an org member sees b\'s lists without the far edges, exactly as a direct read of b', async () => {
    const data = await ok(`{ node(ref: "${a}") { outgoingEdges { target { ${LISTS} } } } }`, context(member));
    const end = data.node.outgoingEdges[0].target as Lists;
    expect(names(end)).toEqual({ out: ['b-c'], in: ['a-b'] });
    expect(end).toEqual(await direct(b, context(member)));
    expect(JSON.stringify(data)).not.toContain(far);
  });

  it('nodeBatch answers the same for the member', async () => {
    const data = await ok(`{ nodeBatch(refs: ["${a}"]) { nodes { outgoingEdges { target { ${LISTS} } } } } }`, context(member));
    expect(data.nodeBatch.nodes[0].outgoingEdges[0].target).toEqual(await direct(b, context(member)));
    expect(JSON.stringify(data)).not.toContain(far);
  });

  it('the far memory\'s owner sees the far edges, exactly as a direct read of b', async () => {
    const data = await ok(`{ node(ref: "${a}") { outgoingEdges { target { ${LISTS} } } } }`, context(alice));
    const end = data.node.outgoingEdges[0].target as Lists;
    expect(names(end)).toEqual({ out: ['b-c', 'b-far'], in: ['a-b', 'far-b'] });
    expect(end).toEqual(await direct(b, context(alice)));
  });
});

describe('#7015 a soft-deleted edge (#6635)', () => {
  it('is not listed on the end node, exactly as a direct read of b', async () => {
    const gone = await edge('b-gone', shared, b, c);
    await db.edge.update({ where: { id: gone }, data: { deletedAt: new Date() } });
    for (const query of [
      `{ node(ref: "${a}") { outgoingEdges { target { ${LISTS} } } } }`,
      `{ nodeBatch(refs: ["${a}"]) { nodes { outgoingEdges { target { ${LISTS} } } } } }`,
    ]) {
      const data = await ok(query, context(owner));
      const end = (data.node ?? data.nodeBatch.nodes[0]).outgoingEdges[0].target as Lists;
      expect(names(end)).toEqual({ out: ['b-c'], in: ['a-b'] });
      expect(end).toEqual(await direct(b, context(owner)));
    }
  });

  it('a live edge to a soft-deleted far node stays listed with that end null, as on a direct read', async () => {
    await db.node.update({ where: { id: c }, data: { deletedAt: new Date() } });
    const data = await ok(`{ node(ref: "${a}") { outgoingEdges { target { ${LISTS} } } } }`, context(owner));
    const end = data.node.outgoingEdges[0].target as Lists;
    expect(end.outgoingEdges).toEqual([expect.objectContaining({ name: 'b-c', target: null })]);
    expect(end).toEqual(await direct(b, context(owner)));
  });
});

describe('#7015 appNodes', () => {
  let app: string;
  beforeEach(async () => {
    app = (await db.app.create({ data: { name: 'Ee7015', urn: 'ee7015:app', organizationId: orgId } })).id;
    await db.appMember.create({ data: { appId: app, userId: participant, role: 'member' } });
    await db.memory.update({ where: { id: shared }, data: { class: 'app', appId: app, visibility: null } as never });
  });

  it.each([['the org owner', () => owner], ['an App participant', () => participant]])('%s: target and source ends answer their lists, equal to the end node\'s own appNodes row', async (_who, who) => {
    const data = await ok(`{ appNodes(appRef: "${app}") { ${LISTS} outgoingEdges { target { ${LISTS} } } incomingEdges { source { ${LISTS} } } } }`, context(who()));
    const rows = data.appNodes as Array<Lists & { outgoingEdges: Array<{ target: Lists }>; incomingEdges: Array<{ source: Lists }> }>;
    const strip = (n: Lists) => ({ id: n.id, outgoingEdges: n.outgoingEdges, incomingEdges: n.incomingEdges });
    const viaTarget = rows.find((x) => x.id === a)!.outgoingEdges[0]!.target;
    const viaSource = rows.find((x) => x.id === c)!.incomingEdges[0]!.source;
    expect(viaTarget.id).toBe(b);
    expect(names(viaTarget)).toEqual({ out: ['b-c'], in: ['a-b'] });
    expect(strip(viaTarget)).toEqual(await lists(b, who()));
    expect(strip(viaSource)).toEqual(await lists(b, who()));
  });

  /** b's own appNodes row, read alone: the direct read on this surface. */
  async function lists(id: string, userId: string): Promise<Lists> {
    const data = await ok(`{ appNodes(appRef: "${app}") { ${LISTS} } }`, context(userId));
    return (data.appNodes as Lists[]).find((x) => x.id === id)!;
  }
});
