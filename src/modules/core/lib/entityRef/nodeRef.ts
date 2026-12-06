/**
 * resolveNodeRef — convert an inbound node reference string to a
 * definite node ID. See `memoryRef.ts` for the broader convention.
 *
 * Spec: 007-entity-id-or-urn (extension to nodes for spec 005 graph
 * traversal callers — primarily edges), amended by spec 022 (URN
 * qualification at the API boundary).
 *
 * Accepted forms:
 *   - `<id>`                                    bare ID (cuid or 32-hex)
 *   - `urn:node:<memory-urn>:<loc>`             prefixed full URN
 *   - `<memory-urn>:<loc>`                      bare full URN (e.g.
 *                                                 `acme.com:mmdata:services:db-model-helper`)
 *   - `<loc>`                                   short loc — resolved
 *                                                 within `contextMemoryId`
 *
 * `contextMemoryId` is the memory the caller "is in" — typically the
 * source node's memory when resolving an outgoing edge target. Short
 * locs resolve relative to it; full URNs resolve against the memory
 * named in the URN (which may differ from the context memory — that
 * supports cross-memory edges).
 *
 * **API-boundary discipline (spec 022 FR-007a)**: GraphQL resolvers,
 * MCP tool handlers, and `hadron-client` SDK call sites MUST NOT pass
 * `contextMemoryId` — doing so would re-introduce the silent-routing
 * bug spec 022 closed (an API-boundary caller passing
 * `session.activeMemoryUrn` here would let a relative-form node URN
 * dispatch to the active memory). The bare-loc-within-context branch
 * is preserved ONLY for internal callers (graph traversal already
 * operating inside a known memory). When `contextMemoryId` is omitted,
 * the URN-input branch enforces `assertFullyQualifiedUrn` and the
 * bare-loc branch is unreachable.
 *
 * Throws `NodeNotFoundError` for any unresolvable ref. Throws
 * `UrnNotQualifiedError` when a non-ID, non-context-relative input
 * lacks the org+memory+loc shape. Soft-deleted nodes are treated as
 * not-existing — including a node still inside a soft-deleted memory. A
 * deleted historical memory may translate an old prefix to a NODE alias
 * whose target is live in another memory; only the target's liveness matters
 * there. Pass `{ includeDeleted: true }` to ignore soft-delete state along
 * the direct resolution path (the target node AND the memory that locates it),
 * matching `memoryRef`'s opt-in (e.g. a `deleteNode` re-delete for idempotency).
 *
 * Why this lives next to `memoryRef.ts` and friends: spec 007's
 * resolution-helpers contract is the single place callers go to turn
 * an inbound entity-ref string into a definite ID. This adds nodes to
 * that contract so edge-target resolution gets the same uniform shape
 * the memory/agent/app refs already have, instead of each caller (the
 * upsertNode resolver, MCP shims) inventing its own one-off lookup.
 */

import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { isId as isIdFunc } from '../../../../shared/lib/entityRef/shape.js';
import { parseUrnInput, assertFullyQualifiedUrn, normalizeUrnForLookup, UrnNotQualifiedError } from '../../../../shared/lib/urn.js';
import { refHasUnstorableChars } from '../../../../shared/lib/entityRef/refNamesNothing.js';
import { findLiveUrnAliasTargets } from '../urnAlias.js';
import { AmbiguousLegacyUrnError, NodeNotFoundError } from '../../../../shared/lib/entityRef/errors.js';

/**
 * Internal read view for a move plan (#3424): prospective addresses/aliases,
 * not authority. The ordinary resolver still decides grammar, precedence,
 * historical prefixes and ambiguity, and re-queries current row liveness.
 * Never populated from API arguments.
 */
export interface NodeRefProjection {
  nodes: ReadonlyMap<string, { memoryId: string; loc: string }>;
  aliases: ReadonlyMap<string, readonly string[]>;
}

/**
 * Resolve a node's old composed address after the live memory/loc lookup
 * missed. Alias rows carry no authority: re-query current node and memory
 * liveness, then leave caller-specific content access to the caller's gate.
 */
async function findMovedNodes(
  db: Pick<PrismaClient, 'node' | 'urnAlias'>,
  bareUrns: readonly string[],
  includeDeleted = false,
  projection?: NodeRefProjection,
): Promise<Array<{ id: string; memoryId: string }>> {
  const live = new Map<string, { id: string; memoryId: string }>();
  for (const bareUrn of new Set(bareUrns)) {
    const findLive = (ids: string[]) => db.node.findMany({
      where: {
        id: { in: ids },
        ...(includeDeleted ? {} : { deletedAt: null, memory: { deletedAt: null } }),
      },
      select: { id: true, memoryId: true },
    });
    const rows = await findLiveUrnAliasTargets(db, 'NODE', bareUrn, findLive, { all: true });
    const plannedIds = projection?.aliases.get(normalizeUrnForLookup(bareUrn));
    if (plannedIds?.length) rows.push(...await findLive([...plannedIds]));
    for (const row of rows) live.set(row.id, {
      ...row, memoryId: projection?.nodes.get(row.id)?.memoryId ?? row.memoryId,
    });
  }
  return [...live.values()];
}

/** Find historical prefix holders, including deleted ones that may translate a moved NODE alias. */
async function findHistoricalMemories(
  db: Pick<PrismaClient, 'memory' | 'urnAlias'>,
  urns: readonly string[],
): Promise<Array<{ id: string; urn: string; deletedAt: Date | null }>> {
  for (const urn of urns) {
    const rows = await findLiveUrnAliasTargets(db, 'MEMORY', urn, (ids) =>
      db.memory.findMany({
        where: { id: { in: ids } },
        select: { id: true, urn: true, deletedAt: true },
      }),
      { all: true },
    );
    if (rows.length) return rows;
  }
  return [];
}

/**
 * An ambiguous lookup is a visible refusal only if this caller can read at
 * least one current claimant. The resolver itself has no principal or gate;
 * every transport must apply its own node-content read predicate before
 * exposing the ambiguity (cor:urn:030:02, cor:api:140:03).
 */
export async function isConcealedNodeRefAmbiguity(
  db: Pick<PrismaClient, 'node'>,
  error: unknown,
  canReadMemoryId: (memoryId: string) => Promise<boolean>,
): Promise<boolean> {
  if (!(error instanceof AmbiguousLegacyUrnError) || !error.candidateNodeIds) return false;
  const claimants = await db.node.findMany({
    where: {
      id: { in: [...error.candidateNodeIds] }, deletedAt: null,
      memory: { deletedAt: null },
    },
    select: { memoryId: true },
  });
  for (const memoryId of new Set(claimants.map((n) => n.memoryId))) {
    if (await canReadMemoryId(memoryId)) return false;
  }
  return true;
}

export async function resolveNodeRef(
  db: Pick<PrismaClient, 'node' | 'memory' | 'urnAlias'>,
  ref: string,
  contextMemoryId?: string,
  options?: { includeDeleted?: boolean; projection?: NodeRefProjection },
): Promise<{ id: string }> {
  // #4971 (follow-up of #4893/#4948): a NUL or lone surrogate names no stored node, and Postgres rejects it as a
  // query parameter, so it would surface as a driver fault on every door that narrowed its catch. Reject it
  // before any lookup, as the App, Agent, Memory, Org and User resolvers do.
  if (refHasUnstorableChars(ref)) throw new UrnNotQualifiedError(ref, undefined, 'node');
  // Apply the prospective address view only at the data lookup seam; keep
  // every normal reference-resolution branch and its alias rules below.
  const projection = options?.projection;
  const projectedAddresses = new Map(
    [...(projection?.nodes ?? [])].map(([id, n]) => [`${n.memoryId}\0${n.loc}`, id]),
  );
  const nodeAt = async (memoryId: string, loc: string) => {
    const projectedId = projectedAddresses.get(`${memoryId}\0${loc}`);
    if (projectedId) return db.node.findFirst({
      where: { id: projectedId, ...(options?.includeDeleted ? {} : { deletedAt: null }) },
      select: { id: true, deletedAt: true },
    });
    const node = await db.node.findUnique({
      where: { loc_memoryId: { loc, memoryId } }, select: { id: true, deletedAt: true },
    });
    return node && projection?.nodes.has(node.id) ? null : node;
  };
  // Form 1: bare ID — no URN parsing needed; look up by PK directly. This is a
  // single unique lookup (like the sibling resolvers), so the soft-delete
  // exclusion lives in the query: findFirst + `deletedAt: null` unless
  // includeDeleted. (The URN paths below keep post-fetch checks because their
  // memory lookup gates control flow.)
  if (isIdFunc(ref)) {
    const node = await db.node.findFirst({
      where: { id: ref, ...(options?.includeDeleted ? {} : { deletedAt: null }) },
      select: { id: true },
    });
    if (!node) throw new NodeNotFoundError(ref);
    return { id: node.id };
  }

  const parsed = parseUrnInput(ref);

  // A wrong-type URN prefix (e.g. `urn:memory:...`, `urn:org:...`)
  // is a coercion bug — fail loudly rather than silently lookup the
  // bare value.
  if (parsed.type !== 'unknown' && parsed.type !== 'node' && parsed.type !== 'loc') {
    throw new NodeNotFoundError(ref);
  }
  const normalized = parsed.value;
  // An explicit `urn:node:` prefix declares "this is a full node URN".
  // We resolve it strictly: the body must have the `<memory-urn>:<loc>`
  // shape and the named memory must be live. We never silently fall
  // through to short-loc resolution within `contextMemoryId`, because
  // that could mis-resolve to a same-shaped loc in the context memory
  // when the caller's intent was unambiguously the named memory.
  const strictUrnNode = parsed.type === 'node';

  // A prefixed input whose body is a bare ID (e.g. `urn:node:<id>`) is not a
  // valid node-URN shape — node URNs are always `<memory-urn>:<loc>`. (An
  // unprefixed bare ID was already handled above.) Reject rather than silently
  // looking it up.
  if (isIdFunc(normalized)) {
    throw new NodeNotFoundError(ref);
  }

  // Spec 022 enforcement: API-boundary callers MUST NOT pass
  // `contextMemoryId`. When it's absent, the input MUST be a fully-
  // qualified node URN (`org:memory:loc` minimum). The bare-loc-within-
  // context branch is unreachable in that case — relative-form inputs
  // throw UrnNotQualifiedError here rather than silently routing
  // through the (no-longer-supplied) context memory.
  if (contextMemoryId === undefined) {
    assertFullyQualifiedUrn(ref, 'node');
  }

  // Form 2/3: full URN `<memory-urn>:<loc>`. Memory URNs are always
  // exactly two segments (`<orgUrn>:<memoryName>`) per the URN-format
  // convention, so a 3+-segment input MAY be a full-URN-prefixed loc.
  // For explicit `urn:node:` inputs we require this shape; for
  // unprefixed inputs we treat it as such only if the 2-segment prefix
  // actually names a live memory (otherwise fall through to short-loc
  // resolution, which preserves short locs that legitimately contain
  // colons).
  //
  // Issue #183: prefer canonical `::` as the hierarchy separator (spec
  // 021 D2). When the input contains `::`, split on `::` so the
  // memory/loc boundary is unambiguous regardless of any `:` atoms
  // inside the loc itself (e.g. `chats:vocabulary`). Fall back to
  // single-`:` for legacy / pre-021 inputs still in flight. Without
  // this, canonical-form URNs that `hadron_get_node` happily accepts
  // (because it routes through `splitNodeUrn`) silently failed as
  // edge targets — the colon-naive `.split(':')` produced empty
  // segments, the memory lookup missed, and the resolver fell
  // through to short-loc resolution against `contextMemoryId` (where
  // it failed again).
  const isCanonical = normalized.includes('::');
  const parts = isCanonical ? normalized.split('::') : normalized.split(':');
  if (parts.length >= 3) {
    // Canonical (`::`) input: the LOC is the FINAL `::`-leaf (locs never
    // contain `::`) and the memory URN is everything before it — which may
    // itself span more than two hierarchy levels (e.g. a per-user
    // `<org>::<agent>::app-user:<id>` memory), so a fixed two-segment prefix
    // would mis-split those (PR-475 review, Codex P2 — fixed here for parity
    // with resolveEdgeRef). Legacy single-`:` input is ambiguous and keeps
    // the historical two-segment memory heuristic. Memory rows may be stored
    // in either legacy (`:`) or canonical (`::`) form during the spec-021
    // migration window — the candidates match whichever form is on disk.
    const memLoc = isCanonical
      ? parts[parts.length - 1]
      : parts.slice(2).join(':');
    const memoryUrnCandidates = isCanonical
      ? [parts.slice(0, -1).join('::'), parts.slice(0, -1).join(':')]
      : [`${parts[0]}:${parts[1]}`, `${parts[0]}::${parts[1]}`];
    // Liveness in the query, not after it (PR #1080 review): a soft-deleted
    // holder of a re-used URN must not suppress the historical alias lookup.
    const memory = await db.memory.findFirst({
      where: {
        urn: { in: memoryUrnCandidates },
        ...(options?.includeDeleted ? {} : { deletedAt: null }),
      },
      select: { id: true, urn: true, deletedAt: true },
    });
    if (memory) {
      // A live node at the published address always wins. A live MEMORY row
      // with no node at this loc does not: its URN may have been reused after
      // the former memory was renamed, so the old node address can still be
      // reached through that memory's alias.
      const node = await nodeAt(memory.id, memLoc);
      if (node && (options?.includeDeleted || !node.deletedAt)) return { id: node.id };
    }
    // #1079/#1391 — consult historical MEMORY holders even if another live
    // memory now owns the prefix. A prior memory rename followed by a node
    // move stored the NODE alias under that memory's CURRENT URN, while a
    // newly re-used old memory may have no node at the requested loc. The
    // old prefix itself conveys no authority; callers gate the resolved node.
    const historicalMemories = await findHistoricalMemories(db, memoryUrnCandidates);
    // A deleted Memory can translate its old prefix to a NODE alias whose
    // current target lives elsewhere; it cannot make a node still inside that
    // deleted Memory reachable by loc.
    const historicalIds = historicalMemories
      .filter((m) => (options?.includeDeleted || !m.deletedAt) && m.id !== memory?.id)
      .map((m) => m.id);
    const historicalNodes = projection
      ? (await Promise.all(historicalIds.map(id => nodeAt(id, memLoc))))
        .filter((n): n is NonNullable<typeof n> => n !== null && (options?.includeDeleted === true || !n.deletedAt))
      : historicalIds.length ? await db.node.findMany({
          where: {
            memoryId: { in: historicalIds }, loc: memLoc,
            ...(options?.includeDeleted ? {} : { deletedAt: null }),
          },
          select: { id: true },
        })
      : [];
    const moved = await findMovedNodes(db, [
      normalized,
      ...(memory ? [`${memory.urn}:${memLoc}`] : []),
      ...historicalMemories.map((m) => `${m.urn}:${memLoc}`),
    ], options?.includeDeleted, projection);
    const candidates = new Map([...historicalNodes, ...moved].map((n) => [n.id, n]));
    if (candidates.size > 1) {
      throw new AmbiguousLegacyUrnError(ref, [...candidates.keys()]);
    }
    if (candidates.size === 1) return { id: candidates.values().next().value!.id };
    if (strictUrnNode) {
      // Explicit `urn:node:` with no live memory at the named prefix
      // — reject without falling back to short-loc.
      throw new NodeNotFoundError(ref);
    }
  } else if (strictUrnNode) {
    // Explicit `urn:node:` with fewer than 3 segments is malformed.
    throw new NodeNotFoundError(ref);
  }

  // Form 4: short loc — resolve within the context memory. Reached
  // only for unprefixed inputs whose 2-segment prefix doesn't name a
  // live memory.
  //
  // API-boundary callers don't pass `contextMemoryId` (spec 022 FR-007a);
  // when it's absent here, the input was already qualified (the spec-022
  // gate above ran) but the prefix-memory lookup failed — surface as
  // NodeNotFoundError rather than dispatching to short-loc with no
  // context (which would fall through to a Prisma type error).
  if (contextMemoryId === undefined) {
    throw new NodeNotFoundError(ref);
  }
  const node = await nodeAt(contextMemoryId, normalized);
  if (node && (options?.includeDeleted || !node.deletedAt)) return { id: node.id };
  // Internal edge/write callers may pass a short loc pinned to a context
  // memory. Its live occupant still wins; on a miss, compose that memory's
  // current and historical URNs and consult the same NODE aliases as a full
  // reference. A short loc stays scoped to the current memory even if the
  // aliased node has since moved to a different memory.
  const contextMemory = await db.memory.findUnique({
    where: { id: contextMemoryId }, select: { urn: true, legacyUrn: true, deletedAt: true },
  });
  if (!contextMemory || (!options?.includeDeleted && contextMemory.deletedAt)) {
    throw new NodeNotFoundError(ref);
  }
  const oldPrefixes = await db.urnAlias.findMany({
    where: { entityType: 'MEMORY', entityId: contextMemoryId },
    select: { urn: true },
  });
  const moved = (await findMovedNodes(db, [
    `${contextMemory.urn}:${normalized}`,
    ...(contextMemory.legacyUrn ? [`${contextMemory.legacyUrn}:${normalized}`] : []),
    ...oldPrefixes.map((a) => `${a.urn}:${normalized}`),
  ], options?.includeDeleted, projection)).filter((candidate) => candidate.memoryId === contextMemoryId);
  if (moved.length > 1) throw new AmbiguousLegacyUrnError(ref, moved.map((n) => n.id));
  if (moved.length === 1) return { id: moved[0]!.id };
  throw new NodeNotFoundError(ref);
}
