import type { AuthContext } from '../../auth/middleware/auth.js';
import { projectAuthContext } from '../../auth/lib/auth/principalProjection.js';

/**
 * Build the principal for delegated GraphQL doors from the server-owned fields
 * copied by projectAuthContext. The portal-only human marker is omitted. The
 * request-session projection supplies the effective binding and refusal for
 * this request; it normalizes context and does not publish an actor.
 */
export function mcpDelegatedPrincipal(auth: AuthContext): AuthContext {
  const { portalHumanUserId: _portalHumanUserId, ...principal } = projectAuthContext(auth);
  return { ...principal, ...mcpRequestSessionContext(auth) };
}

/**
 * #2123: session-sensitive MCP consumers use the current request for either
 * principal shape, with user initialization refusal as a fail-closed floor.
 * Retained worker attribution stays with the existing connection actor gate;
 * this projection neither publishes an actor nor changes credential scope.
 */
export function mcpRequestSessionContext(auth: AuthContext): Pick<AuthContext, 'sessionId' | 'sessionBindingRefused'> {
  return {
    // User transports retain their initialization binding as an attribution
    // floor. A later header cannot turn that worker into its human manager.
    // App-key N5 is request-local as before (#1749); it never grants person rights.
    sessionId: auth.userId
      ? auth.sessionId ?? auth.requestSession?.sessionId
      : auth.requestSession ? auth.requestSession.sessionId : auth.sessionId,
    sessionBindingRefused: auth.userId
      ? auth.sessionBindingRefused === true || auth.requestSession?.refused === true
      : auth.requestSession ? auth.requestSession.refused : auth.sessionBindingRefused === true,
  };
}
