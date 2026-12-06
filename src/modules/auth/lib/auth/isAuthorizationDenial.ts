/**
 * #6153: telling an authorization refusal from any other error. The refusal is `auth`'s (`authorizationDenied`), so
 * the test for it lives here. Moved verbatim from `core/api/graphql/schema/resolvers.helpers.ts`.
 */
import { GraphQLError } from 'graphql';

/**
 * True for an ORDINARY authorization denial — the only error an existence
 * classification may replace. The platform's gates deny in three spellings:
 * a `FORBIDDEN`-coded GraphQLError (every shared gate since #1493:
 * requireOrgRole, requireOrgAction, requireOwnerOrOrgRole and the rest), a
 * plain `Error('Forbidden')` / `Error('Forbidden: …')` (gates outside the shared
 * set that are not yet typed), and `Error('Unauthenticated')`. Anything else — a DB
 * fault, a typed domain refusal, a malformed ref — is not a denial and must
 * propagate as itself (#1316: no blanket catch-all).
 */
export function isAuthorizationDenial(error: unknown): boolean {
  if (error instanceof GraphQLError) return error.extensions.code === 'FORBIDDEN';
  if (!(error instanceof Error)) return false;
  return (
    error.message === 'Forbidden' ||
    error.message.startsWith('Forbidden:') ||
    error.message === 'Unauthenticated'
  );
}
