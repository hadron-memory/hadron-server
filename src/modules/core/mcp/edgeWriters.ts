/**
 * Edge writers for the MCP tools (hadron-server#46, seam A).
 *
 * Moved out of src/mcp/server.ts unchanged: edge-reference resolution (`resolveEdgeRefs`), the single-edge writer
 * (`addEdge`) and the outgoing-edge replacement (`replaceOutgoingEdges`), the in-transaction lockers and writers they
 * share with the node tools, the write-time error classes those transactions throw, and the edge update read-back
 * (`describeEdgeUpdate`). server.ts imports and re-exports what it used to export; this module never imports ./server.js.
 */
import { GraphQLError } from 'graphql';
import { assertEdgeSourceWritersById, roleWriterRefusalText } from '../lib/nodeRoleWriters.js';
import { generateId } from '../../../shared/lib/id.js';
import { recordNodeWrite } from '../../analytics/lib/usageRecorder.js';
import { assertFullyQualifiedUrn, splitNodeUrn, UrnNotQualifiedError } from '../lib/urn.js';
import { validateLoc, InvalidLocError } from '../lib/validateLoc.js';
import { deriveEdgeLoc, isAuthoredLoc, normalizeAuthoredEdgeLoc } from '../lib/edgeLoc.js';
import { validateLocOrThrow } from '../lib/validateLocOrThrow.js';
import { liveEdgeEndpointSet, lockEdgeEndpointMemories, lockLiveEdgeEndpoints } from '../lib/edgeEndpointLock.js';
import { db } from '../../../shared/integrations/db/client.js';
import { mirrorEdgeSourceAfterCommit } from '../../../tools/gh/integrations/github/mirrorEdgeSource.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { findUnstorableText, unstorableTextMessage } from '../../../shared/lib/unstorableTextInput.js';
import { canReadMemory, canWriteToMemory, EXPLICIT_REF, explainWriteRefusal, getAccessibleMemoryIds } from './access-control.js';
import { NodeNotFoundError } from '../../../shared/lib/entityRef/errors.js';
import { isId } from '../../../shared/lib/entityRef/shape.js';
import { assertIncludesWritable, syncDerivedIncludesEdges } from '../lib/includes/writeIncludes.js';
import { nodeFragmentRefusal } from '../lib/splitNodeUrnTolerant.js';
import { Prisma } from '../../../generated/prisma/index.js';
import { refusalText } from '../../../shared/lib/refEcho.js';
import { resolveNodeRefForAuth, nodeUrn, edgeUrn, resolveVisibleMemoryByUrn, isMemoryHiddenFrom } from './urnResolution.js';

/** A single resolved edge ready to be written to the database (spec 037). */
export type ResolvedEdge = {
  targetNodeId: string;
  /** Target node's loc — used to derive the edge loc when none is authored. */
  targetLoc: string;
  /** Target memory participates in the Channel-reuse lock set. */
  targetMemoryId: string;
  name: string | null;
  /** Author-supplied loc, or null to derive from endpoints + name at write. */
  loc: string | null;
  description: string | null;
  isRunnable: boolean | null;
};

/**
 * Resolve every edge `targetId` through `resolveNodeRef` (spec 007)
 * so all four supported reference shapes — bare ID, full `urn:node:`
 * URN, memory-prefixed loc, and short loc within `sourceMemoryId` —
 * work uniformly.
 *
 * Pure read; writes nothing. Returns the resolved edges on success,
 * or `{ error: <user-facing string> }` when any ref doesn't resolve or an
 * authored loc is invalid (#4813: whitespace-only or padded locs are refused
 * with the GraphQL door's own `validateLocOrThrow` message, so both doors
 * refuse byte-identically before any write).
 * Callers run this BEFORE mutating the source node, so an unresolvable
 * target or an invalid loc aborts the mutation cleanly without committing
 * the source upsert/update.
 *
 * Issue #107: prior inline logic in hadron_create_node / hadron_update_node used a
 * `targetId.includes(':')` heuristic plus `findFirst({loc})` (no
 * memory scope), which silently no-op'd memory-prefixed/URN forms and
 * FK-errored on single-segment short locs.
 *
 * Security (#755): target-memory read access is checked with `canReadMemory`,
 * exactly as the single-edge `addEdge` path does. `resolveNodeRef` is a pure
 * DB lookup with no auth context, so without this gate `hadron_create_node` /
 * `hadron_update_node` could point an edge at a node in a memory the caller
 * cannot read — both a foreign-memory existence oracle and, once the edge is
 * hydrated through `Edge.target`, a cross-tenant content read. The
 * unauthorized-target branch reuses the genuine-miss wording to keep that
 * channel closed.
 */
export async function resolveEdgeRefs(
  edges: Array<{
    targetId: string;
    name?: string | null;
    loc?: string | null;
    description?: string | null;
    isRunnable?: boolean | null;
  }>,
  sourceMemoryId: string,
  auth: AuthContext,
): Promise<{ resolved: ResolvedEdge[] } | { error: string }> {
  const resolved: ResolvedEdge[] = [];
  for (const edge of edges) {
    // #4813: the same coercion + validation the GraphQL inline-edge door applies, in the same
    // order (loc validated before target resolution). A whitespace-only or padded loc ('  ',
    // ' a', 'a ') is REFUSED here with the GraphQL door's own message text, BEFORE any write —
    // previously this path stored all three as AUTHORED locs (the standalone hadron_create_edge
    // already validated; the inline path did not). '' is no authored loc, it derives (#4738).
    const loc = normalizeAuthoredEdgeLoc(edge.loc);
    if (loc !== null) {
      try {
        validateLocOrThrow(loc, 'loc');
      } catch (e) {
        if (e instanceof GraphQLError && e.extensions.code === 'BAD_USER_INPUT') return { error: e.message };
        throw e;
      }
    }
    try {
      const { id: targetNodeId } = await resolveNodeRefForAuth(edge.targetId, auth, sourceMemoryId);
      // Fetch the target's loc so the edge loc can be derived at write time.
      const tgt = await db.node.findUnique({
        where: { id: targetNodeId },
        select: { loc: true, memoryId: true },
      });
      if (!tgt || !(await canReadMemory(db, auth, tgt.memoryId, EXPLICIT_REF))) {
        return { error: 'Edge target not found' };
      }
      resolved.push({
        targetNodeId,
        targetLoc: tgt.loc,
        targetMemoryId: tgt.memoryId,
        name: edge.name ?? null,
        loc, // #4738/#4813: '' is no authored loc, it derives
        description: edge.description ?? null,
        isRunnable: edge.isRunnable ?? null,
      });
    } catch (err) {
      if (err instanceof NodeNotFoundError) {
        return { error: 'Edge target not found' };
      }
      throw err;
    }
  }
  return { resolved };
}

/**
 * Add a single outgoing edge from `sourceUrn` to `targetUrn`, non-
 * destructively (other edges on the source are left alone) and
 * idempotently (re-running the same edge at the same loc is a no-op;
 * an occupied loc with different endpoints or payload is refused). Backs the
 * `hadron_create_edge` MCP tool — extracted so the auth-gated flow (resolve
 * source → check write → resolve target → check read → insert/verify) is
 * directly testable without wiring a full MCP transport handshake.
 *
 * Returns either a `{ urn }`-shaped success carrying the canonical
 * URNs of both endpoints (useful for cross-memory edges where the
 * target's memory differs from the source's), or a `{ error }`-shaped
 * miss with a caller-facing message. Errors use the same wording the
 * tool surface emits, so the helper IS the contract for the MCP
 * response text.
 *
 * Security: target-memory read access is checked explicitly with
 * `canReadMemory` — `resolveNodeRef` is a pure DB lookup with no
 * auth context, so without this gate a caller could probe foreign-
 * memory node existence via the `Edge target not found` vs success
 * distinction. The unauthorized-target branch returns the same
 * `Edge target not found` wording as the genuine miss to keep the
 * channel closed.
 */
export type AddEdgeResult =
  | { error: string }
  | { sourceUrn: string; targetUrn: string; edgeUrn: string; name: string | null; loc: string };

export async function addEdge(args: {
  sourceUrn: string;
  targetUrn: string;
  name?: string | null;
  loc?: string | null;
  description?: string | null;
  isRunnable?: boolean | null;
  auth: AuthContext;
}): Promise<AddEdgeResult> {
  const {
    sourceUrn: rawSource,
    targetUrn: rawTarget,
    name = null,
    loc: authoredLoc = null,
    description = null,
    isRunnable = null,
    auth,
  } = args;

  // #322: the source may be an ID-shape PK *or* a fully-qualified URN.
  // PKs are immutable across move/rename, so referencing the source by id
  // survives a URN change (the incident in #322); a URN is the fallback.
  // A URN must be fully qualified (we recover the memory from it for the
  // write check); a bare PK is unambiguous, needs no qualification, and
  // can't reintroduce the spec-022 silent-routing hazard (that only
  // applies to context-relative locs, never to a PK lookup). The target
  // likewise accepts a PK or a fully-qualified URN — the gate below
  // enforces qualification for any non-ID target (no short-loc dispatch).
  try {
    if (!isId(rawTarget)) {
      assertFullyQualifiedUrn(rawTarget, 'node');
    }
  } catch (e) {
    if (e instanceof UrnNotQualifiedError) return { error: `Target: ${refusalText(e)}` };
    throw e;
  }

  // Resolve source strictly — hadron_create_edge never auto-creates the
  // source (use hadron_create_node for that). Both branches yield the
  // node's id + loc + memoryId; downstream is identifier-agnostic.
  let sourceNode: { id: string; loc: string; memoryId: string };
  if (isId(rawSource)) {
    const found = await db.node.findUnique({
      where: { id: rawSource },
      select: { id: true, loc: true, memoryId: true, deletedAt: true },
    });
    // #1316: a node in a memory hidden from this caller answers as a missing one.
    if (!found || found.deletedAt || (await isMemoryHiddenFrom(auth, found.memoryId, 'write'))) {
      return { error: 'Source node not found.' };
    }
    sourceNode = { id: found.id, loc: found.loc, memoryId: found.memoryId };
  } else {
    try {
      assertFullyQualifiedUrn(rawSource, 'node');
    } catch (e) {
      if (e instanceof UrnNotQualifiedError) return { error: `Source: ${refusalText(e)}` };
      throw e;
    }
    const { memoryUrn: sourceMemoryUrn, loc: sourceLoc, fragment: sourceFrag } =
      splitNodeUrn(rawSource);
    // An edge is drawn between NODES: a fragment source would silently anchor
    // it to the parent and bake that into a derived edge loc.
    const sourceFragRefusal = nodeFragmentRefusal(rawSource, sourceFrag);
    if (sourceFragRefusal) return { error: `Source: ${sourceFragRefusal}` };
    // #1316: hidden from this caller ⇒ the missing branch, BEFORE the node
    // lookup — otherwise a missing loc answers "Source node not found" and so
    // confirms the memory exists.
    const sourceMem = await resolveVisibleMemoryByUrn(auth, sourceMemoryUrn, 'write');
    if (!sourceMem) {
      return { error: 'Source memory not found.' };
    }
    const found = await db.node.findUnique({
      where: { loc_memoryId: { loc: sourceLoc, memoryId: sourceMem.id } },
      select: { id: true, loc: true, memoryId: true, deletedAt: true },
    });
    if (!found || found.deletedAt) {
      return { error: 'Source node not found.' };
    }
    sourceNode = { id: found.id, loc: found.loc, memoryId: found.memoryId };
  }

  if (!(await canWriteToMemory(db, auth, sourceNode.memoryId, EXPLICIT_REF))) {
    return { error: `Write access denied for source memory.${await explainWriteRefusal(db, auth, sourceNode.memoryId)}` };
  }

  let targetNodeId: string;
  try {
    ({ id: targetNodeId } = await resolveNodeRefForAuth(rawTarget, auth, sourceNode.memoryId));
  } catch (e) {
    if (e instanceof NodeNotFoundError) {
      return { error: 'Edge target not found' };
    }
    throw e;
  }

  // Fetch the target's memory + loc once; reused for the
  // canReadMemory gate AND the success-message URN rendering.
  const target = await db.node.findUnique({
    where: { id: targetNodeId },
    select: { loc: true, memoryId: true },
  });
  if (!target || !(await canReadMemory(db, auth, target.memoryId, EXPLICIT_REF))) {
    return { error: 'Edge target not found' };
  }

  // Spec 037: the edge's identity is its loc within the source memory.
  // Author-supplied loc is validated; otherwise derive it deterministically
  // so re-running with the same endpoints + name stays idempotent.
  // #4106: caller text Postgres would reject (NUL, lone surrogate) is refused typed, after the gates above and before
  // the loc derives from `name`; `loc` itself is validated just below.
  const unstorable = findUnstorableText({ name, loc: authoredLoc, description });
  if (unstorable) return { error: `[bad_user_input] ${unstorableTextMessage(unstorable)}` };
  const edgeLoc =
    authoredLoc != null && authoredLoc !== '' ? authoredLoc : deriveEdgeLoc(sourceNode.loc, name, target.loc);
  try {
    validateLoc(edgeLoc);
  } catch (e) {
    if (e instanceof InvalidLocError) return { error: `Invalid edge loc: ${e.message}` };
    throw e;
  }

  const writeError = await db.$transaction(async (tx): Promise<string | null> => {
    const locked = await lockLiveEdgeEndpoints(
      tx,
      sourceNode,
      { id: targetNodeId, loc: target.loc, memoryId: target.memoryId },
    );
    if (!locked.source) return 'Source node not found.';
    if (!locked.target) return 'Edge target not found';

    // Ownership may transfer after preflight while this transaction waits on
    // the endpoint keys. Fence both Memories through the insert, then rerun
    // the same source-write and target-read gates on the transaction client.
    for (const memoryId of [...new Set([sourceNode.memoryId, target.memoryId])].sort()) {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR SHARE`;
    }
    if (!(await canReadMemory(tx as typeof db, auth, sourceNode.memoryId, EXPLICIT_REF))) {
      return 'Source node not found.';
    }
    if (!(await canWriteToMemory(tx as typeof db, auth, sourceNode.memoryId, EXPLICIT_REF))) {
      return `Write access denied for source memory.${await explainWriteRefusal(tx as typeof db, auth, sourceNode.memoryId)}`;
    }
    if (!(await canReadMemory(tx as typeof db, auth, target.memoryId, EXPLICIT_REF))) {
      return 'Edge target not found';
    }
    // Writer level of the source node, on the locked source.
    try {
      await assertEdgeSourceWritersById(tx, auth, locked.source.id);
    } catch (e) {
      const text = roleWriterRefusalText(e);
      if (text) return text;
      throw e;
    }

    // ON CONFLICT DO NOTHING is race-safe for simultaneous first creates.
    // A skipped insert proves only that the ADDRESS exists, not that the
    // requested relation was saved (#1469). Verify the occupying row before
    // issuing a success receipt; a tombstone cannot satisfy the request.
    const { count } = await tx.edge.createMany({
      data: [{
        id: generateId(),
        memoryId: locked.source.memoryId,
        sourceId: locked.source.id,
        targetId: locked.target.id,
        loc: edgeLoc,
        // #2947: authored iff the caller supplied the loc (even one equal to the derivation).
        locAuthored: isAuthoredLoc(authoredLoc),
        name,
        description,
        isRunnable,
        createdBy: auth.clientId ?? null,
      }],
      skipDuplicates: true,
    });
    if (count === 0) {
      const occupant = await tx.edge.findUnique({
        where: { loc_memoryId: { loc: edgeLoc, memoryId: locked.source.memoryId } },
      });
      // condition/priority/data are not accepted by this MCP tool, so a new
      // edge gets the database defaults. An existing edge with different
      // behavior is not an idempotent replay, even if its endpoints match.
      if (!occupant || occupant.deletedAt || occupant.sourceId !== locked.source.id ||
          occupant.targetId !== locked.target.id || occupant.name !== name ||
          occupant.description !== description || occupant.isRunnable !== isRunnable ||
          occupant.condition !== null || occupant.priority !== 0 || occupant.data !== null) {
        return `[edge_loc_conflict] Edge loc "${edgeLoc}" is occupied; choose another loc.`;
      }
    }
    return null;
  });
  if (writeError) return { error: writeError };

  // #1061 — an edge write is a graph write, attributed to the SOURCE node (the
  // edge lives in the source's memory and UsageEvent has no edge dimension —
  // same rule as the GraphQL createEdge). This helper also backs the edge set
  // hadron_update_node replaces, but that path already records its own write on
  // the node, so it is called only from hadron_create_edge.
  recordNodeWrite(db, sourceNode, auth);
  await mirrorEdgeSourceAfterCommit(db, sourceNode, auth.clientId);

  const savedSourceUrn = await nodeUrn(sourceNode.loc, sourceNode.memoryId);
  const savedTargetUrn = await nodeUrn(target.loc, target.memoryId);
  const savedEdgeUrn = await edgeUrn(edgeLoc, sourceNode.memoryId);
  return { sourceUrn: savedSourceUrn, targetUrn: savedTargetUrn, edgeUrn: savedEdgeUrn, name, loc: edgeLoc };
}

/**
 * Replace the outgoing edges of `sourceNodeId` with `resolved`, in a
 * single `$transaction` so we never observe a state where the
 * existing edges are gone but the new ones are missing.
 *
 * Caller must have already validated targets via `resolveEdgeRefs`. The
 * endpoint snapshots are revalidated under the Channel-reuse memory keys
 * before replacement. Each row gets an explicit
 * UUIDv7 from `generateId()` because the Prisma client extension at
 * `src/shared/integrations/db/client.ts` only auto-injects IDs on `create`
 * and `upsert`, not on `createMany`.
 */
export async function replaceOutgoingEdges(args: {
  sourceNodeId: string;
  sourceLoc: string;
  sourceMemoryId: string;
  resolved: ResolvedEdge[];
  createdBy: string | null;
}): Promise<string | null> {
  try {
    return await db.$transaction(async (tx) => {
      await lockOutgoingEdgeMemories(tx, args.sourceMemoryId, args.resolved);
      return replaceOutgoingEdgesInTransaction(tx, args);
    });
  } catch (e) {
    if (e instanceof EdgeLocConflictError) return e.message;
    throw e;
  }
}

export class InlineEdgeEndpointError extends Error {}
export class EdgeLocConflictError extends Error {}
/** The target moved, was deleted or changed memory while this write waited for its row lock (PR #1339 review). */
export class NodeMovedDuringWriteError extends Error {}
export class MemoryEncryptionChangedDuringWriteError extends Error {}
export class MemoryWriteAccessChangedDuringWriteError extends Error {}
/** #3052: the move's source stopped being readable between the preflight and the deciding transaction. */
export class MoveSourceBeyondReadError extends Error {}

export async function assertLockedMemoryWriteAccess(
  tx: Prisma.TransactionClient,
  auth: AuthContext,
  memoryId: string,
): Promise<void> {
  if (!(await canWriteToMemory(tx as typeof db, auth, memoryId, EXPLICIT_REF))) {
    throw new MemoryWriteAccessChangedDuringWriteError(
      '[node_write_conflict] Memory write access changed while this write waited — re-read and retry.',
    );
  }
}

/** Serialize the memory's encryption and write authority with a prepared node write. */
export async function assertMemoryEncryptionStateForWrite(
  tx: Prisma.TransactionClient,
  memoryId: string,
  expectedEncrypted: boolean,
  auth: AuthContext,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "memories" WHERE "id" = ${memoryId} FOR SHARE`;
  const current = await tx.memory.findUniqueOrThrow({
    where: { id: memoryId }, select: { isEncrypted: true },
  });
  if (current.isEncrypted !== expectedEncrypted) {
    throw new MemoryEncryptionChangedDuringWriteError(
      '[node_write_conflict] Memory encryption changed while this write waited — re-read and retry.',
    );
  }
  // A transfer may have committed after the preflight gate. Re-read through
  // the transaction client while the Memory row is held, then keep that lock
  // through commit so the destination tenant cannot inherit a late write.
  await assertLockedMemoryWriteAccess(tx, auth, memoryId);
}

export async function lockOutgoingEdgeMemories(
  tx: Prisma.TransactionClient,
  sourceMemoryId: string,
  resolved: readonly ResolvedEdge[],
): Promise<void> {
  await lockEdgeEndpointMemories(tx, [
    sourceMemoryId,
    ...resolved.map((edge) => edge.targetMemoryId),
  ]);
}

/**
 * #2040 — include tags: refuse a bad one and sync the derived INCLUDE edges, in
 * the writer's own transaction on the plaintext it holds, so a refusal rolls
 * back the content, revision and edges together.
 */
export async function applyIncludesInTransaction(
  tx: Prisma.TransactionClient,
  node: { id: string; loc: string; memoryId: string },
  plaintextContent: string | null,
  auth: AuthContext,
  storedPlaintext: string | null,
): Promise<void> {
  // #2041 S2b — `storedPlaintext` is the node's plaintext from the row this
  // write locked and revalidated, before its update (null for a create).
  const readable = plaintextContent?.includes('{{>') ? await getAccessibleMemoryIds(db, auth) : null;
  const stored = { storedPlaintext };
  const tags = await assertIncludesWritable(tx, node, plaintextContent, readable, undefined, stored);
  await syncDerivedIncludesEdges(tx, node, tags, readable, stored);
}

export async function replaceOutgoingEdgesInTransaction(
  tx: Prisma.TransactionClient,
  args: {
    sourceNodeId: string;
    sourceLoc: string;
    sourceMemoryId: string;
    resolved: ResolvedEdge[];
    createdBy: string | null;
  },
): Promise<string | null> {
  const source = {
    id: args.sourceNodeId,
    loc: args.sourceLoc,
    memoryId: args.sourceMemoryId,
  };
  const targets = args.resolved.map((edge) => ({
    id: edge.targetNodeId,
    loc: edge.targetLoc,
    memoryId: edge.targetMemoryId,
  }));
  const live = await liveEdgeEndpointSet(tx, [source, ...targets]);
  if (!live.has(source.id)) return 'Source node not found.';
  const missing = args.resolved.find((edge) => !live.has(edge.targetNodeId));
  if (missing) return 'Edge target not found';

  // Derived INCLUDE edges (#2040) belong to the content writer.
  await tx.edge.deleteMany({ where: { sourceId: args.sourceNodeId, governedKind: null } });
  await tx.pendingEdge.deleteMany({ where: { sourceId: args.sourceNodeId } });
  if (args.resolved.length > 0) {
    const { count } = await tx.edge.createMany({
      data: args.resolved.map((e) => ({
        id: generateId(),
        memoryId: args.sourceMemoryId,
        sourceId: args.sourceNodeId,
        targetId: e.targetNodeId,
        loc: e.loc ?? deriveEdgeLoc(args.sourceLoc, e.name, e.targetLoc),
        locAuthored: isAuthoredLoc(e.loc), // #2947
        name: e.name,
        description: e.description,
        isRunnable: e.isRunnable,
        createdBy: args.createdBy,
      })),
      skipDuplicates: true,
    });
    // createMany's skipped rows may belong to another source or be duplicate
    // locs in this request. Abort the enclosing node+edge transaction so the
    // old outgoing set and any node edit remain intact.
    if (count !== args.resolved.length) {
      throw new EdgeLocConflictError('[edge_loc_conflict] An edge loc is already occupied; choose unique edge locs.');
    }
  }
  return null;
}

/**
 * #860: ADD outgoing edges to `sourceNodeId` without touching any other edge, in the caller's transaction. Each item is
 * exactly what the replace path writes per edge (same locs, same authored flag), and re-adding an edge that already
 * exists is the idempotent case `addEdge` documents: the occupant of the loc must be the same live edge (same source,
 * target and fields) to count as `unchanged`; any other occupant is an `edge_loc_conflict` and aborts the whole call.
 * Caller has already validated targets via `resolveEdgeRefs`.
 */
export async function addOutgoingEdgesInTransaction(
  tx: Prisma.TransactionClient,
  args: { sourceNodeId: string; sourceLoc: string; sourceMemoryId: string; resolved: ResolvedEdge[]; createdBy: string | null },
): Promise<{ error: string } | { added: number; unchanged: number }> {
  const source = { id: args.sourceNodeId, loc: args.sourceLoc, memoryId: args.sourceMemoryId };
  const targets = args.resolved.map((edge) => ({ id: edge.targetNodeId, loc: edge.targetLoc, memoryId: edge.targetMemoryId }));
  const live = await liveEdgeEndpointSet(tx, [source, ...targets]);
  if (!live.has(source.id)) return { error: 'Source node not found.' };
  const missing = args.resolved.find((edge) => !live.has(edge.targetNodeId));
  if (missing) return { error: 'Edge target not found' };
  let added = 0;
  let unchanged = 0;
  for (const e of args.resolved) {
    const loc = e.loc ?? deriveEdgeLoc(args.sourceLoc, e.name, e.targetLoc);
    const { count } = await tx.edge.createMany({
      data: [{
        id: generateId(),
        memoryId: args.sourceMemoryId,
        sourceId: args.sourceNodeId,
        targetId: e.targetNodeId,
        loc,
        locAuthored: isAuthoredLoc(e.loc), // #2947
        name: e.name,
        description: e.description,
        isRunnable: e.isRunnable,
        createdBy: args.createdBy,
      }],
      skipDuplicates: true,
    });
    if (count === 1) { added += 1; continue; }
    const occupant = await tx.edge.findUnique({ where: { loc_memoryId: { loc, memoryId: args.sourceMemoryId } } });
    if (!occupant || occupant.deletedAt || occupant.sourceId !== args.sourceNodeId || occupant.targetId !== e.targetNodeId ||
        occupant.name !== e.name || occupant.description !== e.description || occupant.isRunnable !== e.isRunnable ||
        occupant.condition !== null || occupant.priority !== 0 || occupant.data !== null) {
      throw new EdgeLocConflictError('[edge_loc_conflict] An edge loc is already occupied; choose unique edge locs.');
    }
    unchanged += 1;
  }
  return { added, unchanged };
}

// ---------------------------------------------------------------------------
// MCP Server factory — one McpServer per transport session
// ---------------------------------------------------------------------------



/** The stored fields an edge-update receipt reports. */
export interface EdgeUpdateReadback {
  loc: string;
  name: string | null;
  description?: string | null;
  isRunnable?: boolean | null;
  priority?: number | null;
  condition?: unknown;
  data?: unknown;
}

export const clip = (text: string, max = 80): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * #1057 — describe what an edge update changed: one entry per field the
 * caller PASSED (undefined means left alone), each showing the value the
 * store now holds. Structured fields report set or cleared rather than
 * their contents.
 */
export function describeEdgeUpdate(
  passed: { name?: unknown; loc?: unknown; description?: unknown; isRunnable?: unknown; priority?: unknown; condition?: unknown; data?: unknown },
  e: EdgeUpdateReadback,
): string {
  const parts: string[] = [];
  const text = (field: string, value: string | null | undefined) =>
    parts.push(value == null ? `${field} cleared` : `${field} → "${clip(value)}"`);
  if (passed.name !== undefined) text('name', e.name);
  if (passed.loc !== undefined) text('loc', e.loc);
  if (passed.description !== undefined) text('description', e.description);
  if (passed.isRunnable !== undefined) parts.push(`isRunnable → ${e.isRunnable ?? false}`);
  if (passed.priority !== undefined) parts.push(`priority → ${e.priority ?? 'unset'}`);
  if (passed.condition !== undefined) parts.push(e.condition == null ? 'condition cleared' : 'condition set');
  if (passed.data !== undefined) parts.push(e.data == null ? 'data cleared' : 'data set');
  return parts.length ? parts.join('; ') : 'no fields were passed, so nothing changed';
}
