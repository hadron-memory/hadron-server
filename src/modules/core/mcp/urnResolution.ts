/**
 * URN and node-reference resolution for the MCP tools (hadron-server#46, seam A).
 *
 * Moved out of src/mcp/server.ts unchanged: the node-ref resolver that conceals alias ambiguity, the URN emitters
 * (`nodeUrn`, `edgeUrn`, `safeEmitEntityUrnV2`) and the memory/loc resolvers the tool handlers call
 * (`resolveMemoryByUrn` and its readable/visible variants, `resolveLocFromUrn`, `resolveParentForRead`). server.ts
 * imports what its handlers use; this module never imports ./server.js.
 */
import { NO_BRANCHES, type BranchScopes } from '../lib/auth/branchRead.js';
import {
  parseUrnInput,
  assertFullyQualifiedUrn,
  splitNodeUrn,
  normalizeUrnForLookup,
  hasSchemePrefix,
  UrnNotQualifiedError,
} from '../../../shared/lib/urn.js';
import { emitEntityUrnV2, safeNodeUrnV2, safeNodeUrnV2Result, safeEdgeUrnV2, type SafeUrnEmission } from '../../../shared/lib/urnEmit.js';
import { findLiveUrnAliasTargets, dedupeById } from '../lib/urnAlias.js';
import { db } from '../../../shared/integrations/db/client.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { canReadMemory, canWriteToMemory, EXPLICIT_REF } from './access-control.js';
import { resolveNodeRef, isConcealedNodeRefAmbiguity } from '../lib/entityRef/nodeRef.js';
import { isConcealedMemoryRefAmbiguity } from '../lib/entityRef/memoryRef.js';
import { NodeNotFoundError, AmbiguousLegacyUrnError } from '../../../shared/lib/entityRef/errors.js';
import { resolveLegacyAlias } from '../../../shared/lib/entityRef/legacyAlias.js';
import { refusalText } from '../../../shared/lib/refEcho.js';

/** Keep alias ambiguity concealed from callers who cannot read any claimant. */
export async function resolveNodeRefForAuth(
  ref: string,
  auth: AuthContext,
  contextMemoryId?: string,
): Promise<{ id: string }> {
  try {
    return await resolveNodeRef(db, ref, contextMemoryId);
  } catch (error) {
    if (await isConcealedNodeRefAmbiguity(db, error,
      (memoryId) => canReadMemory(db, auth, memoryId))) {
      throw new NodeNotFoundError(ref);
    }
    throw error;
  }
}

export function safeEmitEntityUrnV2(type: 'memory' | 'app' | 'agent' | 'org', bareUrn: string): string {
  try {
    return emitEntityUrnV2(type, bareUrn);
  } catch {
    return bareUrn;
  }
}

/** Read the current stored Memory URN; a rename may come through GraphQL or another process. */
export async function loadMemoryUrn(memoryId: string): Promise<string> {
  const mem = await db.memory.findUnique({ where: { id: memoryId }, select: { urn: true } });
  return mem?.urn ?? memoryId;
}

/** Share one Memory lookup only among projections within the same render. */
export function memoizedMemoryUrnLookup(): (memoryId: string) => Promise<string> {
  const pending = new Map<string, Promise<string>>();
  return (memoryId) => {
    let lookup = pending.get(memoryId);
    if (!lookup) {
      lookup = loadMemoryUrn(memoryId);
      pending.set(memoryId, lookup);
    }
    return lookup;
  };
}

/** Build a full urn:node: URN from a loc and the current Memory URN. */
export async function nodeUrn(
  loc: string, memoryId: string, memoryUrnOf = loadMemoryUrn,
): Promise<string> {
  const memUrn = await memoryUrnOf(memoryId);
  // Grammar-v2 node URN (#697 emission flip). Shared with the global-search
  // node adapter via urnEmit (src/lib/urnEmit.ts) so the two surfaces can't
  // drift on node-URN shape. The SAFE variant is load-bearing here: this is
  // called once per rendered node AND once per edge neighbour, so a single
  // corrupt stored loc would otherwise fail the entire tool response.
  return safeNodeUrnV2(memUrn, loc);
}

/**
 * {@link nodeUrn} for the SUBJECT of a projection, reporting whether the URN is
 * the unvalidated best-effort fallback. Only needed where the URN becomes a
 * portal LINK — a fallback URN can carry `/`, `?`, or `#` straight out of a
 * corrupt stored loc, and `portalUrlForUrn` interpolates the URN raw, so the
 * emitted href could point somewhere other than the node being displayed.
 * Edge-neighbour URNs are display-only and use the plain string form.
 */
export async function nodeUrnResult(
  loc: string, memoryId: string, memoryUrnOf = loadMemoryUrn,
): Promise<SafeUrnEmission> {
  const memUrn = await memoryUrnOf(memoryId);
  return safeNodeUrnV2Result(memUrn, loc);
}

/** Build a full hrn:edge: URN from an edge loc and its memoryId (spec 037). */
export async function edgeUrn(loc: string, memoryId: string): Promise<string> {
  const memUrn = await loadMemoryUrn(memoryId);
  return safeEdgeUrnV2(memUrn, loc);
}

// The `hadron_find_nodes` tool delegates retrieval to resolvers.Query.findNodes
// (PR2 #403), so the keyword/expand search helpers are no longer imported here;
// they live in src/lib/search.ts, consumed by the findNodes resolver.

// Loc validation moved to src/lib/validateLoc.ts so the GraphQL
// upsertNode resolver and the MCP tool surface share the same rule
// and produce the same typed InvalidLocError.

/**
 * Resolve subtree selectors for both tree tools (#2512/#2526).
 * Explicit references identify a memory independently of discovery, then pass
 * the shared read gate (cor:acl:010:02). Missing/unreadable references share a
 * result kind so each tool preserves its envelope (cor:api:140:03).
 * Bare unscoped locs remain discovery; they never acquire explicit authority.
 */
export async function resolveParentForRead(
  parentRel: string,
  memoryUrn: string | undefined,
  accessibleMemoryIds: string[] | null,
  auth: AuthContext,
  /** #5412: memories the caller reads only under a branch (the listing restricts to it); never consulted for a bare loc. */
  branches: BranchScopes = NO_BRANCHES,
): Promise<
  | { ok: true; loc: string; memoryId?: string }
  | { ok: false; kind: 'invalid' | 'notFound'; message: string }
> {
  const missing = () => ({ ok: false as const, kind: 'notFound' as const, message: 'Node not found.' });
  const readable = async (id: string) =>
    branches.has(id) || await canReadMemory(db, auth, id, EXPLICIT_REF);
  try {
    const qualified = parseUrnInput(parentRel).type === 'node';
    if (hasSchemePrefix(parentRel) && !qualified) {
      return { ok: false, kind: 'invalid', message: 'parentRel must be a node URN or a bare loc.' };
    }
    if (memoryUrn) assertFullyQualifiedUrn(memoryUrn, 'memory');
    let resolved: { loc: string; memoryId?: string };
    if (qualified || memoryUrn) {
      const parent = qualified ? splitNodeUrn(parentRel) : { memoryUrn: memoryUrn!, loc: parentRel };
      // #5779: an ambiguous memory part none of whose claimants `readable` admits answers as missing.
      const mem = await resolveReadableMemoryByUrn(parent.memoryUrn, readable);
      if (!mem) return missing();
      resolved = { loc: parent.loc, memoryId: mem.id };
    } else {
      resolved = await resolveLocFromUrn(parentRel, accessibleMemoryIds);
    }
    if (resolved.memoryId && !await readable(resolved.memoryId)) return missing();
    // Both references authorize before mismatch diagnostics can reveal identity.
    if (qualified && memoryUrn) {
      const scoped = await resolveReadableMemoryByUrn(memoryUrn, readable); // #5779, as above
      if (!scoped || !await readable(scoped.id)) return missing();
      if (scoped.id !== resolved.memoryId) {
        return { ok: false, kind: 'invalid', message: 'parentRel and memoryUrn must name the same memory.' };
      }
    }
    return { ok: true, ...resolved };
  } catch (e) {
    if (e instanceof UrnNotQualifiedError) return { ok: false, kind: 'invalid', message: refusalText(e) };
    throw e;
  }
}

/**
 * If the user passes a full URN (e.g. "hadronmemory.com:dev:architecture"),
 * try to strip the memory URN prefix and return just the loc.
 * Also returns the matched memoryId for scoping.
 */
export async function resolveLocFromUrn(
  rawInput: string,
  accessibleMemoryIds: string[] | null,
): Promise<{ loc: string; memoryId?: string }> {
  // For an explicit `urn:node:<org>::<memory>::<loc>` input (canonical
  // OR legacy hierarchy), route through splitNodeUrn so the memory/loc
  // boundary is recovered correctly. The fallback prefix-strip below
  // uses `mem.urn + ':'` to detect the boundary, which mis-parses
  // canonical inputs in two ways:
  //   - If Memory.urn is legacy (`acme.com:dev`), the input
  //     `acme.com::dev::loc` doesn't start with `acme.com:dev:` and
  //     never matches.
  //   - If Memory.urn is canonical (`acme.com::dev`), the input
  //     starts with `acme.com::dev:` (one trailing colon, not two),
  //     so the strip leaves a leading `:` in the returned loc.
  // Either way, callers (hadron_list_nodes / hadron_find_nodes) end up with a
  // bogus prefix that breaks depth math and `startsWith(prefix + ':')`
  // scoping. splitNodeUrn handles both grammars uniformly.
  const parsed = parseUrnInput(rawInput);
  if (parsed.type === 'node') {
    try {
      const { memoryUrn, loc } = splitNodeUrn(rawInput);
      const mem = await resolveMemoryByUrn(memoryUrn);
      if (mem && (!accessibleMemoryIds || accessibleMemoryIds.includes(mem.id))) {
        return { loc, memoryId: mem.id };
      }
      // Memory unknown / inaccessible — fall through to the legacy
      // best-effort path below so behavior degrades gracefully for the
      // (rare) caller passing a stale or out-of-scope URN.
    } catch (err) {
      // ONLY splitNodeUrn's malformed-input rejection degrades to the
      // best-effort path below. Anything else — an AmbiguousLegacyUrnError from
      // the #697 alias fallback in resolveMemoryByUrn, a DB failure — must
      // escape: silently falling through would answer a genuinely ambiguous
      // reference with unrelated best-effort loc matches instead of failing
      // loudly, which is the one outcome the alias map is designed to prevent
      // (PR #963 review).
      if (!(err instanceof UrnNotQualifiedError)) throw err;
    }
  }

  const input = parsed.value;

  // First, try as-is — it might already be a valid loc
  const directWhere: Record<string, unknown> = { loc: input };
  if (accessibleMemoryIds) directWhere.memoryId = { in: accessibleMemoryIds };
  const direct = await db.node.findFirst({ where: directWhere, select: { id: true } });
  if (direct) return { loc: input };

  // Try stripping known memory URN prefixes
  // Load accessible memories and check if input starts with any URN
  const memoryFilter = accessibleMemoryIds ? { id: { in: accessibleMemoryIds } } : {};
  const memories = await db.memory.findMany({ where: memoryFilter, select: { id: true, urn: true } });
  for (const mem of memories) {
    const prefix = mem.urn + ':';
    if (input.startsWith(prefix)) {
      const loc = input.slice(prefix.length);
      return { loc, memoryId: mem.id };
    }
  }

  // No match — return as-is
  return { loc: input };
}

/**
 * Look up a Memory by a user-supplied URN that may be canonical
 * (`urn:memory:foo:bar`) or bare (`foo:bar`). Memory.urn is stored bare,
 * so a prefixed input must be stripped before the DB lookup. A wrong-type
 * URN prefix (`urn:agent:`, `urn:org:`, etc.) returns null so the caller
 * can surface a clean error rather than silently coerce — see #100 #3
 * (the memory-scoped read-after-write asymmetry traced to this exact
 * normalization gap).
 *
 * Soft-deleted memories are treated as not found, matching the convention
 * in `resolveMemoryRef` and the entity-ref helpers under `src/lib/entityRef/`.
 *
 * #697 STORED ALIAS MAP: after the primary `urn` lookup misses, a URN that
 * addressed this row BEFORE the grammar-v2 migration re-minted it is redirected
 * via `legacyUrn` — the same fallback `resolveMemoryRef` already had, and the
 * whole reason the migration records the old value instead of rewriting
 * references. Every MCP memory-scope path (all 22 call sites: the `memoryUrn` /
 * `memoryUrns` scopes, node reads that split a node URN, edge endpoints, move,
 * sync) funnels through here, so its absence made a re-minted memory
 * unreachable by any stored reference to its old URN — which is exactly what a
 * user hits after #723 flattens their team memory (found running the prod
 * backfill: `hadron_find_nodes memoryUrn:'<old compound urn>'` answered "Memory
 * not found" the moment the row was re-minted).
 *
 * Ambiguity (two live rows claiming the same `legacyUrn`) throws
 * `AmbiguousLegacyUrnError` rather than picking one — the #697 rule is fail
 * loudly, never silently resolve to the wrong tenant's row.
 */
export async function resolveMemoryByUrn(
  rawUrn: string,
): Promise<{ id: string; urn: string } | null> {
  const parsed = parseUrnInput(rawUrn.trim());
  if (parsed.type !== 'memory' && parsed.type !== 'unknown') return null;
  if (!parsed.value) return null;
  // Spec 021 migration window: Memory.urn rows may be stored in either
  // legacy (`acme.com:dev`) or canonical (`acme.com::dev`) form. Match
  // BOTH so a canonical-form input doesn't miss a legacy-stored row and
  // vice versa. Previously this normalized to legacy only and used an
  // equality lookup — that broke for the canonical-stored case, which
  // the resolveNodeRef tests in this PR already exercise (and the
  // hadron_create_edge source path inherits the same hazard via splitNodeUrn).
  const legacyForm = normalizeUrnForLookup(parsed.value);
  const canonicalForm = legacyForm.includes(':')
    ? legacyForm.split(':').join('::')
    : legacyForm;
  const direct = await db.memory.findFirst({
    where: {
      deletedAt: null,
      OR: [{ urn: legacyForm }, { urn: canonicalForm }],
    },
    select: { id: true, urn: true },
  });
  if (direct) return direct;
  // Alias fallback, from BOTH sources: the #697 `legacy_urn` column and the
  // #1079 rename map.
  //
  // The rename map arm is not optional here (PR #1080 review, Copilot P2).
  // Every MCP memory / node / edge scope funnels through this one function
  // rather than through `resolveMemoryRef`, so without it a memory renamed
  // through #1079 — and every node and edge URN beneath it — still answered
  // "not found" over MCP while resolving fine over GraphQL. Two surfaces, two
  // answers, which is the drift #1079 exists to remove.
  const [legacyRows, aliasRows] = await Promise.all([
    db.memory.findMany({
      where: { deletedAt: null, legacyUrn: { in: [legacyForm, canonicalForm] } },
      select: { id: true, urn: true },
      // #5779: every live claimant (no `take: 2`), so a read door can judge whether the caller reads any of them,
      // in a fixed order (as the alias walk's) so the fold's pins are deterministic.
      orderBy: { id: 'asc' },
    }),
    // Through the shared PAGED walk, not the one-page primitive (PR #1080
    // third review, Codex P2). Calling `findUrnAliasTargetIds` directly took
    // only its first page before liveness, so a live claimant sitting past
    // page one resolved over GraphQL and 404'd over MCP — reintroducing, on
    // this surface alone, the very drift wiring MCP up was meant to remove.
    // Liveness is re-applied inside the walk and never read off the alias
    // (cor:urn:030:02).
    (async () => {
      const perForm = await Promise.all(
        [legacyForm, canonicalForm].map((u) =>
          findLiveUrnAliasTargets(db, 'MEMORY', u, (ids) =>
            db.memory.findMany({
              where: { deletedAt: null, id: { in: ids } },
              select: { id: true, urn: true },
            }),
            { all: true }, // #5779: every claimant, as the legacy arm above
          ),
        ),
      );
      return perForm.flat();
    })(),
  ]);
  // Deduplicated by id before the ambiguity check: the two alias sources overlap
  // by construction, and the two URN spellings can resolve the same row twice.
  const candidates = dedupeById(legacyRows, aliasRows);
  let aliased: { id: string } | null;
  try {
    aliased = resolveLegacyAlias(rawUrn, candidates);
  } catch (e) {
    if (e instanceof AmbiguousLegacyUrnError) e.candidateMemoryIds = candidates.map((m) => m.id);
    throw e;
  }
  return aliased ? (candidates.find((m) => m.id === aliased.id) ?? null) : null;
}

/**
 * #5779 (cor:urn:030:02, cor:api:140:03): {@link resolveMemoryByUrn} for a READ door. An ambiguous reference whose
 * live claimants `canRead` admits none of answers null, the door's own missing branch; when any claimant is readable
 * (the mixed case included) the ambiguity refusal propagates unchanged. `canRead` must be the predicate the door
 * applies to a single resolved memory. Write doors keep {@link resolveMemoryByUrn} and their own refusals.
 */
export async function resolveReadableMemoryByUrn(
  rawUrn: string,
  canRead: (memoryId: string) => Promise<boolean>,
): Promise<{ id: string; urn: string } | null> {
  try {
    return await resolveMemoryByUrn(rawUrn);
  } catch (e) {
    if (await isConcealedMemoryRefAmbiguity(e, canRead)) return null;
    throw e;
  }
}

/**
 * Resolve a memory URN exactly as a tool's MISSING branch sees it (#1316):
 * null when no such memory exists, and ALSO null when it exists but is hidden
 * from this caller — so the tool's own `if (!memory) return <missing text>`
 * answers both, byte for byte, from the same line.
 *
 * Folding the check into resolution, rather than refusing later, is the
 * point. Each tool used to resolve first (only a missing memory refused
 * there) and deny afterwards with its own text, so "exists but not yours"
 * differed from "no such memory" — and memory URNs are guessable. A refusal
 * placed any later than the missing branch leaks through whatever runs in
 * between: loc validation, a node lookup, the other end of a move.
 *
 * Hidden means:
 *   - `'read'`  — the caller cannot read the memory (`canReadMemory`).
 *   - `'write'` — the caller can neither write NOR read it. A caller who may
 *     read it already knows it exists and keeps the tool's actionable write
 *     denial; a caller who may write is never narrowed, even without read.
 */
export async function resolveVisibleMemoryByUrn(
  auth: AuthContext,
  rawUrn: string,
  need: 'read' | 'write',
): Promise<{ id: string; urn: string } | null> {
  // #5779 (cor:urn:030:02): on a read, an ambiguous URN none of whose claimants this caller can read is hidden the
  // same way. A write keeps the ambiguity refusal (write-side concealment is #4761's, not this fold's).
  const memory = need === 'read'
    ? await resolveReadableMemoryByUrn(rawUrn, async (id) => !(await isMemoryHiddenFrom(auth, id, 'read')))
    : await resolveMemoryByUrn(rawUrn);
  if (!memory) return null;
  return (await isMemoryHiddenFrom(auth, memory.id, need)) ? null : memory;
}

/**
 * The predicate behind {@link resolveVisibleMemoryByUrn}, for a tool whose
 * missing branch answers after a lookup by some other key (a node PK): true
 * when this memory must be treated as absent for this caller (#1316).
 */
export async function isMemoryHiddenFrom(
  auth: AuthContext,
  memoryId: string,
  need: 'read' | 'write',
): Promise<boolean> {
  // A no-op TODAY, and deliberately kept: every branch of the MCP gates has
  // write ⇒ read, so a writer is also a reader and the read check alone would
  // admit them. This makes "never narrow a writer" hold by construction instead
  // of by that implication, which lives in another file and nothing pins. A
  // mutant deleting this line therefore survives — that is expected, not a gap.
  // Both callers hand in a memory the request named (a URN, or a node looked up
  // by a caller-supplied key), so this is an explicit reference (#1503).
  if (need === 'write' && (await canWriteToMemory(db, auth, memoryId, EXPLICIT_REF))) return false;
  return !(await canReadMemory(db, auth, memoryId, EXPLICIT_REF));
}
