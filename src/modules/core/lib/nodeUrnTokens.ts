/**
 * The node-URN tokens a node's text contains (#1594), and the text fields that are read for them.
 *
 * `core`'s own: the mint asks "does this node cite a node that is not minted yet?", and that question is about any
 * node of any memory. `specs` builds its corpus-anchored patterns from the same two atoms (`specs/lib/specReferences.ts`),
 * so they are declared once, here.
 */

/** One loc atom (validateLoc's spec 021 charset and 64-character cap). */
export const URN_ATOM = '[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?';

/** Separator between URN parts: canonical `::` or legacy `:`. */
export const URN_SEP = '(?:::|:)';

/** The text fields a corpus scan reads. `data`/`properties` (JSON) are not text. */
export const SCANNED_FIELDS = ['name', 'description', 'abstract', 'content'] as const;
export type ScannedField = (typeof SCANNED_FIELDS)[number];

/**
 * #1594 — every explicitly prefixed node URN (`hrn:node:` / `urn:node:`, any
 * case) `text` contains, as written, deduplicated, in order. Unlike
 * `corpusReferencePattern` this is not anchored on a known memory: it finds
 * candidates for a CALLER-GATED resolver (`resolveNodeRefForCaller`) that owns
 * the org/memory/loc split, which the grammar cannot make without the
 * database. A bare `org:memory:loc` has no prefix and is deliberately not
 * matched: it cannot be told apart from hostnames, ratios and other prose.
 * Atoms end in an alphanumeric, so trailing `.`, `)` or `,` are never taken.
 */
const NODE_URN_TOKEN = new RegExp(
  `(?<![A-Za-z0-9._:-])(?:[Hh][Rr][Nn]|[Uu][Rr][Nn]):[Nn][Oo][Dd][Ee]:${URN_ATOM}(?:${URN_SEP}${URN_ATOM})+(?![A-Za-z0-9_-]|:[A-Za-z0-9])`,
  'g',
);
export function findNodeUrnTokens(text: string | null | undefined): string[] {
  if (!text) return [];
  return [...new Set(text.match(NODE_URN_TOKEN) ?? [])];
}

/** The canonical node URN naming `loc` in the memory published as `memoryUrn`. */
export const foreignNodeUrn = (memoryUrn: string, loc: string) =>
  `hrn:node:${memoryUrn.replace(/^(?:hrn|urn):mem(?:ory)?:/i, '')}:${loc}`;
