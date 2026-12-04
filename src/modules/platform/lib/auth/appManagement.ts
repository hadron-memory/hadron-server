/**
 * "Whoever manages the App" for agent tasks (cor:agt:050:09) and their alarms
 * and availability (cor:agt:060:08, :09), as cor:acl:010:01 defines it since
 * Holger's ruling of 2026-10-10 (team chat #7790, re-routed in #7821; #1731):
 *
 *   - the App's user-owner;
 *   - any `owner`-role AppMember (#5978: of a user-owned App, or an org-owned App
 *     whose organization is live), with the same rights as `App.ownerUserId`
 *     ("a company may have turn-over and needs to maintain multiple owners");
 *   - a live ADMIN / OWNER of an org-owned App's org;
 *   - a platform ADMIN / OWNER, for an org-owned App.
 *
 * This replaces the strict reading (#1713, Rook's P1-1) that excluded the last
 * two arms. Its first reason is gone: `joinApp` never hands out `owner` since
 * #1714/#1718 (self-join is opt-in, and its role is never `owner`), so an
 * owner-role row is always granted by a manager, never self-granted. Its second
 * is overruled: platform admins may do everything except read personal and
 * private memories they don't own or hold a share for.
 *
 * Kept from the strict predicate: it is identity-scoped, so never under
 * impersonation, and a principal with no user (an App key) never manages. The
 * platform arm stops at a USER-owned App, which stays strictly its owner's
 * (spec 047), matching `callerManagesAppMembers` on #1718; whether #7790 reaches
 * a user-owned App is an open question for Holger there and here alike.
 *
 * `ctx.roles` is read as given. The task writes pass the transaction context,
 * whose platform roles `withAuthorizedTx` re-reads from the user row, so a
 * stale token's role grants nothing.
 */

import type { PrismaClient, Prisma } from '../../../../generated/prisma/index.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { cachedManagerOrgRole } from '../../../auth/lib/auth/managerOrgRoles.js';

/** The caller fields this predicate reads — a structural slice of the GraphQL Context. */
export type AppManagerCaller = {
  db: Pick<PrismaClient, 'orgMember' | 'appMember'>;
  userId?: string;
  impersonation?: unknown;
  roles?: readonly string[];
};

/** The caller fields the identity-only part of the predicate reads. */
type ManagerIdentity = Pick<AppManagerCaller, 'userId' | 'impersonation' | 'roles'>;
type ManagedApp = { id: string; organizationId: string | null; ownerUserId: string | null };

/**
 * #5978 — the owner-role AppMember arm counts only while the App's owner is live: a USER-owned App has no organization
 * to delete, and an ORGANIZATION-owned App needs its organization not soft-deleted, the condition the org-admin arm
 * already carries through `LIVE_ORG_MEMBERSHIP`. Read from the App row in the same query, never from the caller's
 * projection. Without it, a deleted organization's own admins lost management of its App while an owner-role member
 * outside the organization kept it (hrn:node:hadronmemory.com:specs:cor:dmo:050:12; neighbours cor:api:290:01,
 * cor:dmo:010:04). Reversible: restoring the organization restores the member's management. Spread into the `where`
 * of both member-arm reads so {@link managesApp} and {@link managesAppBatch} cannot drift.
 */
const OWNER_MEMBER_OF_LIVE_APP_OWNER: Prisma.AppMemberWhereInput = {
  role: 'owner',
  app: { OR: [{ ownerUserId: { not: null } }, { organization: { deletedAt: null } }] },
};

/**
 * The decision a caller's identity and the App's ownership class settle without
 * a query: a boolean, or the lookups still needed (`orgId` is the org whose
 * ADMIN/OWNER arm to ask, null when the App has none; the owner-role arm is
 * always asked). One fold shared by {@link managesApp} and
 * {@link managesAppBatch}, so the two cannot drift.
 */
function planManagesApp(caller: ManagerIdentity, app: ManagedApp): boolean | { orgId: string | null } {
  if (!caller.userId || caller.impersonation) return false;
  // Branch on the ownership CLASS first (findings:org-xor-owner-null-comparison-bypass).
  if (app.ownerUserId !== null && caller.userId === app.ownerUserId) return true;
  if (app.ownerUserId === null && app.organizationId !== null) {
    if (caller.roles?.includes('ADMIN') || caller.roles?.includes('OWNER')) return true;
    return { orgId: app.organizationId };
  }
  return { orgId: null };
}

/**
 * Does the caller manage this App (cor:acl:010:01, #7790)? Pass a transaction
 * client in `ctx.db` to evaluate under the caller's transaction (#1713 review,
 * Diego P2-A); the task writes also hold the caller's AppMember row FOR SHARE
 * there, so a demotion can't commit between this check and the write.
 */
export async function managesApp(ctx: AppManagerCaller, app: ManagedApp): Promise<boolean> {
  const plan = planManagesApp(ctx, app);
  if (typeof plan === 'boolean') return plan;
  if (plan.orgId !== null) {
    const admin = await ctx.db.orgMember.findFirst({
      where: {
        organizationId: plan.orgId,
        userId: ctx.userId!,
        ...LIVE_ORG_MEMBERSHIP,
        role: { in: ['ADMIN', 'OWNER'] },
      },
      select: { userId: true },
    });
    if (admin) return true;
  }
  const owner = await ctx.db.appMember.findFirst({
    where: { appId: app.id, userId: ctx.userId!, ...OWNER_MEMBER_OF_LIVE_APP_OWNER },
    select: { userId: true },
  });
  return owner !== null;
}

/**
 * {@link managesApp} for many Apps at once (#2109, `App.viewerManages`): the
 * same {@link planManagesApp} fold, with the two membership lookups batched into
 * one query each instead of one pair per App. Read-only, for a read-time fact;
 * the write paths keep {@link managesApp} and their held anchors.
 */
export async function managesAppBatch(ctx: AppManagerCaller, apps: readonly ManagedApp[]): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  const pending: Array<{ app: ManagedApp; orgId: string | null }> = [];
  for (const app of apps) {
    const plan = planManagesApp(ctx, app);
    if (typeof plan === 'boolean') result.set(app.id, plan);
    else pending.push({ app, orgId: plan.orgId });
  }
  if (pending.length === 0) return result;
  const orgIds = [...new Set(pending.flatMap((p) => (p.orgId !== null ? [p.orgId] : [])))];
  const [admins, owners] = await Promise.all([
    orgIds.length === 0
      ? Promise.resolve([] as Array<{ organizationId: string }>)
      : ctx.db.orgMember.findMany({
          where: { organizationId: { in: orgIds }, userId: ctx.userId!, ...LIVE_ORG_MEMBERSHIP, role: { in: ['ADMIN', 'OWNER'] } },
          select: { organizationId: true },
        }),
    ctx.db.appMember.findMany({
      where: { appId: { in: pending.map((p) => p.app.id) }, userId: ctx.userId!, ...OWNER_MEMBER_OF_LIVE_APP_OWNER },
      select: { appId: true },
    }),
  ]);
  const adminOrgs = new Set(admins.map((a) => a.organizationId));
  const ownedApps = new Set(owners.map((o) => o.appId));
  for (const { app, orgId } of pending) {
    result.set(app.id, (orgId !== null && adminOrgs.has(orgId)) || ownedApps.has(app.id));
  }
  return result;
}

/**
 * #2045 (R23, cor:agt:040:11, :12) — does the caller manage this AGENT? The
 * Agent-side twin of {@link managesApp}, shared by the boot-prompt pointer
 * writer and S9's Agent compile so the two cannot drift:
 *
 *   - a user-owned Agent: its owner, or a platform ADMIN / OWNER (cor:dmo:050:13,
 *     "for any Agent, platform admins", #2206 / #1787; unlike an App, a rogue
 *     personal Agent must be reachable to shut down);
 *   - an org-owned Agent: a live ADMIN / OWNER of its org, or a platform
 *     ADMIN / OWNER (#7790, managesApp's org branch).
 *
 * The arms are getManagedSystemMemoryIds' manager arm plus managesApp's
 * platform arm. There is no member arm: an Agent has no members. Identity-scoped,
 * so never under impersonation, and a principal with no user never manages.
 * Pass a transaction client in `ctx.db` to decide under held anchors.
 */
export async function managesAgent(
  ctx: Pick<AppManagerCaller, 'userId' | 'impersonation' | 'roles'> & { db: Pick<PrismaClient, 'orgMember'> },
  agent: { organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  if (!ctx.userId || ctx.impersonation) return false;
  // Branch on the ownership CLASS first (findings:org-xor-owner-null-comparison-bypass).
  if (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) {
    if (agent.ownerUserId !== null || agent.organizationId !== null) return true;
  }
  if (agent.ownerUserId !== null) return ctx.userId === agent.ownerUserId;
  if (agent.organizationId === null) return false;
  const cached = cachedManagerOrgRole(ctx, agent.organizationId);
  if (cached !== undefined) return cached === 'ADMIN' || cached === 'OWNER';
  const admin = await ctx.db.orgMember.findFirst({
    where: {
      organizationId: agent.organizationId,
      userId: ctx.userId,
      ...LIVE_ORG_MEMBERSHIP,
      role: { in: ['ADMIN', 'OWNER'] },
    },
    select: { userId: true },
  });
  return admin !== null;
}

/**
 * The people who manage this App, as a LIST, nearest first (#1761, cor:agt:050:25;
 * cor:dmo:050:12). The same arms as {@link managesApp}, so a root task's alarm
 * chain and the acknowledgement gate cannot drift apart:
 *
 *   1. the App's user-owner;
 *   2. every `owner`-role AppMember, by user id;
 *   3. for an org-owned App, every live ADMIN / OWNER of its org, by user id.
 *
 * Deliberately NOT the platform-admin arm: `managesApp` admits a platform ADMIN
 * as a caller, but enumerating every platform admin into every App's alarm
 * chain would wake people who have no part in the App. Deleted users are left
 * out; each person appears once, at their nearest position. Pass a transaction
 * client to read under the caller's transaction.
 */
export async function appManagerUserIds(
  db: Pick<PrismaClient, 'orgMember' | 'appMember'>,
  app: { id: string; organizationId: string | null; ownerUserId: string | null },
): Promise<string[]> {
  const out: string[] = [];
  if (app.ownerUserId) out.push(app.ownerUserId);
  const owners = await db.appMember.findMany({
    where: { appId: app.id, role: 'owner', user: { deletedAt: null } },
    select: { userId: true },
    orderBy: { userId: 'asc' },
  });
  out.push(...owners.map((o) => o.userId));
  if (app.ownerUserId === null && app.organizationId !== null) {
    const admins = await db.orgMember.findMany({
      where: {
        organizationId: app.organizationId,
        ...LIVE_ORG_MEMBERSHIP,
        role: { in: ['ADMIN', 'OWNER'] },
        user: { deletedAt: null },
      },
      select: { userId: true },
      orderBy: { userId: 'asc' },
    });
    out.push(...admins.map((a) => a.userId));
  }
  return [...new Set(out)];
}

/** Hold deciding manager memberships (#3307); worker writes call after assignment locks, before worker rows.
 * Self-leave deletes
 * an AppMember without the App authority anchor, so the anchor alone does not fence that revocation. */
export async function lockAppManagerMemberships(tx: Prisma.TransactionClient, userId: string | undefined, app: ManagedApp): Promise<void> {
  if (!userId) return;
  await tx.$queryRaw`SELECT user_id FROM app_members WHERE app_id = ${app.id} AND user_id = ${userId} FOR SHARE`;
  if (app.organizationId) await tx.$queryRaw`SELECT user_id FROM org_members WHERE organization_id = ${app.organizationId} AND user_id = ${userId} FOR SHARE`;
}
