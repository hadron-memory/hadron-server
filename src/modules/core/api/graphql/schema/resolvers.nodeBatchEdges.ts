import { GraphQLError } from 'graphql';
import { BATCH_READ_MAX_EDGES } from '../../../lib/batchRead.js';
import { edgeDisplayOrder } from '../../../lib/edgeOrder.js';
import { PUBLIC_KNOWLEDGE_WHERE, readsPublicKnowledgeWithoutUser } from '../../../lib/auth/publicKnowledgeRead.js';
import { getAccessibleMemoryIds, isMemoryReadableCached, loadEdgeEndpointNode, type Context } from './resolvers.helpers.js';
import type { Edge } from '../../../../../generated/prisma/index.js';
import type { InheritedFrom } from '../../../lib/inheritedFrom.js';

type Parent = { id: string; memoryId: string; outgoingEdges?: unknown; incomingEdges?: unknown };
type Budget = { remaining: number; pending: Map<string, Promise<Edge[]>>; tail: Promise<void>; failed: boolean; failure?: unknown };
const budgets = new WeakMap<object, Budget>();
const readableByRequest = new WeakMap<Context, Promise<string[]>>();

function requestReadableMemories(ctx: Context): Promise<string[]> {
  let pending = readableByRequest.get(ctx);
  if (!pending) {
    pending = getAccessibleMemoryIds(ctx);
    readableByRequest.set(ctx, pending);
    pending.catch(() => readableByRequest.delete(ctx));
  }
  return pending;
}

type EndpointIdentity = { id: string; memoryId: string; loc: string; deletedAt: Date | null; role?: string | null; inheritedFrom?: InheritedFrom };
const inheritedEndpoints = new WeakMap<object, Partial<Record<'source' | 'target', { endpoint: EndpointIdentity; via: string }>>>();

export function markBatchInheritedEndpoint(edge: object, side: 'source' | 'target', endpoint: EndpointIdentity, via: string): void {
  const refs = inheritedEndpoints.get(edge) ?? {};
  refs[side] = { endpoint, via };
  inheritedEndpoints.set(edge, refs);
}
export function batchInheritedEndpoint(edge: object, side: 'source' | 'target') {
  return inheritedEndpoints.get(edge)?.[side];
}

export function batchReadEdgeLimit(parent: object): number | undefined {
  return budgets.get(parent)?.remaining;
}

export function batchReadEdgeOverflow(): never {
  throw new GraphQLError(`nodeBatch: more than ${BATCH_READ_MAX_EDGES} selected edges exceeds the edge cap. Read edges in pages with edges(filter, limit, offset).`, {
    extensions: { code: 'BAD_USER_INPUT', limit: 'edges', max: BATCH_READ_MAX_EDGES },
  });
}

export function chargeBatchReadEdges(parent: object, count: number): void {
  const budget = budgets.get(parent);
  if (!budget) return;
  if (count > budget.remaining) batchReadEdgeOverflow();
  budget.remaining -= count;
}

/** One serialized allocation lane per batch, shared by nodes, directions and aliases. */
export function loadBatchReadEdges(parent: Parent, direction: 'out' | 'in', load: (remaining: number) => Promise<Edge[]>): Promise<Edge[]> | undefined {
  const budget = budgets.get(parent);
  if (!budget) return undefined;
  const key = `${direction}:${parent.id}:${parent.memoryId}`;
  let pending = budget.pending.get(key);
  if (!pending) {
    pending = budget.tail.then(async () => {
      if (budget.failed) throw budget.failure;
      try {
        // Only this loader can allocate against the remaining budget until it
        // charges. One extra row detects overflow; queued fields then stop.
        const rows = await load(budget.remaining);
        chargeBatchReadEdges(parent, rows.length);
        return rows;
      } catch (error) {
        budget.failed = true;
        budget.failure = error;
        throw error;
      }
    });
    budget.tail = pending.then(() => undefined, () => undefined);
    budget.pending.set(key, pending);
  }
  return pending;
}

export function markBatchReadNodes(nodes: object[]): void {
  const budget: Budget = { remaining: BATCH_READ_MAX_EDGES, pending: new Map(), tail: Promise.resolve(), failed: false };
  for (const node of nodes) budgets.set(node, budget);
}

/**
 * Memories the read that returned a node admitted beyond the node-content gate (`appNodes`, whose App scope is its own gate).
 * Only an explicit mark widens the list of a node's edges.
 */
const admittedMemories = new WeakMap<object, ReadonlySet<string>>();
export function markAdmittedMemories(nodes: object[], memoryIds: ReadonlySet<string>): void {
  for (const node of nodes) admittedMemories.set(node, memoryIds);
}

/**
 * hadron-server#2946 (cor:dmo:060:03): an edge listed on an `appNodes` row carries the memories that row's read admitted, so its far end
 * resolves where the App scope admitted that memory. The set stays with the edge object: it is never written to the request's read cache,
 * and `edge`, `edges` and `node` list no marked edge.
 */
const edgeAdmitted = new WeakMap<object, ReadonlySet<string>>();
export function edgeAdmittedMemories(edge: object): ReadonlySet<string> | undefined {
  return edgeAdmitted.get(edge);
}
function markEdgesAdmittedBy<T extends object>(parent: object, rows: T[]): T[] {
  const admitted = admittedMemories.get(parent);
  if (admitted) for (const row of rows) edgeAdmitted.set(row, admitted);
  return rows;
}

/**
 * Of `memoryIds`, those whose edges and nodes may be listed: one the reader may read, and for a list on a `parent` node also its own (the read
 * that returned it was gated) or an admitted one. The one predicate of the node lists, `edge` and `edges` (hadron-internal#79).
 */
export async function listableMemories(parent: Parent | null, ctx: Context, memoryIds: Iterable<string>): Promise<Set<string>> {
  const ids = [...new Set(memoryIds)];
  const ok = await Promise.all(ids.map((id) => id === parent?.memoryId || (parent && admittedMemories.get(parent)?.has(id)) || isMemoryReadableCached(ctx, id)));
  return new Set(ids.filter((_id, i) => ok[i]));
}

/** An edge held in one of `ids`, with each of `ends` in one of them. */
export const edgeWithin = (ids: string[], ends: ReadonlyArray<'source' | 'target'>) => ({
  memoryId: { in: ids }, ...Object.fromEntries(ends.map((end) => [end, { memoryId: { in: ids } }])),
});

type UnloadedEdgeRow = Edge & Partial<Record<'source' | 'target', { memoryId: string }>>;
type UnloadedBatch = { ids: Set<string>; result?: Promise<Map<string, UnloadedEdgeRow[]>> };
const unloadedBatches = new WeakMap<Context, Partial<Record<'out' | 'in', UnloadedBatch>>>();

/**
 * hadron-server#7015 — the edge rows of a node that was loaded WITHOUT the relation (the node at an edge's end, `Edge.target` /
 * `Edge.source`), as the direct `node` read loads them: every edge of the node, ordered for display. The far end carries only its
 * `memoryId`, which the list predicate needs; it has no `deletedAt`, so `Edge.target` / `Edge.source` still load and gate the full end
 * node. The ends a request asks for in one tick share one query per direction (an `appNodes` list reaches many).
 */
function loadUnloadedEdgeRows(ctx: Context, parentId: string, direction: 'out' | 'in'): Promise<UnloadedEdgeRow[]> {
  const batches = unloadedBatches.get(ctx) ?? {};
  unloadedBatches.set(ctx, batches);
  let batch = batches[direction];
  if (!batch) {
    const current: UnloadedBatch = { ids: new Set() };
    batch = current;
    batches[direction] = current;
    current.result = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
      if (batches[direction] === current) delete batches[direction];
      const key = direction === 'out' ? 'sourceId' : 'targetId';
      const far = direction === 'out' ? 'target' : 'source';
      const rows = await ctx.db.edge.findMany({
        where: { [key]: { in: [...current.ids] } },
        include: { [far]: { select: { memoryId: true } } },
        orderBy: edgeDisplayOrder(),
      }) as unknown as UnloadedEdgeRow[];
      const byParent = new Map<string, UnloadedEdgeRow[]>();
      for (const row of rows) {
        const id = row[key];
        byParent.set(id, [...(byParent.get(id) ?? []), row]);
      }
      return byParent;
    });
  }
  batch.ids.add(parentId);
  return batch.result!.then((byParent) => byParent.get(parentId) ?? []);
}

/**
 * hadron-internal#74 (cor:api:140:03, cor:acl:010:02) — a node lists an edge when the reader may list both the memory that HOLDS the
 * edge and the memory of its far node ({@link listableMemories}); any other edge is absent, as in MCP. Every read of the two fields comes
 * here, batch or not, but an inherited node's, which `resolveInheritedEdges` answers with the same two questions over
 * its inheritance chain (no admitted set there). Both are asked: a stored `Edge.memoryId` is the source side,
 * and may differ from either end after a move.
 *
 * #6635 (cor:dmo:010:04): an edge whose own row is soft-deleted is never listed, whichever read loaded it. A live edge to a
 * soft-deleted far node still is, with that end null (cor:dmo:060:03).
 */
export async function batchReadEdges(
  parent: Parent,
  ctx: Context,
  direction: 'out' | 'in',
  /** hadron-server#6049: rows read after the caller's own marker read, in place of the rows the parent was loaded with. */
  freshRows?: unknown[],
): Promise<unknown> {
  const field = direction === 'out' ? 'outgoingEdges' : 'incomingEdges';
  const far = direction === 'out' ? 'target' : 'source';
  const where = direction === 'out'
    ? { deletedAt: null, sourceId: parent.id, source: { memoryId: parent.memoryId, deletedAt: null } }
    : { deletedAt: null, targetId: parent.id, target: { memoryId: parent.memoryId, deletedAt: null } };
  const pending = loadBatchReadEdges(parent, direction, async (remaining) => {
    // Per-parent grants remain local; the reader's ordinary reach is shared only
    // within this request. A pure App key can also read a named public memory,
    // which its enumerable accessible set deliberately does not include.
    const ids = [...new Set([...(await requestReadableMemories(ctx)), parent.memoryId, ...(admittedMemories.get(parent) ?? [])])];
    const publicKnowledge = readsPublicKnowledgeWithoutUser(ctx);
    const memoryMatch = publicKnowledge
      ? { OR: [{ id: { in: ids } }, PUBLIC_KNOWLEDGE_WHERE] }
      : { id: { in: ids } };
    return markEdgesAdmittedBy(parent, await ctx.db.edge.findMany({
      where: { AND: [where, ...(publicKnowledge ? [{ memory: memoryMatch }, { [far]: { memory: memoryMatch } }] : [edgeWithin(ids, [far])])] },
      // #2967 — order before the take, so the overflow probe sees the same edges in the same order
      // as the single `node` read (cor:api:040:01 parity).
      orderBy: edgeDisplayOrder(),
      take: remaining + 1,
    }));
  });
  if (pending) return pending;
  // #7015: a node loaded without this relation (an edge's end) reads it now, as the direct read would have loaded it; never `undefined`.
  const loaded = (freshRows ?? parent[field] ?? await loadUnloadedEdgeRows(ctx, parent.id, direction)) as Array<Edge & Partial<Record<'source' | 'target', { memoryId?: string } | null>>>;
  if (!loaded.length) return loaded;
  const rows = loaded.filter((e) => !e.deletedAt);
  const farIds = await Promise.all(rows.map(async (e) =>
    e[far]?.memoryId ?? (await loadEdgeEndpointNode(ctx, direction === 'out' ? e.targetId : e.sourceId, true) as { memoryId: string } | null)?.memoryId ?? null));
  const ids = await listableMemories(parent, ctx, [...rows.map((e) => e.memoryId), ...farIds.filter((id) => id !== null)]);
  return markEdgesAdmittedBy(parent, rows.filter((e, i) => ids.has(e.memoryId) && farIds[i] !== null && ids.has(farIds[i])));
}
