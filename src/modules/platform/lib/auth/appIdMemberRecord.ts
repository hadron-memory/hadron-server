/**
 * #6153 (S4): the record gate's App-member fast path (`canReadMemoryRecord`, #982), moved here from `core`'s
 * `resolvers.helpers.ts` with the lookup unchanged: the caller's member row of an App, read for the App's organization.
 * `core`'s record gate asks it through its register of access rules (`core/needs.ts`, the rule `appIdMemberRecord`) and
 * compares the App's organization with the row's itself (its tenant comparison, `isAppTenantRow`). `app_members` rows
 * hard-delete on removal (no `deletedAt`), so a row found is a live membership.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';

/** The App of the caller's member row of `appId`, as far as the record gate reads it (its organization); null with no such row. */
export async function appMemberRowApp(
  db: Pick<PrismaClient, 'appMember'>,
  userId: string,
  appId: string,
): Promise<{ organizationId: string | null } | null> {
  const appMember = await db.appMember.findUnique({
    where: { appId_userId: { appId, userId } },
    select: { userId: true, app: { select: { organizationId: true } } },
  });
  return appMember ? appMember.app : null;
}
