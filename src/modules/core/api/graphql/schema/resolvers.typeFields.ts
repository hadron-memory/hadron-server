// The field resolvers of core's own types that core's resolver files share with the type map:
// a node's URN, a revision editor's public identity, a node's content-validation state. Moved here from
// src/composition/api/graphql/schema/resolvers.types.ts with no statement changed (#6153); the type map
// there imports them back.
import { Prisma, type NodeContentValidationAuthorCheck, type NodeContentValidationOutcome } from '../../../../../generated/prisma/index.js';
import { emitNodeUrnV2, bestEffortFlatNodeUrn } from '../../../../../shared/lib/urnEmit.js';
import { isId } from '../../../../../shared/lib/entityRef/shape.js';
import { userUrn } from '../../../../auth/lib/userHandle.js';
import { NODE_URN_FALLBACK_EVENT, nodeUrnFallbackEvent } from '../../../lib/nodeUrnDiagnostic.js';
import { nodeContentValidationState } from '../../../lib/nodeContentValidation.js';
import { type Context, getAccessibleMemoryIds, loadMemoryUrn } from './resolvers.helpers.js';

/**
 * #481 — the fully-qualified node URN, composed server-side so every
 * Node-returning surface carries it (the extension's URN chip + run-via-URN
 * light up without a client release). Uses the preloaded relation's urn when a
 * resolver already included it (guarding against partial selects that omit
 * urn), else the request-memoized memory-urn loader.
 *
 * Shared by `Node.urn` and `Node.portalUrl` (#881) so a node's URN and the link
 * that opens it are always the same string.
 */
export async function resolveNodeUrnField(
  n: {
    loc: string;
    memoryId: string;
    memory?: { urn?: string } | null;
    /** #3927: the node's own id, ONLY from a caller that already holds it (the Node fields). Diagnostics only. */
    nodeId?: string | null;
  },
  ctx: Context,
): Promise<string> {
  const memUrn =
    (typeof n.memory?.urn === 'string' ? n.memory.urn : null) ??
    (await loadMemoryUrn(ctx, n.memoryId));
  // The field is String! — never null it. A missing memory row is corrupt
  // data; a canonicalization failure falls back to a raw compose (same
  // serve-and-log posture as safeCanonicalUrn).
  if (!memUrn) return `hrn:node:unknown:${n.loc}`;
  try {
    return emitNodeUrnV2(memUrn, n.loc);
  } catch (err) {
    // #3927: one closed-schema event; no raw memory urn, loc or exception text (see nodeUrnDiagnostic.ts).
    console.warn(NODE_URN_FALLBACK_EVENT, nodeUrnFallbackEvent({ memoryId: n.memoryId, nodeId: n.nodeId, memUrn, loc: n.loc, err }));
    // Best-effort flat-v2 fallback (single colon, never throws). Do NOT run
    // the stored urn back through a canonicalizer here — it can itself throw
    // on the same malformed value, defeating the serve-and-log posture of
    // this non-null field.
    return bestEffortFlatNodeUrn('node', memUrn, n.loc);
  }
}

/**
 * Resolve one editor/approver candidate string to public identifiers:
 * 'github:<login>' matches the linked GitHub username case-insensitively;
 * 'email:<addr>' matches the account email case-insensitively; 'app:<id>'
 * is a non-user principal by construction (zero I/O); 'user:<id>' and a
 * bare ID-shaped value (isId — legacy reasons/commit messages never match)
 * look up the User PK. Returns { handle, urn } — never name/email/any PII.
 */
async function lookupRevisionEditorCandidate(
  ctx: Context,
  cand: string,
): Promise<{ handle: string; urn: string | null } | null> {
  let user: { handle: string | null } | null = null;
  if (cand.startsWith('app:')) {
    return null; // App-key principal — can never be a user.
  } else if (cand.startsWith('github:')) {
    const login = cand.slice('github:'.length);
    if (!login) return null;
    user = await ctx.db.user.findFirst({
      where: { githubUsername: { equals: login, mode: 'insensitive' }, deletedAt: null },
      select: { handle: true },
    });
  } else if (cand.startsWith('email:')) {
    const addr = cand.slice('email:'.length);
    if (!addr) return null;
    user = await ctx.db.user.findFirst({
      where: { email: { equals: addr, mode: 'insensitive' }, deletedAt: null },
      select: { handle: true },
    });
  } else {
    const id = cand.startsWith('user:') ? cand.slice('user:'.length) : cand;
    if (!isId(id)) return null; // shared ID-shape predicate (entityRef/shape)
    user = await ctx.db.user.findFirst({
      where: { id, deletedAt: null },
      select: { handle: true },
    });
  }
  if (!user?.handle) return null;
  return { handle: user.handle, urn: userUrn(user.handle) };
}

/**
 * Resolve a revision editor/approver candidate list (#617/#619/#620): first
 * candidate that resolves to a live, handle-bearing user wins. A node's
 * history overwhelmingly repeats the same few editor strings, so lookups are
 * memoized per request on the Context (same pattern as loadMemoryUrn /
 * loadEdgeEndpointNode) — a 50-row history costs one query per DISTINCT
 * candidate, negative results included.
 */
export function resolveRevisionEditor(
  ctx: Context,
  candidates: Array<string | null | undefined>,
): Promise<{ handle: string; urn: string | null } | null> {
  const cache = (ctx.revisionEditorCache ??= new Map<
    string,
    Promise<{ handle: string; urn: string | null } | null>
  >());
  const lookup = (cand: string) => {
    let pending = cache.get(cand);
    if (!pending) {
      pending = lookupRevisionEditorCandidate(ctx, cand);
      cache.set(cand, pending);
    }
    return pending;
  };
  return (async () => {
    for (const cand of candidates) {
      if (!cand) continue;
      const hit = await lookup(cand);
      if (hit) return hit;
    }
    return null;
  })();
}

export async function resolveContentValidation(
  state: { id?: string; nodeId?: string; memoryId?: string | null; revSeq?: number; revNo?: number | null },
  ctx: Context,
) {
  const nodeRevision = state.revSeq ?? state.revNo;
  if (nodeRevision == null) return { state: 'UNVALIDATED', latestReport: null };
  const nodeId = state.nodeId ?? state.id;
  if (!nodeId) return { state: 'UNVALIDATED', latestReport: null };
  // Legacy snapshots lacked memoryId. Their parent query already gated the
  // current memory; use that only for this legacy case.
  const memoryId = state.memoryId ?? (await ctx.db.node.findUnique({
    where: { id: nodeId }, select: { memoryId: true },
  }))?.memoryId;
  if (!memoryId) return { state: 'UNVALIDATED', latestReport: null };
  // A report captured in another memory is not exposed by moving the node.
  // GraphQL resolves list siblings concurrently, so collect their report and
  // task lookups into one request-scoped query per event-loop turn.
  const { report, taskRef } = await loadValidationReport(ctx, nodeId, memoryId, nodeRevision);
  if (!report) return { state: 'UNVALIDATED', latestReport: null };
  return {
    state: nodeContentValidationState(nodeRevision, report),
    latestReport: {
      nodeRevision: report.nodeRevSeq,
      validationTaskRef: taskRef,
      validationTaskRevision: taskRef ? report.validationTaskRevSeq : null,
      outcome: report.outcome,
      reportedAt: report.reportedAt,
      authorCheck: report.authorCheck,
    },
  };
}

type ValidationReportRow = {
  requestKey: string;
  nodeRevSeq: number;
  validationTaskId: string;
  validationTaskRevSeq: number;
  outcome: NodeContentValidationOutcome;
  reportedAt: Date;
  authorCheck: NodeContentValidationAuthorCheck | null;
};
type ValidationLookup = { report: ValidationReportRow | null; taskRef: string | null };
type PendingValidation = {
  key: string;
  nodeId: string;
  memoryId: string;
  revision: number;
  resolve: (value: ValidationLookup) => void;
  reject: (reason: unknown) => void;
  promise: Promise<ValidationLookup>;
};
const validationBatches = new WeakMap<Context, { pending: Map<string, PendingValidation>; scheduled: boolean }>();

/** Batch latest-report and readable-task projections across sibling Node fields. */
function loadValidationReport(ctx: Context, nodeId: string, memoryId: string, revision: number): Promise<ValidationLookup> {
  let batch = validationBatches.get(ctx);
  if (!batch) {
    batch = { pending: new Map(), scheduled: false };
    validationBatches.set(ctx, batch);
  }
  const key = JSON.stringify([nodeId, memoryId, revision]);
  const existing = batch.pending.get(key);
  if (existing) return existing.promise;
  let resolve!: PendingValidation['resolve'];
  let reject!: PendingValidation['reject'];
  const promise = new Promise<ValidationLookup>((res, rej) => { resolve = res; reject = rej; });
  batch.pending.set(key, { key, nodeId, memoryId, revision, resolve, reject, promise });
  if (!batch.scheduled) {
    batch.scheduled = true;
    setImmediate(() => { void flushValidationBatch(ctx, batch!); });
  }
  return promise;
}

async function flushValidationBatch(
  ctx: Context,
  batch: { pending: Map<string, PendingValidation>; scheduled: boolean },
): Promise<void> {
  const pending = [...batch.pending.values()];
  batch.pending.clear();
  batch.scheduled = false;
  if (pending.length === 0) return;
  try {
    const values = Prisma.join(pending.map((item) => Prisma.sql`
      (${item.key}::text, ${item.nodeId}::text, ${item.memoryId}::text, ${item.revision}::integer)
    `));
    const reports = await ctx.db.$queryRaw<ValidationReportRow[]>(Prisma.sql`
      WITH wanted(request_key, node_id, memory_id, rev_seq) AS (VALUES ${values})
      SELECT w.request_key AS "requestKey", r.node_rev_seq AS "nodeRevSeq",
             r.validation_task_id AS "validationTaskId",
             r.validation_task_rev_seq AS "validationTaskRevSeq", r.outcome,
             r.reported_at AS "reportedAt", r.author_check AS "authorCheck"
      FROM wanted w
      JOIN LATERAL (
        SELECT node_rev_seq, validation_task_id, validation_task_rev_seq, outcome, reported_at, author_check
        FROM node_content_validation_reports
        WHERE node_id = w.node_id AND memory_id = w.memory_id AND node_rev_seq <= w.rev_seq
        ORDER BY node_rev_seq DESC, reported_at DESC, id DESC
        LIMIT 1
      ) r ON TRUE
    `);
    const byKey = new Map(reports.map((report) => [report.requestKey, report]));
    const taskIds = [...new Set(reports.map((report) => report.validationTaskId))];
    const tasks = taskIds.length === 0 ? [] : await ctx.db.node.findMany({
      where: { id: { in: taskIds }, deletedAt: null },
      select: { id: true, loc: true, memoryId: true },
    });
    // Use the GraphQL node-content gate, including active-session isolation.
    // One access fold replaces a per-report task-memory check.
    const accessible = tasks.length === 0 ? [] : await getAccessibleMemoryIds(ctx);
    const readable = new Set(accessible);
    const taskRefs = new Map(await Promise.all(tasks.map(async (task) => [
      task.id,
      readable.has(task.memoryId) ? await resolveNodeUrnField(task, ctx) : null,
    ] as const)));
    for (const item of pending) {
      const report = byKey.get(item.key) ?? null;
      item.resolve({ report, taskRef: report ? taskRefs.get(report.validationTaskId) ?? null : null });
    }
  } catch (error) {
    for (const item of pending) item.reject(error);
  }
}
