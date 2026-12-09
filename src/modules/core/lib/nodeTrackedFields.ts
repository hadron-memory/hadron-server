/**
 * Which node fields a revision tracks, and which of them make an authored edit (#6153: cut out of
 * `nodeRevisionSnapshot.ts`, unchanged, so that the composition can hand the second set to the database client
 * without loading the snapshot code and everything it imports).
 *
 * This file imports nothing at run time. `nodeRevisionSnapshot.ts` re-exports both names.
 */
import type { SnapshotSourceNode } from './nodeRevisionSnapshot.js';

/**
 * Node fields eligible for the `changes` array — the versioned content
 * fields plus the addressing fields a move touches. Deliberately excludes
 * operational/derived columns (embedding*, tokens, contentHash) and audit
 * stamps, matching what the snapshot itself carries.
 */
export const TRACKED_NODE_FIELDS = [
  'memoryId',
  'loc',
  'name',
  'alias',
  'description',
  'abstract',
  'content',
  'tags',
  'nodeType',
  // #725's collection discriminator. It was captured by the snapshot and
  // restored by restorableNodeFields, but missing here — so an overwrite that
  // changed ONLY objectType recorded an empty `changes` (PR #977 review,
  // Copilot). Every diff caller already passes it.
  'objectType',
  // Spec 032's staleness fingerprint. Same defect as objectType above, found
  // the same way (PR #1127 review, Codex): captured by the snapshot and
  // restored by restorableNodeFields, but absent here — so an update that
  // changed ONLY the hash recorded an empty `changes`. #1126's
  // `abstractStillAccurate` is exactly such an update, and it SUPPRESSES a
  // correctness check, so a revision that does not name it hides the one
  // thing a reader of the history would want to see.
  'abstractOriginHash',
  'isLink',
  'properties',
  'data',
  'seq',
  'isRunnable',
  // #1201 — a role change must show in `changes`, because CLEARING a governed
  // role is the escalation #1202 exists for and an empty diff would hide it.
  'role',
  'llmModel',
  'aiAgent',
  'authorshipKind',
  'authoredByTask',
  'authoredByRevision',
  'authoredByHuman',
  'authoredAt',
] as const satisfies readonly (keyof SnapshotSourceNode)[];

/**
 * #1610 — the node fields whose write makes an AUTHORED edit, which stamps
 * `updatedByWorkerId` / `updatedByAgentId` (`shared/integrations/db/client.ts`, through the slot `authoredNodeFields` of `shared/integrations/db/needs.ts`).
 * TRACKED_NODE_FIELDS minus the authorship stamps: the lazy reconcile clears
 * those on a READ, and a reader must never become the node's editor.
 */
export const ATTRIBUTED_NODE_FIELDS: ReadonlySet<string> = new Set(
  TRACKED_NODE_FIELDS.filter((field) => field !== 'authorshipKind' && !field.startsWith('authored')),
);

/** The filler of the database client's slot `authoredNodeFields` (`src/composition/hooks.ts`). */
export function authoredNodeFields(): ReadonlySet<string> {
  return ATTRIBUTED_NODE_FIELDS;
}
