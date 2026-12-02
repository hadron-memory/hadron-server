/**
 * #5556 (`cor:api:090:02`, Proposed on merge) — `NodeFilter.locs`: an explicit, bounded list of locs, a union of
 * exact loc equality. Built so a caller that holds one `memoryLocSegments` page (cor:api:090:05) can read the node
 * data at exactly those locs, joining on (memoryId, loc), instead of lining up a second, windowed `findNodes` read.
 *
 * ONE validator for every consumer (findNodes, and the MCP tool before it reaches the resolver; appNodes refuses
 * the field outright), so no surface can take a second reading of the rule:
 *
 *   - `null` / omitted: no list, nothing changes;
 *   - not a list: refused;
 *   - `[]`: refused (a list that names nothing is a mistake, not "no filter");
 *   - more than {@link MAX_LOCS} supplied entries, counted BEFORE de-duplication: refused;
 *   - an entry that is not a string, or not a well-formed loc (`validateLoc`: non-empty, `:`-separated atoms of the
 *     spec 021 charset, each at most 64 characters): refused;
 *   - otherwise the exact values, de-duplicated. No trimming and no case folding: a loc that names no node matches
 *     nothing.
 *
 * The whole-loc length cap of a WRITE (`LOC_MAX_TOTAL_LENGTH`, #4461) is deliberately not applied: an entry names an
 * existing node, and an older node over that cap must stay readable here, as `renumberSpec`'s `fromLoc` keeps it
 * addressable. The atom rules still bound every entry's shape.
 *
 * Refusals name the field and never echo a supplied value (the `nodeTypes` pattern, #3113).
 */
import { LOC_SEGMENTS_MAX_LIMIT } from '../memoryLocSegments.js';
import { InvalidLocError, validateLoc } from '../validateLoc.js';

/**
 * The cap on `filter.locs`. It is the segment page's own cap (Victor's FIT on #5556), so one `memoryLocSegments`
 * page always fits in one `locs` read; it may be raised but must never fall below the segment cap, or the portal is
 * back to windowed joins. Tied to the constant, so the two cannot drift apart.
 */
export const MAX_LOCS = LOC_SEGMENTS_MAX_LIMIT;

/** A refusal of the `locs` shape; surfaces map it to BAD_USER_INPUT / a tool refusal. */
export class LocsFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocsFilterError';
  }
}

/**
 * The validated, de-duplicated list, or `null` when the filter carries none. Pure and side-effect free, so it runs
 * before admission, scope resolution and any early return: a bad list is never silently ignored.
 */
export function checkLocsFilter(
  filter: { locs?: readonly unknown[] | null } | null | undefined,
  surface: string,
): string[] | null {
  const list = filter?.locs;
  if (list == null) return null;
  const fail = (what: string) => new LocsFilterError(`${surface}: filter.locs ${what}`);
  if (!Array.isArray(list)) throw fail('must be a list of locs.');
  if (list.length === 0) throw fail('must name at least one loc; omit it to apply no loc list.');
  if (list.length > MAX_LOCS) throw fail(`accepts at most ${MAX_LOCS} entries.`);
  for (const entry of list) {
    if (typeof entry !== 'string') throw fail('entries must be strings.');
    try {
      validateLoc(entry);
    } catch (e) {
      if (e instanceof InvalidLocError) {
        throw fail('entries must be well-formed locs: ":"-separated segments of letters, digits, dots, underscores or hyphens, each starting and ending with a letter or digit and at most 64 characters.');
      }
      throw e;
    }
  }
  return [...new Set(list as string[])];
}
