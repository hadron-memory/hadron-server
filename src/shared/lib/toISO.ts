/**
 * #6153: a date as the ISO string the API returns. It belongs to no module. Moved verbatim from
 * `core/api/graphql/schema/resolvers.helpers.ts`.
 */

export const toISO = (v: Date | string | null | undefined): string | null =>
  v == null ? null : v instanceof Date ? v.toISOString() : v;
