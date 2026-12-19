/**
 * The request screen of the batch classification update (`updateNodes` / `hadron_update_nodes`, hadron-server#332,
 * Holger's QJD answer B).
 *
 * ONE shared patch (`nodeType`, `tags`, `objectType`, `seq`) is applied to an explicit list of nodes. Everything judged
 * here is a fact about the REQUEST, never about a node: it runs before any read, so a refusal here discloses nothing
 * about any node and a caller cannot use it to probe one (cor:api:140:02). What a node's own gates say is reported per
 * node by the resolver, as `SKIPPED` / `UNAVAILABLE`.
 *
 * The cap mirrors the batched read's (`BATCH_READ_MAX_NODES`, `batchRead.ts`), with a smaller figure: a write holds a
 * row lock and writes a revision per node. The figure and the code name are tunable operational choices (Proposed in
 * the spec), not law.
 */
import { GraphQLError } from 'graphql';
import { assertStorableText } from '../../../shared/lib/unstorableTextInput.js';
import { isId } from '../../../shared/lib/entityRef/shape.js';
import { assertFullyQualifiedUrn, parseUrnInput, UrnNotQualifiedError, validateUrnType } from '../../../shared/lib/urn.js';
import { splitNodeUrnTolerant } from './splitNodeUrnTolerant.js';
import type { AuthoredWithInput } from './taskUsed.js';
import { REV_LABEL_MAX_LEN } from './nodeRevisionSnapshot.js';

/** The most nodes one `updateNodes` call takes. Read per call, like `BATCH_READ_MAX_NODES`. */
export const BATCH_UPDATE_MAX_NODES = 50;

/** The closed list of fields a batch may change (the 2026-10-31 option (b), ruled by QJD B). */
export const BATCH_UPDATE_PATCH_FIELDS = ['nodeType', 'tags', 'objectType', 'seq'] as const;

export interface NodeClassificationPatch {
  nodeType?: string;
  tags?: string[];
  /** `null` clears. */
  objectType?: string | null;
  /** `null` clears. */
  seq?: number | null;
}

export interface UpdateNodesRequest {
  nodes: string[];
  patch: NodeClassificationPatch;
  reason: string;
  dryRun?: boolean | null;
  /** #7040 — ONE claim for the whole batch, judged at the door and carried by every node's write. */
  authoredWith?: AuthoredWithInput | null;
}

export type UpdateNodesStatus = 'UPDATED' | 'WOULD_UPDATE' | 'UNCHANGED' | 'UNAVAILABLE' | 'SKIPPED';

export interface UpdateNodesEntry {
  ref: string;
  status: UpdateNodesStatus;
  /** Set only on `SKIPPED`: the code the single update would refuse that node with. */
  reason?: string;
  /** Set only on `UPDATED`: the node's new revision number. */
  revision?: number;
}

const badInput = (message: string, extra?: Record<string, unknown>) =>
  new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT', ...extra } });

/**
 * Judge the whole request before any read. Returns the patch reduced to the fields that were supplied.
 * Order: the list's size (the caller's own number, so it needs no read), then the fields, then each reference's shape.
 */
export function screenUpdateNodesRequest(input: UpdateNodesRequest): { nodes: string[]; patch: NodeClassificationPatch; reason: string } {
  const { nodes, patch, reason } = input ?? ({} as UpdateNodesRequest);
  if (!Array.isArray(nodes)) throw badInput('updateNodes: `nodes` must be a list of node references.', { field: 'nodes' });
  if (nodes.length > BATCH_UPDATE_MAX_NODES) {
    // cor:api:040:02's loud cap: it names the cap AND the requested count, which is the caller's own number.
    throw new GraphQLError(
      `updateNodes: ${nodes.length} nodes exceeds the ${BATCH_UPDATE_MAX_NODES}-node cap. Split into smaller calls; the batch update does not silently truncate.`,
      { extensions: { code: 'NODE_BATCH_TOO_LARGE', max: BATCH_UPDATE_MAX_NODES, count: nodes.length } },
    );
  }
  if (nodes.length === 0) throw badInput('updateNodes: `nodes` is empty; name at least one node.', { field: 'nodes' });

  if (typeof reason !== 'string' || reason.trim() === '') {
    throw badInput('updateNodes: `reason` is required.', { field: 'reason' });
  }
  if (reason.length > REV_LABEL_MAX_LEN) {
    throw badInput(`updateNodes: \`reason\` exceeds the ${REV_LABEL_MAX_LEN}-character cap.`, { field: 'reason', max: REV_LABEL_MAX_LEN });
  }

  if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw badInput('updateNodes: `patch` is required.', { field: 'patch' });
  }
  const allowed = new Set<string>(BATCH_UPDATE_PATCH_FIELDS);
  for (const key of Object.keys(patch)) {
    if ((patch as Record<string, unknown>)[key] === undefined) continue;
    if (!allowed.has(key)) {
      throw badInput(
        `updateNodes: \`${key}\` cannot be changed in a batch. A batch changes ${BATCH_UPDATE_PATCH_FIELDS.join(', ')} only; use updateNode for a single node's other fields.`,
        { field: key },
      );
    }
  }
  const clean: NodeClassificationPatch = {};
  if (patch.nodeType !== undefined) {
    if (typeof patch.nodeType !== 'string' || patch.nodeType.trim() === '') {
      throw badInput('updateNodes: `nodeType` must be a non-empty string.', { field: 'nodeType' });
    }
    clean.nodeType = patch.nodeType;
  }
  if (patch.tags !== undefined) {
    if (!Array.isArray(patch.tags) || patch.tags.some((t) => typeof t !== 'string')) {
      throw badInput('updateNodes: `tags` must be a list of strings (it replaces the whole set; [] clears it).', { field: 'tags' });
    }
    clean.tags = patch.tags;
  }
  if (patch.objectType !== undefined) {
    if (patch.objectType !== null && typeof patch.objectType !== 'string') {
      throw badInput('updateNodes: `objectType` must be a string or null.', { field: 'objectType' });
    }
    clean.objectType = patch.objectType;
  }
  if (patch.seq !== undefined) {
    if (patch.seq !== null && !(Number.isSafeInteger(patch.seq) && Math.abs(patch.seq as number) <= 2147483647)) {
      throw badInput('updateNodes: `seq` must be a 32-bit integer or null.', { field: 'seq' });
    }
    clean.seq = patch.seq;
  }
  if (Object.keys(clean).length === 0) {
    throw badInput(`updateNodes: the patch is empty; supply at least one of ${BATCH_UPDATE_PATCH_FIELDS.join(', ')}.`, { field: 'patch' });
  }
  // The shared typed refusal for text a NUL or an unpaired surrogate would make unstorable (#4096), once for the whole call.
  assertStorableText({ nodeType: clean.nodeType, objectType: clean.objectType ?? undefined, tags: clean.tags, reason });

  // Identical strings are judged on the literal text, before any read. Two DIFFERENT references that resolve to one
  // node (a PK and a URN, an old address and the current one) are only known after resolution; the resolver answers
  // them per node and never refuses the call, so the call cannot confirm that a node exists (cor:api:140:02).
  const seen = new Set<string>();
  for (let i = 0; i < nodes.length; i++) {
    const ref = nodes[i];
    if (typeof ref !== 'string' || ref === '') throw badInput(`updateNodes: each node reference must be a non-empty string (the ref at index ${i}).`, { field: 'nodes', index: i });
    if (seen.has(ref)) throw badInput(`updateNodes: a node is named twice under the same reference (the ref at index ${i}).`, { field: 'nodes', index: i });
    seen.add(ref);
  }
  for (let i = 0; i < nodes.length; i++) {
    const ref = nodes[i];
    if (isId(ref)) continue;
    const typeErr = validateUrnType(parseUrnInput(ref), 'node');
    if (typeErr) throw badInput(`updateNodes: ${typeErr} (the ref at index ${i})`, { index: i });
    try {
      assertFullyQualifiedUrn(ref, 'node');
      splitNodeUrnTolerant(ref);
    } catch (e) {
      if (!(e instanceof UrnNotQualifiedError)) throw e;
      if (e.parseCause?.reason === 'federation-not-supported') throw e;
      throw new GraphQLError(
        `updateNodes: the ref is not fully qualified (expected an id or hrn:node:<root>:<memory>:<loc>) (the ref at index ${i})`,
        { extensions: { code: 'URN_NOT_QUALIFIED', expectedType: 'node', index: i } },
      );
    }
  }
  return { nodes, patch: clean, reason };
}
