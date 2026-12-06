/**
 * #3941 — the App event URN, `hrn:appevent:<root>:<app-slug>:<event-id>`
 * (hrn:node:hadronmemory.com:specs:cor:urn:010:01, App event row: type word and shape Decided by Holger, 2026-11-11;
 * computed, not stored, Decided under ruling 0265 and confirmed by Holger, R3). One entry of an App's event stream
 * (hrn:node:hadronmemory.com:specs:cor:agt:050:11): a task change, an alarm, an availability change, a host report,
 * any row of `agent_team_events`, whatever the kind of App.
 *
 * An event has NO `urn` column: the URN is computed on read from the App's CURRENT urn plus the event's id, through
 * urn-lib's `composeAppEventUrnV2` (which fixes the arity at two segments and checks the atoms). The App part is the
 * stored bare `<root>:<slug>` exactly as written, as `agentTaskUrn` and `composeGrantUrn` emit it: App references are
 * matched against the stored urn as written, so a rewritten App part would be an address that does not resolve. A
 * stored App urn that is not that pair cannot compose, and the caller answers null (no wrong address is emitted).
 *
 * The parse half is pure. Resolving the App (by reference, through its rename alias map) and the read gate belong to
 * the one caller, `resolveUrn`'s `appevent` arm, which runs the gate `agentTeamEvents` runs before it looks the event
 * up, so nothing tells events apart for a caller who may not read the App's stream.
 */
import { composeAppEventUrnV2, parseUrnV2, UrnNotQualifiedError, UrnParseError } from '../../../../shared/lib/urn.js';

/**
 * Compose `hrn:appevent:<root>:<app-slug>:<event-id>` from the App's stored bare urn and the event's id. Throws
 * {@link UrnParseError} when the App urn has no colon, and whatever `composeAppEventUrnV2` throws for an empty root,
 * a slug carrying a colon (a wrong arity) or an atom outside the grammar; the field resolver turns those into null.
 */
export function composeAppEventUrn(appUrn: string, eventId: string): string {
  const firstColon = appUrn.indexOf(':');
  if (firstColon === -1) throw new UrnParseError(appUrn, 'invalid-segment-shape');
  return composeAppEventUrnV2(appUrn.slice(0, firstColon), appUrn.slice(firstColon + 1), eventId);
}

/**
 * Parse an App event URN's grammar, pure, no database. Throws {@link UrnNotQualifiedError} for a malformed URN, a
 * wrong arity (parseUrnV2 enforces the type's fixed two segments) or a URN of another type; `refNamesNothing`
 * counts it as a reference that names nothing, so `resolveUrn` conceals it as the one null.
 */
export function parseAppEventUrn(ref: string): { root: string; appSlug: string; eventId: string } {
  const trimmed = ref.trim();
  let p: ReturnType<typeof parseUrnV2>;
  try {
    p = parseUrnV2(trimmed);
  } catch (err) {
    throw new UrnNotQualifiedError(trimmed, err instanceof UrnParseError ? err : undefined);
  }
  if (p.type !== 'appevent') throw new UrnNotQualifiedError(trimmed);
  return { root: p.root, appSlug: p.segments[0]!, eventId: p.segments[1]! };
}
