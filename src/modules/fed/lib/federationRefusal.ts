/**
 * #700: `<urn>@<instance>` is reserved for federation, which no server resolves yet
 * (hrn:node:hadronmemory.com:specs:cor:urn:010:02). The URN library refuses a complete URN with that suffix with the
 * reason `federation-not-supported`; the server's two error boundaries (GraphQL `formatGraphQLError`, the MCP tool
 * boundary) turn that reason into one typed code, so a caller never reads it as a miss or as a malformed ref.
 */
import { parseUrn, parseUrnV2, UrnNotQualifiedError, UrnParseError } from '../../../shared/lib/urn.js';

export const FEDERATION_REASON = 'federation-not-supported';
/** GraphQL `extensions.code`. */
export const FEDERATION_CODE = 'FEDERATION_NOT_SUPPORTED';

/** True for either shape the library gives the refusal: the parse error, or the qualification error carrying it. */
export function isFederationRefusal(err: unknown): err is UrnParseError | UrnNotQualifiedError {
  if (err instanceof UrnParseError) return err.reason === FEDERATION_REASON;
  return err instanceof UrnNotQualifiedError && err.parseCause?.reason === FEDERATION_REASON;
}

/**
 * The library's federation refusal of `ref`, or null. For a door whose own shape test would otherwise answer a miss.
 * An event code URN is a flat-v2 type `parseUrn` does not know, so it is judged by `parseUrnV2`.
 */
export function federationRefusalOf(ref: string): UrnParseError | null {
  if (!ref.includes('@')) return null;
  try {
    (/^(?:hrn|urn):eventcode:/.test(ref) ? parseUrnV2 : parseUrn)(ref);
    return null;
  } catch (err) {
    if (!(err instanceof UrnParseError)) throw err;
    return err.reason === FEDERATION_REASON ? err : null;
  }
}
