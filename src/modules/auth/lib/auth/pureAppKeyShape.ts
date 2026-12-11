/**
 * The pure App key's shape (#6153: moved down from `platform/lib/appMemoryLinks.ts`). It reads only `auth`'s request fields
 * (`appId`, `userId`, `sessionId`, `sessionBindingRefused`, `impersonation`), so the question is `auth`'s, and `core` asks it
 * without importing `platform`.
 */

/** The principal shape a grant read applies to: an App key or a userless run, nothing else. */
export function isPureAppKeyShape(auth: {
  appId?: string | null; userId?: string | null; sessionId?: string | null; impersonation?: unknown; sessionBindingRefused?: boolean;
}): boolean {
  return Boolean(auth.appId) && !auth.userId && !auth.sessionId && !auth.sessionBindingRefused && !auth.impersonation;
}
