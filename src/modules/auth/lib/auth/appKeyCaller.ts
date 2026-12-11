/**
 * The calling App key (#6153: moved down from `platform/lib/appKeyScopes/scopes.ts`, which re-exports it). `auth` owns the
 * request's credential (`appKeyId`, `appId`, `userId` on its `AuthContext`), so the question "did an App key alone make
 * this call?" is `auth`'s, and `core` asks it without importing `platform`.
 */

/** An App key making a call: the key and its App. */
export type AppKeyCaller = { appKeyId: string; appId: string };

/** The calling App key, or null for anyone else. Pure: a person's active-App selection sets `appId` too, so `appKeyId` decides. */
export function appKeyCaller(ctx: { appKeyId?: string; appId?: string; userId?: string }): AppKeyCaller | null {
  return ctx.appKeyId && ctx.appId && !ctx.userId ? { appKeyId: ctx.appKeyId, appId: ctx.appId } : null;
}
