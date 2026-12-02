import type { AuthContext } from '../../middleware/auth.js';

// Exhaustive review fence: an added AuthContext field must be deliberately
// considered here rather than entering an authorization boundary by object spread.
const AUTH_CONTEXT_KEYS = [
  'limiterIdentity', 'login', 'clientId', 'userId', 'appId', 'appKeyId',
  'sessionId', 'sessionBindingRefused', 'requestSession', 'roles', 'organizationId',
  'signInId', 'apiKeyId', 'signInCredential', 'portalHumanUserId', 'oauthScopes',
  'oauthClientId', 'impersonation',
] as const satisfies readonly (keyof AuthContext)[];
type MissingAuthContextKey = Exclude<keyof AuthContext, (typeof AUTH_CONTEXT_KEYS)[number]>;
const allAuthContextKeysAreConsidered: MissingAuthContextKey extends never ? true : never = true;
void allAuthContextKeysAreConsidered;

/** Copy only server-owned principal data, never a request, cache or DB client. */
export function projectAuthContext(auth: AuthContext): AuthContext {
  const projected = {
    limiterIdentity: auth.limiterIdentity, login: auth.login, clientId: auth.clientId,
    userId: auth.userId, appId: auth.appId, appKeyId: auth.appKeyId,
    sessionId: auth.sessionId, sessionBindingRefused: auth.sessionBindingRefused,
    requestSession: auth.requestSession, roles: auth.roles, organizationId: auth.organizationId,
    signInId: auth.signInId, apiKeyId: auth.apiKeyId, signInCredential: auth.signInCredential,
    portalHumanUserId: auth.portalHumanUserId, oauthScopes: auth.oauthScopes,
    oauthClientId: auth.oauthClientId, impersonation: auth.impersonation,
  } satisfies AuthContext & Record<keyof AuthContext, unknown>;
  return projected;
}
