/**
 * The node read projection and its rendering for the MCP read tools (hadron-server#46, seam A).
 *
 * Moved out of src/mcp/server.ts unchanged: the projection row and its loader (`loadCurrentReadProjection`), the batch
 * prefetches the renderer reads (validation reports, task refs, human names, event-code URNs), the signature and actor
 * lines, the edge-end concealment, and the renderers themselves (`renderNodeReadProjection`, `renderBranchOnlyProjection`,
 * `noteFragment`). server.ts imports what its handlers use; this module never imports ./server.js.
 */
import { liveTxContext, liveReadSnapshotContext } from '../../auth/api/graphql/schema/authorizedTx.js';
import { withReconciledNodeRead } from '../lib/includes/reconciledNodeRead.js';
import { mcpBranchPrefixesFor } from '../../platform/mcp/branchRead.js';
import { governedKindAnnotation } from '../lib/edgeGovernedKind.js';
import { GraphQLError } from 'graphql';
import { resolveInheritedEdges, type InheritedFrom } from '../../platform/lib/effectiveSystemMemory.js';
import { COMMENT_NODE_TYPE } from '../lib/comments/index.js';
import { normalizeUrnForLookup } from '../../../shared/lib/urn.js';
import { composeWorkerUrn } from '../../platform/lib/entityRef/workerRef.js';
import { emitEntityUrnV2, emitEventCodeUrnV2, registerEntryCode } from '../../../shared/lib/urnEmit.js';
import { portalUrlForUrn } from '../../../shared/lib/portalUrl.js';
import { userUrn } from '../../auth/lib/userHandle.js';
import { signingSurfacePolicy } from '../../auth/lib/signing/surface.js';
import { openThreadCounts, type CommentCounts } from '../lib/comments/summary.js';
import { loadSignatureStatuses, type NodeSignatureStatusView } from '../lib/signing/status.js';
import { nodeContentValidationState } from '../lib/nodeContentValidation.js';
import { db } from '../../../shared/integrations/db/client.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { canReadMemory, EXPLICIT_REF, filterReadableMemoryIds } from './access-control.js';
import { isAbstractUnverified } from '../lib/contentHash.js';
import { sessionKeyCache } from '../lib/sessionKeyCache.js';
import { decryptNodeFieldsWithKey } from '../lib/nodeCrypto.js';
import { type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import type { ValidationTaskSet } from '../lib/contentValidationReport.js';
import { safeCanonicalUrn } from '../api/graphql/schema/resolvers.helpers.js';
import { edgeDisplayOrder } from '../lib/edgeOrder.js';
import { Prisma, type NodeContentValidationOutcome } from '../../../generated/prisma/index.js';
import { memoizedMemoryUrnLookup, nodeUrn, nodeUrnResult } from './urnResolution.js';

/**
 * Annotate a node projection that was reached through a `#<fragment>` URN.
 *
 * #696: the fragment addresses a resource OF the node, and neither read tool
 * projects one separately — so returning the parent's projection unannotated
 * answers a question the caller did not ask (hadron-server#994's harm on a read
 * surface). ONE spelling, shared by hadron_get_node and hadron_get_nodes,
 * because cor:api:040:01 makes their per-node output the same thing and two
 * copies of a notice drift (PR #1088 review, Codex P2 — the batch dropped it).
 */
export function noteFragment(projection: string, fragment: string | undefined): string {
  return fragment
    ? `Note: "#${fragment}" addresses this node's ${fragment}, which this tool does not project separately — showing the node itself.\n\n${projection}`
    : projection;
}

// Access control lives in ./access-control.ts.

/**
 * Shared single-node read projection — the meta block + contentScope-driven
 * body that `hadron_get_node` returns. Extracted so `hadron_get_nodes` (batch) emits
 * the *identical* per-node projection (spec cor:api:040:01 — "the per-node
 * projection is identical to the single-node read"); the two surfaces share
 * one renderer and cannot drift. Pure formatting — the caller fetches the
 * node (with outgoing/incoming edges + `memory.isEncrypted`), validates
 * `contentScope`, and fires any usage event; this only renders. Response
 * matrix: spec cor:api:020:03 (harvested from specs 031 + 032).
 */
export type ReadProjectionNode = {
  id: string;
  revSeq: number;
  // #1610 agent attribution.
  createdByWorkerId: string | null;
  createdByAgentId: string | null;
  updatedByWorkerId: string | null;
  updatedByAgentId: string | null;
  authorshipKind: 'TASK' | 'HUMAN' | null;
  authoredByTask: string | null;
  authoredByRevision: number | null;
  authoredByHuman: string | null;
  authoredAt: Date | null;
  /** #1591 — the latest approval on record. */
  approvedRevNo: number | null;
  /** #1611 — the revision the approval-hashed fields last changed at. */
  contentRevSeq: number;
  approvedBy: string | null;
  approvedByInfo: string | null;
  approvedAt: Date | null;
  /** #1838 — null once the approval ended on encrypted entry; a hashless record authorizes nothing. */
  approvalHash?: string | null;
  /** #1591 — the mint record. */
  mintedAt: Date | null;
  mintedBy: string | null;
  mintedByInfo: string | null;
  mintedRevNo: number | null;
  name: string;
  loc: string;
  memoryId: string;
  description: string | null;
  nodeType: string;
  /** #1201 — governed kind markers, rendered so a reader can tell which door applies. */
  role: string | null;
  isRunnable: boolean | null;
  tags: string[];
  seq: number | null;
  properties: unknown;
  data: unknown;
  content: string | null;
  /** Only plaintext, raw abstract reads without an origin fingerprint use this. */
  contentPresent?: boolean;
  abstract: string | null;
  abstractOriginHash: string | null;
  memory: { isEncrypted: boolean };
  outgoingEdges: Array<{ name: string | null; loc: string; memoryId: string; governedKind?: unknown; target: { id: string; loc: string; memoryId: string; name: string } }>;
  incomingEdges: Array<{ name: string | null; loc: string; memoryId: string; governedKind?: unknown; source: { id: string; loc: string; memoryId: string; name: string } }>;
};

export const readProjectionInclude = {
  outgoingEdges: { include: { target: { select: { id: true, loc: true, memoryId: true, name: true } } }, where: { target: { deletedAt: null } }, orderBy: edgeDisplayOrder() },
  incomingEdges: { include: { source: { select: { id: true, loc: true, memoryId: true, name: true } } }, where: { source: { deletedAt: null } }, orderBy: edgeDisplayOrder() },
  memory: { select: { isEncrypted: true } },
} as const;

/** Fetch one authorized projection snapshot; unchanged reads use read-only REPEATABLE READ, drift alone takes the exclusive history fence. */
export async function loadCurrentReadProjection(
  nodeId: string,
  authorizedMemoryId: string,
  auth: AuthContext,
  readViaMemoryId: string = authorizedMemoryId,
  mode: 'body' | 'metadata' | 'abstract-raw' | 'abstract-expanded' = 'body',
  /** #5412: the memory is read only by branch; admitted here by the branch map judged in the transaction, the loc by the caller. */
  byBranch = false,
): Promise<ReadProjectionNode | null> {
  return withReconciledNodeRead(db, nodeId, authorizedMemoryId, async (tx, mayReconcile) => {
    let fresh: Context;
    try {
      fresh = await (mayReconcile ? liveTxContext : liveReadSnapshotContext)({ ...auth, db }, tx);
    } catch (error) {
      // Credential/actor refusal is concealed like an unreadable memory. DB
      // faults and transaction-mode errors remain errors, never "not found".
      if (error instanceof GraphQLError && error.extensions.code === 'FORBIDDEN') return false;
      throw error;
    }
    const txAuth = { ...auth, roles: fresh.roles };
    if (byBranch) return (await mcpBranchPrefixesFor(tx as unknown as typeof db, txAuth, readViaMemoryId)) !== undefined;
    return canReadMemory(tx as unknown as typeof db, txAuth, readViaMemoryId, EXPLICIT_REF);
  }, async (tx) => {
    const args = { where: { id: nodeId, deletedAt: null }, include: readProjectionInclude };
    // The batch provenance pass retains only metadata. Its render pass reads
    // one current body under the same reconciliation and authorization gate.
    if (mode === 'body') return tx.node.findFirst(args) as Promise<ReadProjectionNode | null>;
    const row = await tx.node.findFirst({ ...args, omit: { content: true } });
    if (!row) return null;
    if (mode === 'metadata' || !row.abstract) return { ...row, content: null };
    if (mode === 'abstract-raw' && !row.memory.isEncrypted && row.abstractOriginHash == null) {
      // Presence is enough for the existing missing-fingerprint marker. Read
      // it in this authorized snapshot, never from earlier metadata. Unchanged
      // reads are read-only REPEATABLE READ; only drift takes the exclusive history fence.
      const presence = await tx.$queryRaw<Array<{ present: boolean }>>`
        SELECT (content IS NOT NULL AND octet_length(content) > 0) AS present
        FROM nodes WHERE id = ${nodeId} AND memory_id = ${authorizedMemoryId} AND deleted_at IS NULL`;
      return presence[0] ? { ...row, content: null, contentPresent: presence[0].present } : null;
    }
    // Fingerprinted, encrypted and expanded abstracts retain their exact
    // plaintext predicate. Only one such body survives to the next render.
    return tx.node.findFirst(args) as Promise<ReadProjectionNode | null>;
  }, { timeoutMs: 5_000, maxWaitMs: 2_000 });
}

/**
 * Spec 041 (PR-2, #206): decrypt a fetched node in place when this process
 * holds the memory's key (MCP session unlock / any live session), or mark
 * it locked. On 'unlocked' the projection is plaintext and downstream logic
 * (staleness hash, fallbacks) behaves exactly like a plaintext memory — the
 * helper flips the projection's isEncrypted flag to say so. On 'locked' the
 * encrypted fields are BLANKED (a `Locked:` meta line replaces enc:v1 noise).
 */
export function mcpDecryptOrMark(
  node: Pick<ReadProjectionNode, 'memoryId' | 'content' | 'abstract' | 'data' | 'memory'>,
): 'plaintext' | 'unlocked' | 'locked' {
  if (!node.memory.isEncrypted) return 'plaintext';
  const key = sessionKeyCache.getByMemoryId(node.memoryId);
  if (key) {
    decryptNodeFieldsWithKey(node, key);
    node.memory = { isEncrypted: false }; // projection-local: it IS plaintext now
    return 'unlocked';
  }
  node.content = null;
  node.abstract = null;
  node.data = null;
  return 'locked';
}

export type ReadValidationReport = {
  nodeId: string;
  nodeRevSeq: number;
  validationTaskId: string;
  validationTaskRevSeq: number;
  outcome: NodeContentValidationOutcome;
};

/**
 * One report lookup for an MCP batch, with each node's OWN current revision
 * and memory. DISTINCT ON over all reports would pick a future revision for
 * some nodes; the lateral index lookup keeps single-node selection semantics.
 */
export async function batchValidationReports(nodes: readonly ReadProjectionNode[]): Promise<Map<string, ReadValidationReport>> {
  if (nodes.length === 0) return new Map();
  const values = Prisma.join(nodes.map((n) => Prisma.sql`(${n.id}::text, ${n.memoryId}::text, ${n.revSeq}::integer)`));
  const rows = await db.$queryRaw<ReadValidationReport[]>(Prisma.sql`
    WITH wanted(node_id, memory_id, rev_seq) AS (VALUES ${values})
    SELECT w.node_id AS "nodeId", r.node_rev_seq AS "nodeRevSeq",
           r.validation_task_id AS "validationTaskId",
           r.validation_task_rev_seq AS "validationTaskRevSeq", r.outcome
    FROM wanted w
    JOIN LATERAL (
      SELECT node_rev_seq, validation_task_id, validation_task_rev_seq, outcome
      FROM node_content_validation_reports
      WHERE node_id = w.node_id AND memory_id = w.memory_id AND node_rev_seq <= w.rev_seq
      ORDER BY node_rev_seq DESC, reported_at DESC, id DESC
      LIMIT 1
    ) r ON TRUE
  `);
  return new Map(rows.map((row) => [row.nodeId, row]));
}

export async function batchReadableTaskRefs(
  nodes: readonly ReadProjectionNode[],
  reports: ReadonlyMap<string, ReadValidationReport>,
  auth: AuthContext,
  memoryUrnOf: (memoryId: string) => Promise<string>,
): Promise<Map<string, string | null>> {
  const ids = [...new Set([
    ...nodes.map((n) => n.authoredByTask),
    ...[...reports.values()].map((r) => r.validationTaskId),
  ].filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();
  const tasks = await db.node.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: { id: true, loc: true, memoryId: true },
  });
  // Resolve all referenced memories through the shared bulk gate. Calling
  // canReadMemory once per task memory rebuilds the caller's access map for
  // every distinct memory in a large batch.
  const readable = await filterReadableMemoryIds(db, auth, tasks.map((task) => task.memoryId));
  const refs = await Promise.all(tasks.map(async (task) => [
    task.id,
    readable.has(task.memoryId) ? await nodeUrn(task.loc, task.memoryId, memoryUrnOf) : null,
  ] as const));
  return new Map(refs);
}

export async function batchHumanNames(nodes: readonly ReadProjectionNode[], extraUserIds: readonly string[] = []): Promise<Map<string, string>> {
  // #1591: approvers render by handle too, from the same lookup; #1632 signers too.
  const ids = [...new Set([...nodes.flatMap((n) => [n.authoredByHuman, n.approvedBy, n.mintedBy]), ...extraUserIds].filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();
  const users = await db.user.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true, handle: true } });
  return new Map(users.filter((user) => !!user.handle).map((user) => [user.id, user.handle!]));
}

export const SIGNATURE_LINE_ORDER = ['CURRENT', 'PENDING', 'EARLIER', 'CANCELLED'] as const;

/**
 * #1632 (cor:dmo:130:06) — `Signatures:` for an MCP node read. Current and
 * pending signers are named (user URN by handle, the revision, the passkey
 * label only, JSON-escaped so a label can never forge another line); earlier
 * and cancelled ones are counted. Integrity problems are reported, never shown
 * as signatures (#9853).
 */
export async function renderSignatureLine(status: NodeSignatureStatusView, names?: ReadonlyMap<string, string>): Promise<string> {
  if (status.signatures.length === 0 && status.integrityProblems === 0) return 'Signatures: none';
  const missing = status.signatures.map((sig) => sig.signerId).filter((id) => !names?.has(id));
  const looked = missing.length
    ? new Map((await db.user.findMany({ where: { id: { in: missing }, deletedAt: null }, select: { id: true, handle: true } }))
      .filter((u) => !!u.handle).map((u) => [u.id, u.handle!]))
    : new Map<string, string>();
  const who = (id: string) => {
    const handle = names?.get(id) ?? looked.get(id);
    return (handle ? userUrn(handle) : null) ?? 'a former user';
  };
  const parts: string[] = [];
  for (const state of SIGNATURE_LINE_ORDER) {
    const sigs = status.signatures.filter((sig) => sig.state === state);
    if (sigs.length === 0) continue;
    const label = state.toLowerCase();
    parts.push(state === 'CURRENT' || state === 'PENDING'
      ? `${sigs.length} ${label} — ${sigs.map((sig) => `${who(sig.signerId)} (r${sig.revision}, ${JSON.stringify(sig.passkeyLabel)}${state === 'PENDING' ? ', first passkey in its window' : ''})`).join(', ')}`
      : `${sigs.length} ${label}`);
  }
  const problems = status.integrityProblems
    ? `${status.integrityProblems} integrity problem${status.integrityProblems === 1 ? '' : 's'} (a signature record failed verification)`
    : '';
  return `Signatures: ${[parts.join('; '), problems].filter(Boolean).join(' · ')}`;
}

// #1610: one name/URN lookup per actor per batch read.
export const actorLabelCaches = new WeakMap<object, Map<string, Promise<string | null>>>();

/** The Worker (else Agent) behind a write, as `name (urn)`; '' when none. */
export async function actorMetaLine(
  client: typeof db,
  label: string,
  workerId: string | null,
  agentId: string | null,
  batch?: object,
): Promise<string> {
  const kind = workerId ? 'worker' : agentId ? 'agent' : null;
  const id = workerId ?? agentId;
  if (!kind || !id) return '';
  const lookup = async (): Promise<string | null> => {
    if (kind === 'worker') {
      const w = await client.worker.findUnique({
        where: { id }, select: { name: true, slug: true, app: { select: { urn: true } } },
      });
      if (!w) return null;
      let urn: string | null = null;
      try { urn = composeWorkerUrn(normalizeUrnForLookup(w.app.urn), w.slug); } catch { urn = null; }
      return urn ? `${w.name} (${urn})` : w.name;
    }
    const a = await client.agent.findUnique({ where: { id }, select: { name: true, urn: true } });
    return a ? `${a.name} (${safeCanonicalUrn('agent', a.urn)})` : null;
  };
  let pending: Promise<string | null>;
  if (batch) {
    let cache = actorLabelCaches.get(batch);
    if (!cache) { cache = new Map(); actorLabelCaches.set(batch, cache); }
    pending = cache.get(`${kind}:${id}`) ?? lookup();
    cache.set(`${kind}:${id}`, pending);
  } else {
    pending = lookup();
  }
  const name = await pending;
  return name ? `${label}: ${kind} ${name}` : '';
}

/** #1885 — an inherited node's read row: its content, without its edges or the people behind it. */
export function inheritedReadRow<T extends ReadProjectionNode>(node: T): T {
  return {
    ...node,
    outgoingEdges: [],
    incomingEdges: [],
    createdByWorkerId: null,
    createdByAgentId: null,
    updatedByWorkerId: null,
    updatedByAgentId: null,
    authorshipKind: null,
    authoredByTask: null,
    authoredByRevision: null,
    authoredByHuman: null,
    authoredAt: null,
    approvedBy: null,
    approvedByInfo: null,
    mintedBy: null,
    mintedByInfo: null,
  };
}

/**
 * #1647 (cor:api:140:03, concealment): a readable near endpoint does not authorize returning an unreadable far
 * endpoint's metadata. Drops edges whose far node lives in another memory the caller cannot read, as if absent, so the
 * far URN, id and name never reach the projection. Same-memory edges ride the near node's own gate.
 * hadron-internal#79: the memory that holds the edge is asked the same way.
 */
export async function concealUnreadableEdgeEnds<N extends {
  memoryId: string;
  outgoingEdges: Array<{ memoryId: string; target: { memoryId: string } }>;
  incomingEdges: Array<{ memoryId: string; source: { memoryId: string } }>;
}>(auth: AuthContext | undefined, node: N): Promise<N> {
  const foreign = new Set<string>();
  for (const e of node.outgoingEdges) for (const id of [e.memoryId, e.target.memoryId]) if (id !== node.memoryId) foreign.add(id);
  for (const e of node.incomingEdges) for (const id of [e.memoryId, e.source.memoryId]) if (id !== node.memoryId) foreign.add(id);
  if (foreign.size === 0) return node;
  const readable = new Set<string>();
  if (auth) {
    for (const id of foreign) if (await canReadMemory(db, auth, id, EXPLICIT_REF)) readable.add(id);
  }
  const ok = (memoryId: string) => memoryId === node.memoryId || readable.has(memoryId);
  return {
    ...node,
    outgoingEdges: node.outgoingEdges.filter((e) => ok(e.memoryId) && ok(e.target.memoryId)),
    incomingEdges: node.incomingEdges.filter((e) => ok(e.memoryId) && ok(e.source.memoryId)),
  };
}

/**
 * #2610 / #3669 — the register entry's event code address
 * (`hrn:eventcode:<root>:<agent-slug>:<code>`) for the read projection's
 * `Event code URN:` line. Non-null only for a `register:<code>`
 * node in a LIVE Agent's system memory — the MCP spelling of Node.eventCodeUrn
 * (resolvers.types.ts), computed the same way so the two surfaces cannot drift:
 * null, never a throw, on an unemittable stored code atom; a `register:` loc in a
 * memory no live Agent holds names no entry.
 *
 * #2972 — entry-hood is `registerEntryCode`'s call: a NESTED `register:a:b` loc
 * is a writable namespace loc, not an entry, and nulls QUIETLY (no repair warn);
 * the null-and-log below is reachable only for a single-atom code the emitter
 * refuses.
 */
export async function eventCodeUrnForRegisterLoc(loc: string, memoryId: string): Promise<string | null> {
  const code = registerEntryCode(loc);
  if (code === null) return null;
  const agent = await db.agent.findFirst({
    where: { systemMemoryId: memoryId, deletedAt: null },
    select: { urn: true },
  });
  if (!agent) return null;
  try {
    return emitEventCodeUrnV2(agent.urn, code);
  } catch (err) {
    console.warn(
      `[Event code URN:] register code ${JSON.stringify(code)} in memory ${memoryId} is not ` +
        'emittable as an event code URN; omitting the line. The STORED loc needs repair — this is ' +
        'not a malformed caller request:',
      err,
    );
    return null;
  }
}

/**
 * The batch's event code addresses in ONE grouped agent lookup (the per-node
 * `Event code URN:` line needs the holding Agent's urn, and cor:api:040:01 makes the
 * batch projection the same thing as the single read's). Absent from the map —
 * like a null from the single-node path — means no line. #2972: only
 * single-atom `register:` locs are entries (`registerEntryCode`); a nested
 * `register:a:b` loc never reaches the emitter, so it can neither warn nor
 * render a line.
 */
export async function batchEventCodeUrns(nodes: ReadProjectionNode[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const entries = nodes.filter((n) => registerEntryCode(n.loc) !== null);
  if (!entries.length) return out;
  const agents = await db.agent.findMany({
    where: { systemMemoryId: { in: [...new Set(entries.map((n) => n.memoryId))] }, deletedAt: null },
    select: { systemMemoryId: true, urn: true },
  });
  const urnByMemory = new Map(agents.map((a) => [a.systemMemoryId as string, a.urn]));
  for (const n of entries) {
    const agentUrn = urnByMemory.get(n.memoryId);
    if (!agentUrn) continue; // no live Agent holds this memory — no line
    const code = registerEntryCode(n.loc) as string; // non-null: the filter kept only entries
    try {
      out.set(n.id, emitEventCodeUrnV2(agentUrn, code));
    } catch {
      out.set(n.id, null); // unemittable stored code — same posture as the single read
    }
  }
  return out;
}

/** #3659: Node.validationTasks as a read line. No line when the set does not apply to this node. */
export function validationTasksLine(set: ValidationTaskSet | undefined): string {
  if (!set) return '';
  if (set.state === 'NOT_CONFIGURED') return 'Validation tasks: none configured';
  if (set.state === 'READY') return `Validation tasks: ${set.tasks.map((t) => `${t.taskRef} @ revision ${t.revision}`).join(', ')}`;
  return `Validation tasks: ${set.state.toLowerCase()}`;
}

export async function renderNodeReadProjection(
  node: ReadProjectionNode,
  scope: 'content' | 'abstract' | 'all',
  opts: {
    locked?: boolean;
    encryptedMemory?: boolean;
    auth?: AuthContext;
    batch?: {
      reports: ReadonlyMap<string, ReadValidationReport>;
      taskRefs: ReadonlyMap<string, string | null>;
      humanNames: ReadonlyMap<string, string>;
      /** #1609 — comment counts per node, one grouped query for the batch. */
      feedback: ReadonlyMap<string, CommentCounts>;
      /** #1632 — signature status per node, one batched load. */
      signatures?: ReadonlyMap<string, NodeSignatureStatusView>;
      /** #2610 / #3669 — event code addresses per node, one batched agent lookup; absent = no line. */
      eventCodeUrns?: ReadonlyMap<string, string | null>;
    };
    memoryUrnOf?: (memoryId: string) => Promise<string>;
    /** #3659: this node's validation task set; absent means no line. Never set for an inherited read. */
    validationTasks?: ValidationTaskSet;
    /**
     * #5412 section 5: the node's memory is read only through a `branch` grant. Nothing outside the node is served: no edges
     * (Related / Referenced by), no action address, no attribution, validation, approval, mint, signature or feedback records.
     */
    viaBranch?: boolean;
  } = {},
): Promise<string> {
  if (opts.viaBranch) return renderBranchOnlyProjection(node, scope, opts);
  // #1885 (cor:dmo:050:14) — a node read through a child's effective system
  // memory is the base tenant's: its content is served, its edges and the
  // people and records behind it are not (resolvers.inheritedNode.ts has the
  // GraphQL side and the reasons). Stripped here, once, before any line reads them.
  const inheritedFrom = (node as { inheritedFrom?: InheritedFrom }).inheritedFrom;
  if (inheritedFrom) {
    // #1893 — its edges come through the child it was read through, resolved
    // like bare-loc links; never the base's raw edges.
    const via = inheritedFrom.via;
    const canRead = (memoryId: string) =>
      opts.auth ? canReadMemory(db, opts.auth, memoryId, EXPLICIT_REF) : Promise.resolve(false);
    const resolve = (direction: 'out' | 'in') => via
      ? resolveInheritedEdges(db, { nodeId: node.id, via, direction, canReadMemory: canRead, endpointMetadataOnly: true })
      : Promise.resolve([]);
    const [outgoing, incoming] = await Promise.all([resolve('out'), resolve('in')]);
    node = {
      ...inheritedReadRow(node),
      outgoingEdges: outgoing.map(({ edge, endpoint }) => ({ ...edge, target: endpoint })),
      incomingEdges: incoming.map(({ edge, endpoint }) => ({ ...edge, source: endpoint })),
    } as typeof node;
  }
  node = await concealUnreadableEdgeEnds(opts.auth, node);
  const revision = node.revSeq;
  const memoryUrnOf = opts.memoryUrnOf ?? memoizedMemoryUrnLookup();
  const { urn, fellBack: urnFellBack } = await nodeUrnResult(node.loc, node.memoryId, memoryUrnOf);
  const outgoingLines = await Promise.all(
    node.outgoingEdges.map(async (e) => {
      const targetUrn = await nodeUrn(e.target.loc, e.target.memoryId, memoryUrnOf);
      // #322: surface the target's stable PK alongside the URN so callers can
      // reference it by id (immutable across move/rename) instead of the URN.
      return `  - ${targetUrn} (id: ${e.target.id}) (${e.target.name}) — ${e.name ?? e.loc}${governedKindAnnotation(e.governedKind)}`;
    }),
  );
  const incomingLines = await Promise.all(
    node.incomingEdges.map(async (e) => {
      const sourceUrn = await nodeUrn(e.source.loc, e.source.memoryId, memoryUrnOf);
      return `  - ${sourceUrn} (id: ${e.source.id}) (${e.source.name}) — ${e.name ?? e.loc}${governedKindAnnotation(e.governedKind)}`;
    }),
  );

  const hasContent = !!(node.content && node.content.length > 0);
  const hasAbstract = !!(node.abstract && node.abstract.length > 0);
  const isFallback = scope === 'content' && !hasContent && hasAbstract;

  // Spec 032 FR-010 — `Source: abstract-stale` marker. Encryption gate:
  // since spec 041 PR-2 the MCP read path decrypts when the session holds
  // the key — mcpDecryptOrMark flips the projection's isEncrypted to false
  // on success, so the predicate below runs on PLAINTEXT for unlocked
  // memories and is (correctly) skipped only while locked. Scope gate:
  // the marker only fires under scopes that surface the abstract (`abstract` /
  // `all`); the default `content` scope omits it (the abstract isn't in the
  // response).
  //
  // #1128 removed the `abstractOriginHash != null` guard this comment used to
  // describe as load-bearing. It WAS, when every row predated spec 032; it had
  // since become the reason a never-fingerprinted abstract could not be
  // flagged. The predicate now lives in isAbstractUnverified — ONE home for
  // all four surfaces — and arms on a missing fingerprint as well as a
  // disagreeing one. The encryption and scope gates stay here: they are
  // properties of this call, not of the node.
  const shouldCheckStale = scope === 'abstract' || scope === 'all';
  const includeStaleMarker =
    shouldCheckStale && !node.memory.isEncrypted && isAbstractUnverified(node, node.contentPresent === undefined ? undefined : { contentPresent: node.contentPresent });

  // #881: the node's portal URL, ready to hand a human. Emitted so no agent
  // ever *constructs* one — constructing means guessing which URN spelling
  // /app/u/<urn> resolves, and an agent that has been reading `::` forms all
  // session guesses wrong (see src/lib/portalUrl.ts). Omitted when no portal
  // origin is configured — and when the URN is the best-effort fallback for a
  // corrupt stored loc, since that string is unvalidated and could carry URL
  // structure (`/`, `?`, `#`) into the href. Same rule as a malformed base
  // URL: a link that points somewhere other than the node is worse than none.
  const portalUrl = urnFellBack ? null : portalUrlForUrn(urn);

  // #2610 / #3669 — the entry's event code address (`hrn:eventcode:<root>:<agent-slug>:<code>`),
  // when this row IS one: a `register:<code>` node in a live Agent's system
  // memory. Address-class like the URL line (#1885 pin: content, served on an
  // inherited read too, keyed on the row's own — the holding base Agent's —
  // memory). Batched callers hand it in one grouped lookup (cor:api:040:01).
  const eventCodeUrn = opts.batch
    ? (opts.batch.eventCodeUrns?.get(node.id) ?? null)
    : await eventCodeUrnForRegisterLoc(node.loc, node.memoryId);

  // #1326: a source node may be readable while its author/validator task
  // lives in another tenant's memory. Resolve task addresses only after that
  // memory's own content gate; never print the stored task id as a fallback.
  const readableTask = async (id: string | null): Promise<string | null> => {
    if (!id || !opts.auth) return null;
    if (opts.batch) return opts.batch.taskRefs.get(id) ?? null;
    const task = await db.node.findUnique({
      where: { id }, select: { loc: true, memoryId: true, deletedAt: true },
    });
    if (!task || task.deletedAt || !(await canReadMemory(db, opts.auth, task.memoryId))) return null;
    return nodeUrn(task.loc, task.memoryId, memoryUrnOf);
  };
  let authorshipLine = '';
  if (node.authorshipKind === 'TASK') {
    const taskRef = await readableTask(node.authoredByTask);
    authorshipLine = taskRef && node.authoredByRevision != null
      ? `Authored by task: ${taskRef} @ revision ${node.authoredByRevision}`
      : 'Authored by task: restricted';
  } else if (node.authorshipKind === 'HUMAN' && node.authoredByHuman) {
    const handle = opts.batch
      ? opts.batch.humanNames.get(node.authoredByHuman)
      : (await db.user.findFirst({
          where: { id: node.authoredByHuman, deletedAt: null }, select: { handle: true },
        }))?.handle;
    authorshipLine = handle ? `Authored by human: ${userUrn(handle)}` : 'Authored by human';
  }
  const report = opts.batch
    ? (opts.batch.reports.get(node.id) ?? null)
    : await db.nodeContentValidationReport.findFirst({
        where: { nodeId: node.id, memoryId: node.memoryId, nodeRevSeq: { lte: revision } },
        orderBy: [{ nodeRevSeq: 'desc' }, { reportedAt: 'desc' }, { id: 'desc' }],
      });
  const validationState = nodeContentValidationState(revision, report);
  const validatorRef = report ? await readableTask(report.validationTaskId) : null;
  const validationLine = inheritedFrom
    // The base's report names its validator and records: state only (P2-2).
    ? `Validation: ${validationState.toLowerCase()}`
    : report
    ? `Validation: ${validationState.toLowerCase()} (node revision ${report.nodeRevSeq}; validator ${validatorRef ? `${validatorRef} @ revision ${report.validationTaskRevSeq}` : 'restricted'})`
    : 'Validation: unvalidated';

  // #1591: the approval line. Approver by handle when a user is known, else
  // the stored principal info.
  let approvalLine = opts.encryptedMemory ? 'Approval: not applicable (encrypted memory)' : `Approval: not approved (r${revision})`;
  if (!opts.encryptedMemory && node.approvedRevNo != null && node.approvedAt && node.approvalHash !== null) {
    const handle = node.approvedBy
      ? (opts.batch
        ? opts.batch.humanNames.get(node.approvedBy)
        : (await db.user.findFirst({ where: { id: node.approvedBy, deletedAt: null }, select: { handle: true } }))?.handle)
      : null;
    // userUrn is null for a grandfathered, non-URN-legal handle (@copilot, PR #1592).
    const approver = (handle ? userUrn(handle) : null) ?? node.approvedByInfo ?? 'a former user';
    const record = `r${node.approvedRevNo} by ${approver} at ${node.approvedAt.toISOString()}`;
    // #1611: valid until the hashed text changes; metadata-only revisions keep it.
    approvalLine = node.contentRevSeq <= node.approvedRevNo
      ? `Approval: approved ${record}${node.approvedRevNo === revision ? '' : ` (text unchanged through r${revision})`}`
      : `Approval: not approved (r${revision}; last approved ${record})`;
  }

  if (inheritedFrom) {
    approvalLine = node.approvedRevNo != null && node.approvalHash !== null && node.contentRevSeq <= node.approvedRevNo
      ? `Approval: approved r${node.approvedRevNo}`
      : `Approval: not approved (r${revision})`;
  }

  // #1591: the mint line. A node backfilled as minted has no minted revision.
  let mintLine = opts.encryptedMemory ? 'Minted: not applicable (encrypted memory)' : 'Minted: no';
  if (!opts.encryptedMemory && node.mintedAt) {
    const at = node.mintedAt.toISOString();
    if (node.mintedRevNo == null) {
      mintLine = `Minted: at ${at} (backfilled)`;
    } else {
      const handle = node.mintedBy
        ? (opts.batch
          ? opts.batch.humanNames.get(node.mintedBy)
          : (await db.user.findFirst({ where: { id: node.mintedBy, deletedAt: null }, select: { handle: true } }))?.handle)
        : null;
      const minter = (handle ? userUrn(handle) : null) ?? node.mintedByInfo ?? 'a former user';
      mintLine = `Minted: r${node.mintedRevNo} at ${at} by ${minter}`;
    }
  }
  if (inheritedFrom) mintLine = node.mintedAt ? (node.mintedRevNo == null ? 'Minted: yes' : `Minted: r${node.mintedRevNo}`) : 'Minted: no';

  // #1632 (cor:dmo:130:06): the signatures line, beside Approval. An encrypted
  // node loads nothing (no hash-dependent work there).
  const signatureLine = inheritedFrom || !signingSurfacePolicy().signing
    ? ''
    : opts.encryptedMemory
    ? 'Signatures: not applicable (encrypted memory)'
    : renderSignatureLine(
      opts.batch?.signatures?.get(node.id) ?? (await loadSignatureStatuses(db, [node.id])).get(node.id)!,
      opts.batch?.humanNames,
    );

  // #1609: the unresolved-feedback cue (cor:dmo:110:07), so an agent reading a
  // node knows a discussion exists beside it without being told to look. The
  // counts are metadata (no comment text), and only live comments count — the
  // same predicate as Node.commentSummary. Omitted when there are none. A
  // comment read through the generic node tools says what it is instead.
  let feedbackLine = '';
  if (inheritedFrom) {
    // The base's comment threads are the base tenant's; none are shown.
  } else if (node.nodeType === COMMENT_NODE_TYPE) {
    feedbackLine = 'Feedback: this node is a comment — reader feedback on another node, not authoritative content (read it with hadron_get_comment)';
  } else {
    const counts = opts.batch ? opts.batch.feedback.get(node.id) : (await openThreadCounts(db, [node.id])).get(node.id);
    if (counts && counts.comments > 0) {
      feedbackLine = `Feedback: ${counts.openThreads} open thread${counts.openThreads === 1 ? '' : 's'}, `
        + `${counts.resolvedThreads} resolved, ${counts.comments} comment${counts.comments === 1 ? '' : 's'} — `
        + 'reader feedback beside this node, not part of its content (read with hadron_list_comments)';
    }
  }

  // #1610: the Worker (else the Agent) behind the node's creation and its
  // last authored edit. Omitted when none was; the user is not repeated here.
  const createdByLine = await actorMetaLine(db, 'Created by', node.createdByWorkerId, node.createdByAgentId, opts.batch);
  const updatedByLine = await actorMetaLine(db, 'Last edited by', node.updatedByWorkerId, node.updatedByAgentId, opts.batch);

  // #186: surface nodeType so callers can tell `parent` from `info`.
  const meta = [
    `**${node.name}**`,
    urn,
    // #322: the node's stable PK. URNs are mutable (move/rename changes the
    // loc), so edges/replies created against a URN break when it changes;
    // the id never does. Surfaced so callers can prefer it as the reference.
    `ID: ${node.id}`,
    `Revision: ${revision}`,
    portalUrl ? `URL: ${portalUrl}` : '',
    // #3669 gate decision 4: user-facing text says event code.
    eventCodeUrn ? `Event code URN: ${eventCodeUrn}` : '',
    inheritedFrom
      ? `Inherited from: ${emitEntityUrnV2('agent', inheritedFrom.agentUrn)} (a base of the Agent read; its edges and records are not shown)`
      : '',
    authorshipLine,
    validationLine,
    validationTasksLine(opts.validationTasks),
    approvalLine,
    await signatureLine,
    mintLine,
    feedbackLine,
    createdByLine,
    updatedByLine,
    node.description ? `> ${node.description}` : '',
    `Type: ${node.nodeType}`,
    // #1201 (@codex P2, PR #1203). Without these a governed node reads as an
    // ordinary one, so a caller cannot tell which door applies until a write
    // fails — the field would not round-trip through the primary agent API it
    // is written from. Omitted when unset, like every other optional meta line;
    // `Runnable:` only when true, matching the frontmatter convention that
    // false and null are one state.
    node.role ? `Role: ${node.role}` : '',
    node.isRunnable ? 'Runnable: true' : '',
    opts.locked
      ? 'Locked: encrypted memory — call hadron_unlock_memory to read/write its content (spec 041)'
      : '',
    isFallback ? 'Source: abstract-fallback' : '',
    includeStaleMarker ? 'Source: abstract-stale' : '',
    node.tags.length ? `Tags: ${node.tags.join(', ')}` : '',
    node.seq !== null ? `Seq: ${node.seq}` : '',
    node.properties ? `Properties: ${JSON.stringify(node.properties)}` : '',
    node.data ? `Data: ${JSON.stringify(node.data)}` : '',
    outgoingLines.length ? `Related:\n${outgoingLines.join('\n')}` : '',
    incomingLines.length ? `Referenced by:\n${incomingLines.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return applyReadResponseMatrix(meta, scope, node);
}

/**
 * Response matrix: spec cor:api:020:03. The ONE place the body of a node read is laid out under `scope`, shared by the full
 * projection and {@link renderBranchOnlyProjection} (#5500 item 13), so the two cannot drift apart.
 *   - `abstract`: meta + abstract (no `---`, no body); meta alone when the abstract is null.
 *   - `all`: meta + abstract + `---` + content; each part only when present (only abstract: no `---`; neither: meta alone).
 *   - `content` (default): body is content, else the abstract (fallback), else empty (byte-identical pre-spec when both are null).
 */
function applyReadResponseMatrix(
  meta: string,
  scope: 'content' | 'abstract' | 'all',
  node: { abstract: string | null; content: string | null },
): string {
  // Derived here from the node and the scope (#5500 BLIND F9), never passed in, so a caller cannot disagree with the matrix.
  const hasContent = !!(node.content && node.content.length > 0);
  const hasAbstract = !!(node.abstract && node.abstract.length > 0);
  const isFallback = scope === 'content' && !hasContent && hasAbstract;
  if (scope === 'abstract') return hasAbstract ? `${meta}\n\n${node.abstract}` : meta;
  if (scope === 'all') {
    const parts: string[] = [meta];
    if (hasAbstract) parts.push(node.abstract!);
    if (hasContent) parts.push(`---\n\n${node.content}`);
    return parts.join('\n\n');
  }
  const body = hasContent ? node.content! : isFallback ? node.abstract! : '';
  return meta + '\n\n---\n\n' + body;
}

/**
 * #5412 section 5: the projection of a node read only through a `branch` grant. The node's own columns and its address, nothing
 * else: no Related / Referenced by (edges reach nodes outside the branch), no action address, and none of the records kept about
 * the memory's revisions and people (authorship, validation, approval, mint, signatures, feedback, created/edited by). The body
 * matrix (cor:api:020:03) and the abstract markers are the full projection's, so a reader sees the same shape minus those lines.
 */
export async function renderBranchOnlyProjection(
  node: ReadProjectionNode,
  scope: 'content' | 'abstract' | 'all',
  opts: { locked?: boolean; memoryUrnOf?: (memoryId: string) => Promise<string> },
): Promise<string> {
  const memoryUrnOf = opts.memoryUrnOf ?? memoizedMemoryUrnLookup();
  const { urn, fellBack } = await nodeUrnResult(node.loc, node.memoryId, memoryUrnOf);
  const portalUrl = fellBack ? null : portalUrlForUrn(urn);
  const hasContent = !!(node.content && node.content.length > 0);
  const hasAbstract = !!(node.abstract && node.abstract.length > 0);
  const isFallback = scope === 'content' && !hasContent && hasAbstract;
  const includeStaleMarker = (scope === 'abstract' || scope === 'all') && !node.memory.isEncrypted
    && isAbstractUnverified(node, node.contentPresent === undefined ? undefined : { contentPresent: node.contentPresent });
  const meta = [
    `**${node.name}**`,
    urn,
    `ID: ${node.id}`,
    `Revision: ${node.revSeq}`,
    portalUrl ? `URL: ${portalUrl}` : '',
    'Read through: a branch of this memory (its links, records and the rest of the memory are not shown)',
    node.description ? `> ${node.description}` : '',
    `Type: ${node.nodeType}`,
    node.role ? `Role: ${node.role}` : '',
    node.isRunnable ? 'Runnable: true' : '',
    opts.locked ? 'Locked: encrypted memory — call hadron_unlock_memory to read/write its content (spec 041)' : '',
    isFallback ? 'Source: abstract-fallback' : '',
    includeStaleMarker ? 'Source: abstract-stale' : '',
    node.tags.length ? `Tags: ${node.tags.join(', ')}` : '',
    node.seq !== null ? `Seq: ${node.seq}` : '',
    node.properties ? `Properties: ${JSON.stringify(node.properties)}` : '',
    node.data ? `Data: ${JSON.stringify(node.data)}` : '',
  ].filter(Boolean).join('\n');
  return applyReadResponseMatrix(meta, scope, node);
}
