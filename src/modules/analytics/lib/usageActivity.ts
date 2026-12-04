/**
 * #796 — usage-activity time series: read/write event counts bucketed by time.
 *
 * The ONE aggregation code path. Both consumers — the `usageActivity` GraphQL
 * query and the USAGE_ACTIVITY dashboard-widget provider (#797) — call
 * `getUsageActivity` so a widget can never drift from the query it mirrors.
 *
 * Aggregation is a single `GROUP BY date_trunc(...)` with conditional counts;
 * no rows are streamed into the process. Only non-empty buckets come back — a
 * window with no activity yields `[]`, and the portal zero-fills client-side.
 *
 * #2719 slice 2: the whole 15-minute cells inside the window are summed from the
 * `usage_activity_cells` rollup (kept by triggers on `usage_events`, see
 * prisma/usage-activity-rollup-invariants.sql), so the cost no longer scales with
 * the caller's raw event count. The two partial edge cells, and any cell before
 * the rollup's backfill boundary, are answered from `usage_events` with the
 * original predicate. The answer is identical to the raw scan for every window,
 * bucket size and IANA zone (every current UTC offset is a multiple of 15 min).
 *
 * AUTHORIZATION IS THE CALLER'S JOB. This module takes an already-authorized
 * scope: either a `userId` (the caller's own activity) or a `memoryId` the
 * caller has been confirmed to read. It performs no access checks.
 */

import { Prisma } from '../../../generated/prisma/index.js';
import type { PrismaClient } from '../../../generated/prisma/index.js';

/** Bucket widths, mirroring the `UsageActivityBucketSize` GraphQL enum. */
export type UsageActivityBucketSize = 'DAY' | 'WEEK' | 'MONTH';

/**
 * Enum member → the `date_trunc` field. Bound as a value, never interpolated:
 * `date_trunc(text, timestamp)`'s first argument is a genuine text parameter
 * (unlike a table/column identifier, which could not be bound). Mapping through
 * this record means nothing caller-supplied reaches the query even as a bind.
 */
const BUCKET_FIELD: Record<UsageActivityBucketSize, string> = {
  DAY: 'day',
  WEEK: 'week',
  MONTH: 'month',
};

/** True when `v` names a bucket size. For callers whose input never passed
 *  through GraphQL enum validation — e.g. widget `config`, which is raw JSON. */
export function isUsageActivityBucketSize(v: unknown): v is UsageActivityBucketSize {
  return typeof v === 'string' && Object.hasOwn(BUCKET_FIELD, v);
}

/** Default window when the caller names neither bound: the last 7 days. */
export const DEFAULT_WINDOW_DAYS = 7;

/**
 * Hard ceiling on the requested window. A bucketed scan is index-ranged on
 * `(user_id|memory_id, created_at)`, but an unbounded `from` would still let
 * one query walk the entire table.
 */
export const MAX_WINDOW_DAYS = 366;

/**
 * Cap on how many memories one memory-scoped request may union over (#805).
 * The list rides in from a GraphQL arg AND from widget `config` JSON, so both
 * entry points bound it — the query rejects an over-long list, the widget
 * provider truncates one (untrusted config must degrade, never fail).
 */
export const MAX_MEMORY_SCOPE_REFS = 20;

export interface UsageActivityScope {
  /** Window start, INCLUSIVE. */
  from: Date;
  /** Window end, EXCLUSIVE — so adjacent windows tile without double-counting. */
  to: Date;
  bucket: UsageActivityBucketSize;
  /** IANA zone deciding where bucket boundaries fall. Validate before calling. */
  timeZone: string;
  /** Own-activity scope: events attributed to this user, across every memory. */
  userId?: string;
  /**
   * Memory scope (#805): every user's events attributed to ANY of these
   * memories — a UNION, still one read/write series. Takes precedence over
   * `userId` when both are set. Every id MUST be pre-authorized. An EMPTY list
   * is the empty union and yields `[]` — never a fallback to `userId`.
   */
  memoryIds?: string[];
}

export interface UsageActivityBucket {
  /** Bucket start as `YYYY-MM-DD`, in the requested time zone. */
  date: string;
  reads: number;
  writes: number;
}

/**
 * Render an instant as the naive UTC literal Postgres should compare against a
 * `timestamp WITHOUT time zone` column (`2026-07-26T20:50:34.637`). See the
 * binding note in {@link getUsageActivity} for why a JS Date can't be used.
 */
const toNaiveUtc = (d: Date): string => d.toISOString().replace('Z', '');

/** True when `tz` is a zone this runtime's ICU data knows. */
export function isValidTimeZone(tz: string): boolean {
  try {
    // Throws RangeError on an unknown zone. Doing this here keeps an invalid
    // value from reaching Postgres, where `AT TIME ZONE` would raise at
    // runtime and surface as a 500 rather than a input-validation error.
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Width of one rollup cell (#2719). Every current IANA UTC offset is a multiple of it. */
export const ROLLUP_CELL_MS = 15 * 60_000;

/** The earliest instant the reader serves from whole cells (cell aligned); see {@link rollupPlan}. */
export const ROLLUP_MIN_MS = Date.UTC(1990, 0, 1);

/**
 * How the rollup answers a window (#2719 slice 2, #5607). `middle` is the whole-cell span `[from, to)` the cells answer,
 * or null when no whole cell is answered from them. The two partial edge cells, each under one cell wide, and any cell
 * before the rollup's `applies_from` while its backfill is incomplete, come from the raw rows with the original
 * predicate. `foldedEdges` lists the partial edge cells that lie wholly before the fold boundary: for each, the reads
 * the fold took from it (the cell's reads minus its surviving raw reads) have no time left and are counted whole.
 */
interface RollupPlan {
  middle: { from: Date; to: Date } | null;
  foldedEdges: Date[];
  /** The fold boundary the plan was made from (ms), or null; see {@link readFoldedBefore}. */
  foldedBefore: number | null;
}

/** The fold boundary as it stands now (ms), or null before the first fold. */
async function readFoldedBefore(db: Pick<PrismaClient, '$queryRaw'>): Promise<number | null> {
  const [row] = await db.$queryRaw<Array<{ folded_before: Date | null }>>`
    SELECT folded_before FROM usage_read_fold_state WHERE id = 1`;
  return row?.folded_before ? row.folded_before.getTime() : null;
}

/** Attempts at a consistent read before {@link getUsageActivity} gives up loudly; see the boundary check there. */
const BOUNDARY_ATTEMPTS = 3;

async function rollupPlan(db: Pick<PrismaClient, '$queryRaw'>, from: Date, to: Date): Promise<RollupPlan> {
  const [state] = await db.$queryRaw<Array<{ applies_from: Date; complete: boolean; folded_before: Date | null }>>`
    SELECT r.applies_from, r.complete, f.folded_before
    FROM usage_activity_rollup_state r LEFT JOIN usage_read_fold_state f ON f.id = 1
    WHERE r.id = 1`;
  if (!state) return { middle: null, foldedEdges: [], foldedBefore: await readFoldedBefore(db) };
  // #5607: reads before the fold boundary may be gone from usage_events and held only in the cells. In a partial edge
  // cell wholly before the boundary, only that folded remainder is counted whole, on both edges alike (the one
  // direction the spec FIT asked for); writes and the reads still raw keep their timestamps and stay exact (blind seat
  // on PR #5951, F4). A cell that never held a folded read is therefore exact, and a window inside the last 90 days is
  // unchanged. The cells below the boundary are trusted even while the backfill is incomplete: the backfill never
  // rebuilds them, and the raw rows there no longer hold the folded reads.
  const folded = state.folded_before ? state.folded_before.getTime() : null;
  const wholeBeforeFold = (cellStart: number) =>
    folded !== null && cellStart >= ROLLUP_MIN_MS && cellStart + ROLLUP_CELL_MS <= folded;
  const fromCell = Math.floor(from.getTime() / ROLLUP_CELL_MS) * ROLLUP_CELL_MS;
  const toCell = Math.floor(to.getTime() / ROLLUP_CELL_MS) * ROLLUP_CELL_MS;
  const foldedEdges = [...new Set([fromCell < from.getTime() ? fromCell : null, toCell < to.getTime() ? toCell : null])]
    .filter((c): c is number => c !== null && wholeBeforeFold(c))
    .map((c) => new Date(c));
  const firstWhole = Math.ceil(from.getTime() / ROLLUP_CELL_MS) * ROLLUP_CELL_MS;
  // `applies_from` is cell-aligned by construction; rounding it up keeps a hand-set boundary from leaving the events
  // between it and the next cell edge in neither the rollup nor the raw range.
  const maintainedFrom = Math.ceil(state.applies_from.getTime() / ROLLUP_CELL_MS) * ROLLUP_CELL_MS;
  // Whole cells are only trusted from ROLLUP_MIN_MS on: before it some zones had offsets that are not multiples of 15
  // minutes (Amsterdam 1937, Monrovia 1972), so a cell could straddle a local midnight. Those times use the raw rows.
  // Incomplete with a fold boundary: the cells are read up to the boundary and everything from it on is raw (exact,
  // since nothing above the boundary is folded), so the one cell range stays contiguous.
  const foldedOnly = !state.complete && folded !== null;
  const start = Math.max(ROLLUP_MIN_MS, state.complete || foldedOnly ? firstWhole : Math.max(firstWhole, maintainedFrom));
  const end = foldedOnly ? Math.min(toCell, folded) : toCell;
  return { middle: start < end ? { from: new Date(start), to: new Date(end) } : null, foldedEdges, foldedBefore: folded };
}

/**
 * Count `read` and `write` events per time bucket within a window.
 *
 * Deliberately limited to those two types: they are the "activity" a person
 * recognizes. The bucket enum + window shape is meant to grow into the wider
 * analytics surface (per-app split, other event types) without a redesign.
 *
 * Returns buckets ascending by date, non-empty ones only.
 */
export async function getUsageActivity(
  db: Pick<PrismaClient, '$queryRaw'>,
  scope: UsageActivityScope,
): Promise<UsageActivityBucket[]> {
  // A memory scope and a user scope are alternatives, never an intersection:
  // "all users of these memories" is the documented meaning of passing memoryIds.
  //
  // The union is an IN over the `memory_id` COLUMN, so it stays a range scan on
  // (memory_id, created_at) and — because every event carries exactly ONE
  // memory_id — the counts are the sum of the per-memory scopes with no
  // double-counting (#805).
  //
  // An EMPTY list answers `[]` here rather than throwing (PR #808 review,
  // Copilot). `IN ()` isn't valid SQL, so the degenerate predicate has to be
  // intercepted either way, and `[]` is both the documented GraphQL contract
  // for `memoryRefs: []` and the arithmetically right answer for a union of no
  // memories — so a caller that reaches this without short-circuiting gets the
  // correct result instead of a 500. What must NEVER happen is falling through
  // to the `userId` predicate: that relabels one user's activity as the
  // memories'. The early return makes that unreachable.
  if (scope.memoryIds?.length === 0) return [];

  // Defense in depth for a SHARED service: the GraphQL enum guards the query
  // path, but the widget provider's bucket comes from raw config JSON. Without
  // this an unknown value binds `undefined` into date_trunc and surfaces as an
  // opaque driver error instead of a clear one.
  if (!isUsageActivityBucketSize(scope.bucket)) {
    throw new Error(`Unknown usage-activity bucket size: ${String(scope.bucket)}`);
  }
  const field = BUCKET_FIELD[scope.bucket];

  const rawScope = scope.memoryIds
    ? Prisma.sql`e.memory_id IN (${Prisma.join(scope.memoryIds)})`
    : Prisma.sql`e.user_id = ${scope.userId}`;
  const cellScope = scope.memoryIds
    ? Prisma.sql`c.scope_kind = 'memory' AND c.scope_id IN (${Prisma.join(scope.memoryIds)})`
    : Prisma.sql`c.scope_kind = 'user' AND c.scope_id = ${scope.userId}`;

  // #5607: the plan reads the fold boundary in one statement and the counts come from another, each with its own
  // snapshot. A fold batch that raises the boundary in between deletes raw rows the plan still sends to the raw side, so
  // that answer would come up short (local seat on PR #5951, P3-B). The boundary only rises, and a batch that leaves it
  // where it is deletes only rows below a boundary the plan already answers from the cells, so reading it again after
  // the count and finding it unchanged proves the count consistent; a change means the read is made again.
  let rows: Array<{ date: string; reads: bigint; writes: bigint }> | null = null;
  for (let attempt = 0; attempt < BOUNDARY_ATTEMPTS && rows === null; attempt++) {
    const { middle, foldedEdges, foldedBefore } = await rollupPlan(db, scope.from, scope.to);
    const cellTerm = middle
      ? Prisma.sql`
        SELECT c.cell AS t, c.reads AS reads, c.writes AS writes
        FROM usage_activity_cells c
        WHERE c.cell >= ${toNaiveUtc(middle.from)}::timestamp
          AND c.cell < ${toNaiveUtc(middle.to)}::timestamp
          AND ${cellScope}
        UNION ALL`
      : Prisma.empty;
    // #5607: the folded remainder of a partial edge cell wholly before the fold boundary, counted whole at the cell's
    // start. The cell nets every live read of the scope, raw or folded, so the cell's reads minus the reads still raw in
    // it are the folded ones. It is never below zero while the rollup holds (the drift check owns repairing it); the
    // floor keeps a drifted cell from showing a negative count.
    const foldedTerm = foldedEdges.length
      ? Prisma.sql`
        SELECT x.cell AS t, GREATEST(x.reads - r.n, 0)::bigint AS reads, 0::bigint AS writes
        FROM (
          SELECT c.cell, SUM(c.reads) AS reads
          FROM usage_activity_cells c
          WHERE c.cell IN (${Prisma.join(foldedEdges.map((d) => Prisma.sql`${toNaiveUtc(d)}::timestamp`))})
            AND ${cellScope}
          GROUP BY c.cell
        ) x
        CROSS JOIN LATERAL (
          SELECT count(*)::bigint AS n
          FROM usage_events e
          WHERE e.created_at >= x.cell AND e.created_at < x.cell + interval '15 minutes'
            AND e.type = 'read'
            AND e.deleted_at IS NULL
            AND ${rawScope}
        ) r
        UNION ALL`
      : Prisma.empty;
    const rawRange = middle
      ? Prisma.sql`((e.created_at >= ${toNaiveUtc(scope.from)}::timestamp AND e.created_at < ${toNaiveUtc(middle.from)}::timestamp)
            OR (e.created_at >= ${toNaiveUtc(middle.to)}::timestamp AND e.created_at < ${toNaiveUtc(scope.to)}::timestamp))`
      : Prisma.sql`(e.created_at >= ${toNaiveUtc(scope.from)}::timestamp AND e.created_at < ${toNaiveUtc(scope.to)}::timestamp)`;

    // The DOUBLE `AT TIME ZONE` is load-bearing — do not "simplify" it to one.
    // `created_at` is `timestamp WITHOUT time zone` holding a UTC instant (how
    // Prisma maps DateTime), so:
    //   1. `AT TIME ZONE 'UTC'` labels that naive value as UTC → timestamptz.
    //   2. `AT TIME ZONE ${tz}`  converts it back to a naive wall-clock reading
    //      in the requested zone.
    // date_trunc then operates on a plain timestamp and is deterministic. With a
    // single conversion the result is a timestamptz and date_trunc silently uses
    // the SESSION time zone instead — which made every bucket land a day early on
    // a US-West dev box while looking correct on a UTC server.
    //
    // Counts come back as bigint (Postgres COUNT) and must be Number()-cast —
    // JSON can't serialize a BigInt and GraphQL Int wants a number.
    //
    // The window bounds are bound as NAIVE-UTC strings cast to `timestamp`, not as
    // JS Dates. Prisma binds a Date as `timestamp WITH time zone`, and comparing
    // the naive `created_at` column against a timestamptz makes Postgres coerce
    // the column using the SESSION time zone — so on a UTC-7 server the newest
    // ~7 hours of events silently fell outside their own window (correct on a UTC
    // server, wrong everywhere else). Keeping the COLUMN bare rather than wrapping
    // it also preserves the (user_id|memory_id, created_at) index range scan.
    const counted = middle || foldedEdges.length
      ? await db.$queryRaw<Array<{ date: string; reads: bigint; writes: bigint }>>`
      SELECT to_char(date_trunc(${field}, (u.t AT TIME ZONE 'UTC') AT TIME ZONE ${scope.timeZone}), 'YYYY-MM-DD') AS date,
             SUM(u.reads)::bigint AS reads,
             SUM(u.writes)::bigint AS writes
      FROM (${cellTerm}${foldedTerm}
        SELECT e.created_at AS t, (e.type = 'read')::int::bigint AS reads, (e.type = 'write')::int::bigint AS writes
        FROM usage_events e
        WHERE ${rawRange}
          AND e.type IN ('read', 'write')
          AND e.deleted_at IS NULL
          AND ${rawScope}
      ) u
      GROUP BY 1
      HAVING SUM(u.reads) <> 0 OR SUM(u.writes) <> 0
      ORDER BY 1`
      : await db.$queryRaw<Array<{ date: string; reads: bigint; writes: bigint }>>`
      SELECT to_char(date_trunc(${field}, (e.created_at AT TIME ZONE 'UTC') AT TIME ZONE ${scope.timeZone}), 'YYYY-MM-DD') AS date,
             COUNT(*) FILTER (WHERE e.type = 'read')  AS reads,
             COUNT(*) FILTER (WHERE e.type = 'write') AS writes
      FROM usage_events e
      WHERE e.created_at >= ${toNaiveUtc(scope.from)}::timestamp
        AND e.created_at < ${toNaiveUtc(scope.to)}::timestamp
        AND e.type IN ('read', 'write')
        AND e.deleted_at IS NULL
        AND ${rawScope}
      GROUP BY 1
      ORDER BY 1`;
    if ((await readFoldedBefore(db)) === foldedBefore) rows = counted;
  }
  if (rows === null) {
    throw new Error(`usageActivity: the fold boundary moved during each of ${BOUNDARY_ATTEMPTS} reads; retry the request`);
  }

  return rows.map((r) => ({
    date: r.date,
    reads: Number(r.reads),
    writes: Number(r.writes),
  }));
}

/**
 * Resolve the effective `[from, to)` window from optional caller bounds.
 * Defaults to the last {@link DEFAULT_WINDOW_DAYS} days and clamps the span to
 * {@link MAX_WINDOW_DAYS} by moving `from` forward — the recent end of a window
 * is the interesting one, so an over-long request is truncated at the far edge.
 * Returns null when a supplied bound is unparseable or the window is inverted.
 */
export function resolveWindow(
  from?: string | null,
  to?: string | null,
  now: Date = new Date(),
): { from: Date; to: Date } | null {
  const toDate = to ? new Date(to) : now;
  if (Number.isNaN(toDate.getTime())) return null;

  const fromDate = from
    ? new Date(from)
    : new Date(toDate.getTime() - DEFAULT_WINDOW_DAYS * 86_400_000);
  if (Number.isNaN(fromDate.getTime())) return null;
  if (fromDate.getTime() >= toDate.getTime()) return null;

  const maxMs = MAX_WINDOW_DAYS * 86_400_000;
  const clampedFrom =
    toDate.getTime() - fromDate.getTime() > maxMs
      ? new Date(toDate.getTime() - maxMs)
      : fromDate;

  return { from: clampedFrom, to: toDate };
}
