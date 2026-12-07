/**
 * #6153: a `Date` as naive UTC text, for binding in raw SQL. It belongs to no module (analytics, billing, platform,
 * proj, team, specs and the Git mirror all bind timestamps this way), so it lives in `shared`. Moved verbatim from
 * `platform/lib/sessionActivity.ts`, which re-exports it for its existing importers.
 */

/**
 * A Prisma `DateTime` column is `timestamp WITHOUT time zone`, and Prisma binds
 * a JS Date as `timestamptz` — so a raw-SQL comparison between the two coerces
 * the COLUMN using the session zone, which is silently correct on a UTC server
 * and wrong everywhere else (findings:prisma-naive-timestamp-raw-sql). Bind
 * this instead, cast `::timestamp`, and leave the column bare so the predicate
 * stays sargable.
 */
export const toNaiveUtc = (d: Date): string => d.toISOString().replace('Z', '');
