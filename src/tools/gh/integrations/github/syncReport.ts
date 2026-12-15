/** #1507: public sync-report DTO. Only source facts and fixed codes enter it. */
import type { IncludeRefusalCode } from '../../../../modules/core/lib/includes/writeIncludes.js';

import type { AttestationRefusalCode } from '../../../../modules/core/lib/authoringAttestation.js';
export type SyncReportKind = 'protected' | 'object_type_rejected' | 'undeclared_role' | 'attestation_refused' | 'invalid_include' | 'deferred' | 'held_move' | 'oversize' | 'reserved_key' | 'instruction_placement' | 'spec_placement';
// cor:int:010:01 / #3612: this reviewed set is fixed independently of producer types.
type SyncReportAttestationCode =
  | 'AUTHORING_ATTESTATION_MISSING' | 'AUTHORING_ATTESTATION_WRONG_TASK'
  | 'AUTHORING_ATTESTATION_STALE' | 'AUTHOR_TASK_BROKEN';
export type SyncReportVersion = 1 | 2 | 3 | 4 | 5 | 6;
export type SyncReportCode =
  | 'PROTECTED_LOC' | 'PROTECTED_COMMENT' | 'PROTECTED_BOOT_PROMPT' | 'PROTECTED_QUESTION'
  | 'OBJECT_TYPE_REJECTED' | 'ROLE_NOT_DECLARED' | SyncReportAttestationCode
  | 'INVALID_INCLUDE' | 'INCLUDE_CYCLE' | 'INCLUDE_TARGET_UNAVAILABLE'
  | 'ROW_CHANGED' | 'MOVE_HELD' | 'DESTINATION_PROTECTED' | 'NODE_CONTENT_TOO_LARGE'
  | 'JSON_KEY_RESERVED' | 'INSTRUCTION_ROLE_INVALID' | 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY'
  | 'SPEC_NOT_ALLOWED_IN_AGENT_MEMORY';
// #2369: an include refusal code outside this vocabulary would make the whole v1 report unusable (cor:int:010:01).
// Widening the admitted set without widening SyncReportCode fails `tsc` here, as the `true` becomes `never`.
const includeRefusalCodesAreReportable: [IncludeRefusalCode] extends [SyncReportCode] ? true : never = true;
void includeRefusalCodesAreReportable;
// A new producer code must be explicitly reviewed before it enters a report version.
const attestationRefusalCodesAreReportable: [AttestationRefusalCode] extends [SyncReportAttestationCode] ? true : never = true;
void attestationRefusalCodesAreReportable;

// Exhaustive version ledgers: widening either DTO vocabulary without classifying its
// reviewed wire version fails typecheck. Preserve v1 for every report it can express.
const kindVersion: Record<SyncReportKind, SyncReportVersion> = {
  protected: 1, object_type_rejected: 1, undeclared_role: 1,
  invalid_include: 1, deferred: 1, held_move: 1, attestation_refused: 2, oversize: 3,
  reserved_key: 4, // #5753 (cor:int:010:01, version 4 Proposed)
  instruction_placement: 5, // #6153 (needs its line in cor:int:010:01)
  spec_placement: 6, // #6228 (needs its line in cor:int:010:01)
};
const codeVersion: Record<SyncReportCode, SyncReportVersion> = {
  PROTECTED_LOC: 1, PROTECTED_COMMENT: 1, PROTECTED_BOOT_PROMPT: 1, PROTECTED_QUESTION: 1,
  OBJECT_TYPE_REJECTED: 1, ROLE_NOT_DECLARED: 1,
  INVALID_INCLUDE: 1, INCLUDE_CYCLE: 1, INCLUDE_TARGET_UNAVAILABLE: 1,
  ROW_CHANGED: 1, MOVE_HELD: 1, DESTINATION_PROTECTED: 1,
  AUTHORING_ATTESTATION_MISSING: 2, AUTHORING_ATTESTATION_WRONG_TASK: 2,
  AUTHORING_ATTESTATION_STALE: 2, AUTHOR_TASK_BROKEN: 2,
  NODE_CONTENT_TOO_LARGE: 3, // #5019
  JSON_KEY_RESERVED: 4, // #5753
  INSTRUCTION_ROLE_INVALID: 5, INSTRUCTION_NOT_IN_SYSTEM_MEMORY: 5, // #6153
  SPEC_NOT_ALLOWED_IN_AGENT_MEMORY: 6, // #6228
};
export interface SyncReportEntry {
  kind: SyncReportKind;
  loc: string;
  fromLoc?: string;
  code: SyncReportCode;
}
/** Maximum number of invalid-loc source ordinals in a committed report (#2365). */
export const MAX_INVALID_SOURCE_ITEMS = 50;

export interface SyncReport {
  version: SyncReportVersion;
  outcome: 'partial' | 'failed' | 'unknown';
  recordedAt: string;
  entries: SyncReportEntry[];
  code?: 'SYNC_FAILED' | 'BAD_USER_INPUT' | 'OWNER_LIMIT_REACHED';
  invalidSources?: { count: number; items: Array<{ ordinal: number; code: 'INVALID_LOC' }>; omitted: number };
}

/**
 * #1507 / cor:int:010:01: rebuild only the public projection. Unsupported
 * invalid-loc skips make completion unknown, retaining safe supported entries;
 * only a completion with no skips is clean. Never serialize messages or IDs.
 *
 * `invalidSourceCount` is the number of source paths skipped for an invalid loc. It is trusted
 * as given: the builder does not validate it, and the caller passes an array length, so it is a
 * non-negative integer in practice. With 0 (the default) there is no `invalidSources` field and
 * the outcome stays `partial`. With a count above 0 the report carries
 * `invalidSources: { count, items, omitted }` and the outcome is `unknown`:
 * - `count` is `invalidSourceCount` itself;
 * - `items` holds one `{ ordinal, code: 'INVALID_LOC' }` per skipped path, ordinals 1-based in
 *   the byte-sorted order of the skipped paths, capped at {@link MAX_INVALID_SOURCE_ITEMS} (50);
 *   the paths themselves are never included;
 * - `omitted` is `count` minus the items shown, so it is 0 up to 50 skips and `count - 50` above.
 * `version` is derived from `entries` alone, so invalid sources never raise it. The function
 * returns null only when there are no entries and the count is 0.
 */
export function committedSyncReport(entries: readonly SyncReportEntry[], now = new Date(), invalidSourceCount = 0, hasOtherUnsupportedSkips = false): string | null {
  if (entries.length === 0 && invalidSourceCount === 0 && !hasOtherUnsupportedSkips) return null;
  const publicEntries = entries.map(e => ({ kind: e.kind, loc: e.loc, ...(e.fromLoc === undefined ? {} : { fromLoc: e.fromLoc }), code: e.code }));
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  publicEntries.sort((a, b) => compare(a.loc, b.loc) || compare(a.kind, b.kind) || compare(a.fromLoc ?? '', b.fromLoc ?? '') || compare(a.code, b.code));
  const version = Math.max(1, ...publicEntries.map(e => Math.max(kindVersion[e.kind], codeVersion[e.code]))) as SyncReportVersion;
  // Ordinals are positions in byte-sorted skipped paths. All items have the same fixed code,
  // so only the count is needed to construct their projection; paths and IDs never enter it.
  const shown = Math.min(invalidSourceCount, MAX_INVALID_SOURCE_ITEMS);
  const invalidSources = invalidSourceCount === 0 ? {} : { invalidSources: {
    count: invalidSourceCount, items: Array.from({ length: shown }, (_, i) => ({ ordinal: i + 1, code: 'INVALID_LOC' as const })),
    omitted: invalidSourceCount - shown,
  } };
  return JSON.stringify({ version, outcome: invalidSourceCount > 0 || hasOtherUnsupportedSkips ? 'unknown' : 'partial', recordedAt: now.toISOString(), entries: publicEntries, ...invalidSources } satisfies SyncReport);
}

export function failedSyncReport(code: 'SYNC_FAILED' | 'BAD_USER_INPUT' | 'OWNER_LIMIT_REACHED', now = new Date()): string {
  // #5019 — version 1's failed codes are closed (cor:int:010:01); OWNER_LIMIT_REACHED (#5015) is version 3's.
  const version: SyncReportVersion = code === 'OWNER_LIMIT_REACHED' ? 3 : 1;
  return JSON.stringify({ version, outcome: 'failed', recordedAt: now.toISOString(), entries: [], code } satisfies SyncReport);
}
