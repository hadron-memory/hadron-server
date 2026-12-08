/**
 * The rate limits every server-hosted signing ceremony shares: a node approval's (`core/api/signingCeremonyRoutes.ts`)
 * and, in `platform`, a grant's, a selection of grants' and a secret reveal's.
 *
 * Moved here from the node-approval routes by #6153, unchanged, when those routes moved to `core`: the limits belong
 * to the ceremony pages `auth` serves the shell for, and three other route files read them.
 */

/** Requests a minute per client IP, across the ceremony routes. */
export const SIGNING_CEREMONY_RATE_LIMIT_PER_MINUTE = 30;
/** proof/complete attempts per client IP per request id per 15 minutes. */
export const SIGNING_CEREMONY_PER_REQUEST_LIMIT = 30;
