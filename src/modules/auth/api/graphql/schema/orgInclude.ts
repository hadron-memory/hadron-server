/**
 * What `auth`'s doors preload with an organization: its members, and nothing else (#6153; Holger, 2026-12-09, turn
 * 151 of the design discussion `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`).
 *
 * An organization's memories, Apps, agents and subscriptions belong to the modules above `auth`. Until this cut every
 * door of `auth` preloaded all of them with the organization, through an include `core` declared, whether the client
 * asked for them or not. They are loaded now when a client asks for the field, by the resolver that owns it
 * (`Organization.memories`, `.apps`, `.subscriptions` in `src/composition/api/graphql/schema/resolvers.types.ts`,
 * each of which already loaded its rows itself when they were not preloaded, with the same filter, order and read
 * gate; `Organization.agents` never read a preloaded row).
 *
 * `core`'s `ORG_INCLUDE` spreads this, so a door above `auth` that still preloads everything loads the members the
 * same way.
 */
export const ORG_OWN_INCLUDE = {
  members: { where: { deletedAt: null }, include: { user: true }, orderBy: { createdAt: 'asc' as const } },
};
