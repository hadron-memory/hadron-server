/**
 * #5183 / #5218 (cor:dmo:060:20): what `createMemoryInApp` judges for a personal or private memory and the read of
 * "which classes may I still create" (#5218) judges too. The principal, the user-owned refusal, the install licence and
 * the one-per-class count are shared functions. The read does its own membership, deleted-caller and any-Agent steps:
 * a refusal added to the door must be added to {@link creatableAppUserMemoryClasses}, and its differential tests.
 */
import type { Prisma, PrismaClient } from '../../../../../generated/prisma/index.js';
import { isAgentInstalledAndLicensed } from '../../../lib/appAgent.js';
import { listAppInstallations } from '../../../lib/appInstallations.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

/** S12 "Person only": true when the caller is NOT the signed-in member acting as themselves (no user id counts as not). */
export function refusedAppUserMemoryPrincipal(ctx: Context): boolean {
  return !ctx.userId || !!(ctx.appKeyId || ctx.sessionId || ctx.sessionBindingRefused || ctx.impersonation || isRunPrincipal(ctx));
}

/**
 * #5186: true when `userId` is the signed-in owner of a USER-OWNED App (no organization). That person needs no
 * `app_members` row to hold their own personal or private memory (cor:dmo:060:20 S12; the gate's answer on open item 5).
 */
export function isUserOwnerOfApp(app: { organizationId: string | null; ownerUserId: string | null }, userId: string): boolean {
  return app.organizationId === null && app.ownerUserId !== null && app.ownerUserId === userId;
}

/** The classes in which the user already holds a live marked memory in the App (the limit's count; no id, no URN). */
export async function heldAppUserMemoryClasses(
  db: PrismaClient | Prisma.TransactionClient,
  appId: string,
  userId: string,
): Promise<Array<'personal' | 'private'>> {
  const rows = await db.memory.findMany({
    where: { appId, userId, appUserMemory: true, deletedAt: null, class: { in: ['personal', 'private'] } },
    select: { class: true },
    distinct: ['class'],
  });
  return rows.map((r) => r.class as 'personal' | 'private');
}

/**
 * #5218 (hrn:node:hadronmemory.com:specs:cor:dmo:060:20, "Asking which classes one may still create", Proposed): the
 * classes `createMemoryInApp` would not refuse for this caller in this App. Built from the caller's own rows only:
 * every query on a memory or a membership is keyed on `ctx.userId`.
 *
 * The door's refusals: the principal; membership (or being the user-owner of a user-owned App); a deleted caller (the door's
 * anchored transaction re-reads it); no installed and licensed Agent; the one-per-class limit. The door takes one Agent, so a class is
 * creatable when some installed Agent passes. A deleted or uninstalled App and a deleted organization are inside
 * {@link isAgentInstalledAndLicensed}: no Agent is licensed there.
 */
export async function creatableAppUserMemoryClasses(ctx: Context, appId: string): Promise<Array<'personal' | 'private'>> {
  if (refusedAppUserMemoryPrincipal(ctx)) return [];
  const userId = ctx.userId!;
  const member = await ctx.db.appMember.findUnique({
    where: { appId_userId: { appId, userId } },
    select: { user: { select: { deletedAt: true } } },
  });
  if (member) {
    if (member.user.deletedAt) return [];
  } else {
    // #5186: the user-owner of a user-owned App needs no membership row (the door admits them the same way).
    const owned = await ctx.db.app.findUnique({
      where: { id: appId },
      select: { organizationId: true, ownerUserId: true, ownerUser: { select: { deletedAt: true } } },
    });
    if (!owned || !isUserOwnerOfApp(owned, userId) || owned.ownerUser?.deletedAt) return [];
  }
  let installed = false;
  for (const { agentId } of await listAppInstallations(ctx.db, appId)) {
    if (await isAgentInstalledAndLicensed(ctx.db, appId, agentId)) { installed = true; break; }
  }
  if (!installed) return [];
  const held = await heldAppUserMemoryClasses(ctx.db, appId, userId);
  return (['personal', 'private'] as const).filter((klass) => !held.includes(klass));
}
