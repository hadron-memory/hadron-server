/**
 * The tenant comparison of a `memories` row and the App its `app_id` names (#6153: moved down from
 * `platform/lib/auth/teamSpace.ts`). It compares the row's own columns (`app_id`, `organization_id`) with an id and an
 * organization id the caller passes, and reads nothing, so the comparison is `core`'s, and `core`'s gates ask it without
 * importing `platform`.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';

/**
 * THE tenant bound on "this row belongs to that App" (hadron-internal#92): an app-class row carries its App's id AND its
 * App's tenant. A row that names an App but sits under another tenant is not the App's, whatever its `appId` says, so it is
 * never read, listed or posted to through that App. This is a tenant bound only: each consumer still applies its own owner-user
 * bound. An organization's App matches rows of its organization; a user-owned App (organization null) matches only rows whose
 * organization is also null (hadron-internal#98: the user-owned arm is strict, as the organization's is; no App transfer door
 * exists, so no row legitimately keeps another organization under a user-owned App). Every team-space predicate (the access fold, the chat
 * filters, the own-memory arm, {@link isTeamSpaceRow}) consumes this one comparison, so the next consumer cannot drift.
 */
export type AppTenant = { id: string; organizationId: string | null };

export function appTenantRowFilter(app: AppTenant): Prisma.MemoryWhereInput {
  // Both arms compare the organization (#98): a user-owned App's null matches only null. An absent (undefined)
  // organization reads as null too, so no input drops the bound.
  return { appId: app.id, organizationId: app.organizationId ?? null };
}

/**
 * {@link appTenantRowFilter} for several Apps; an empty list matches nothing. Composed through `AND`, so spreading it beside
 * a caller's own `OR` cannot overwrite either. A caller that has its own top-level `AND` must nest this filter inside it.
 */
export function appsTenantRowFilter(apps: readonly AppTenant[]): Prisma.MemoryWhereInput {
  return { AND: [{ OR: apps.map(appTenantRowFilter) }] };
}

/** The same comparison over a loaded row: the row's organization must equal the App's, null included (a user-owned App's rows have none; #98). */
export function isAppTenantRow(row: { organizationId: string | null }, app: { organizationId: string | null }): boolean {
  return (row.organizationId ?? null) === (app.organizationId ?? null);
}

/**
 * hadron-internal#96: "this row is App-scoped to THAT App" for the shared classes an App reaches by its id (an App-scoped
 * `knowledge` memory, #653): the App's id AND its tenant, the same comparison as {@link isAppTenantRow}. A row that carries an
 * organization App's id under another organization is not reached through that App. Never applied to `personal`/`private`
 * (their own App AND Agent rule decides them) nor used to admit a `group` row (MemoryMembers alone, cor:acl:010:01 R1).
 */
export function isAppScopedRowOf(row: { appId: string | null; organizationId: string | null }, app: AppTenant): boolean {
  return row.appId === app.id && isAppTenantRow(row, app);
}
