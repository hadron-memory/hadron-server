/**
 * #5475 item 7 — the one home of the `oauth:` issuance prefix.
 *
 * The OAuth token exchange records the client a key was issued to as `UserApiKey.issuedVia = 'oauth:<client_id>'`
 * (`src/modules/auth/auth/oauth.ts`), and the auth middleware reads that client back as `AuthContext.oauthClientId`
 * (`src/modules/auth/middleware/auth.ts`), which keys a caller's stored MCP selections (#2605,
 * hrn:node:hadronmemory.com:specs:cor:acl:020:01). Both sides use these two functions, so the written form and its
 * parse cannot drift apart.
 */

/** The `issuedVia` prefix of a key the OAuth token exchange issued. */
export const OAUTH_ISSUED_VIA_PREFIX = 'oauth:';

/** The `issuedVia` the OAuth token exchange records for a key it issues to `clientId`. */
export function oauthIssuedVia(clientId: string): string {
  return `${OAUTH_ISSUED_VIA_PREFIX}${clientId}`;
}

/**
 * The client id an `issuedVia` names when it is `oauth:<client_id>` with a non-empty id, otherwise undefined. Only
 * the whole prefix, colon included, counts: `portal`, `admin-bootstrap-token` or `oauthx:abc` name no OAuth client.
 */
export function oauthClientIdFromIssuedVia(issuedVia: string | null | undefined): string | undefined {
  if (!issuedVia?.startsWith(OAUTH_ISSUED_VIA_PREFIX)) return undefined;
  const clientId = issuedVia.slice(OAUTH_ISSUED_VIA_PREFIX.length);
  return clientId.length > 0 ? clientId : undefined;
}
