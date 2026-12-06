/**
 * #5169 — read a search query shaped like a node URN, a memory URN plus a fragment, or a loc.
 *
 * A query that names an identifier is asking for the node it names, not for the nodes that mention it. The
 * re-gated scope reads such a query as an optional memory scope plus a `loc` term, and nothing else:
 * - the memory half becomes the existing memory filter (hrn:node:hadronmemory.com:specs:cor:api:090:02), which the
 *   caller's access filter still intersects, so it can only narrow;
 * - the loc half is matched against the already searchable `loc` field (no field is added to the lexical index,
 *   hrn:node:hadronmemory.com:specs:cor:api:090:03; no mode is added, hrn:node:hadronmemory.com:specs:cor:api:090:01);
 * - the ranking uses the identifier weight order (a Tunable of hrn:node:hadronmemory.com:specs:cor:rag:010:02, see
 *   `weightMask` in postgres.ts), still a weight and never a guarantee.
 *
 * The shapes, split with the shared URN library (no grammar here):
 * - one token that parses as a node URN (`hrn:node:<root>:<memory>:<loc>`): the query becomes its loc and the scope
 *   its memory (a `#fragment` is dropped: it names part of the node, and the loc is what is searched);
 *   a token with a URN scheme that does not parse as one of these is plain text, never a loc;
 * - a memory URN (`hrn:mem:<root>:<memory>`) followed by whitespace and a fragment: the scope becomes that memory and
 *   the query the fragment;
 * - one token containing a colon, with no whitespace and none of the boolean grammar's quote or parenthesis
 *   characters: loc-shaped, the query is unchanged and only the ranking changes.
 * Anything else returns null and searches exactly as before. Regex mode never calls this.
 */
import { parseUrnV2, splitNodeUrn, UrnNotQualifiedError, UrnParseError } from '../../../../shared/lib/urn.js';

export interface IdentifierQuery {
  /** The text to search: the loc of a node URN, the fragment after a memory URN, or the loc-shaped query itself. */
  query: string;
  /** A memory reference to scope the search to, or null when the query names no memory. */
  memoryRef: string | null;
}

/** Quotes and parentheses: the boolean grammar reads them as more than a word. A leading `-` (negation) is checked in isLocShaped. */
const GRAMMAR_CHARS = /["()]/;

/** The URN schemes the shared library reads (`hrn:`, and the legacy `urn:`). */
const URN_SCHEME = /^(?:hrn|urn):/i;

function parsedType(token: string): { type: string; segments: string[] } | null {
  try {
    const p = parseUrnV2(token);
    return { type: p.type, segments: p.segments };
  } catch (e) {
    // Not a URN: the token is read as text (or as a loc below). Any other error is not ours to swallow.
    if (e instanceof UrnParseError || e instanceof UrnNotQualifiedError) return null;
    throw e;
  }
}

function isLocShaped(token: string): boolean {
  return token.includes(':') && !token.startsWith(':') && !token.endsWith(':') && !token.startsWith('-') && !GRAMMAR_CHARS.test(token);
}

export function readIdentifierQuery(raw: string): IdentifierQuery | null {
  const q = raw.trim();
  if (q === '') return null;
  const ws = q.search(/\s/);
  if (ws === -1) {
    // A `#fragment` names part of the node; the loc is what is searched, so the fragment is dropped before parsing.
    const hash = q.indexOf('#');
    const urn = hash === -1 ? q : q.slice(0, hash);
    const parsed = parsedType(urn);
    if (parsed?.type === 'node') {
      let parts: { memoryUrn: string; loc: string };
      try {
        parts = splitNodeUrn(urn);
      } catch (e) {
        // A node-typed URN the library will not decompose (too few segments, an unregistered fragment): plain text.
        if (e instanceof UrnParseError || e instanceof UrnNotQualifiedError) return null;
        throw e;
      }
      if (!parts.loc) return null;
      return { query: parts.loc, memoryRef: parts.memoryUrn };
    }
    // Any other URN type (a memory alone, an agent, …) names no loc: searched as before. So does a token with a URN
    // scheme the library will not parse (`hrn:garbage`, a node URN with no loc): it is not a loc either.
    if (parsed || URN_SCHEME.test(q)) return null;
    return isLocShaped(q) ? { query: q, memoryRef: null } : null;
  }
  const head = q.slice(0, ws);
  const rest = q.slice(ws).trim();
  const parsed = parsedType(head);
  if (parsed?.type === 'mem' && parsed.segments.length === 1 && rest !== '') {
    return { query: rest, memoryRef: head };
  }
  return null;
}
