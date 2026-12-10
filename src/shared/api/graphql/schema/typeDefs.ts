/**
 * The schema base (hadron-server#6153, slice Y): the scalars every part of the schema text uses. They belong to
 * no module, so they live here beside the DateTime scalar's implementation (dateTimeScalar.ts). The composition
 * puts this text in front of the whole schema (/graphql) and in front of each module's part where a module is
 * served at its own endpoint.
 *
 * No backticks inside the text (the file is one template literal).
 */
export const baseTypeDefs = `#graphql
  scalar JSON

  """
  A timestamp string, e.g. '2026-07-30T12:34:56.789Z'.

  Guaranteed parseable by Date.parse / new Date(). Values Hadron mints are
  ISO 8601 UTC; a value passed through from an external provider (calendar,
  mail, drive) keeps that provider's representation, which may carry a
  non-UTC offset — so compare instants, don't compare these as strings.

  Issue #205: date fields used to be declared String and fed a Prisma Date,
  which graphql-js coerced through Date.valueOf() into epoch milliseconds
  ('1716943200000') — a value new Date() parses as Invalid Date. This scalar
  makes that shape unrepresentable, so no client needs to sniff the format.

  Output-only today: date-valued arguments remain String.
  """
  scalar DateTime
`;
