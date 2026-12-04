/**
 * foldReadUsageEvents — #5607, usage retention S2 (Holger's option 3 on #1443, 2026-11-29; spec FIT on the issue,
 * hrn:node:hadronmemory.com:specs:cor:dmo:080:02): fold `read` usage events older than 90 days into daily per-node
 * counts (`usage_node_read_days`) and delete the raw rows.
 *
 * What is folded: a row of type `read`, not soft-deleted, created before the start of the UTC day 90 days before the
 * DATABASE clock, with every cost and billing column null (tokens, model, provider, key owner, cost, price row, markup,
 * run, billable organization, billable person). Writes, action runs, embeddings, App runs and anything metered are never
 * touched. One row is kept: the newest activity row (`counts_as_activity`) of a session that is still open, so the
 * session's last activity, `hasLiveSession` and the stall evaluator answer as before (cor:agt:020:11 rule 3). It is
 * folded by a later run once the session has ended.
 *
 * How: bounded batches (5000 rows, at most 20 per run), each in ONE transaction that sets `hadron.usage_fold = 'on'`
 * (SET LOCAL), locks its rows (SKIP LOCKED), deletes them and adds their count to the day rows. The setting makes the
 * rollup's delete trigger leave the per-user and per-memory 15-minute cells alone (usage-read-fold-invariants.sql), so
 * `usageActivity` answers as before. A batch that fails or is killed rolls back whole: a rerun counts nothing twice.
 * Two runs at once take disjoint rows. Each batch also raises `usage_read_fold_state.folded_before` to the cutoff
 * (never down) in its own transaction, BEFORE its delete, so every fold that has committed lies below the boundary:
 * the merge, the rollup's backfill and drift check, and the reader trust the cells below it (blind seat on PR #5951: a
 * boundary moved only after a full drain lagged the folds of a capped or interrupted run). The boundary therefore says
 * where folded reads may be, not that nothing foldable is left below it.
 *
 * Preconditions: the rollup's backfill is complete (`usage_activity_rollup_state.complete`), because the cells must
 * already hold every read the fold removes from `usage_events`. Otherwise the run folds nothing and says why.
 *
 * Switches: the daily loop starts 10 minutes after boot. `DISABLE_USAGE_READ_FOLD=true` stops it; it is skipped under
 * `NODE_ENV=test`. It is a DRY RUN (counts only, nothing written) unless `USAGE_READ_FOLD_APPLY=true`. Production needs
 * a register grant for the first apply and a dump taken before it.
 *
 * Hand-run (dry run unless --apply):
 *   pnpm tsx src/jobs/foldReadUsageEvents.ts [--apply]
 */
import { Prisma } from '../../../generated/prisma/index.js';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { isProcessEntry } from '../../../shared/jobs/isProcessEntry.js';
import { ROLLUP_MIN_MS } from '../lib/usageActivity.js';

/** Reads older than this many days are folded (the ruling's number). */
export const READ_FOLD_AGE_DAYS = 90;
/** Rows per batch (one transaction). */
export const READ_FOLD_BATCH = 5000;
/** Batches per run. */
export const READ_FOLD_MAX_BATCHES = 20;

const DAY_MS = 86_400_000;

/**
 * The rows a fold may take, as a predicate on `usage_events e`: a live read with no cost or billing column set, and not
 * the newest activity row of an open session. The cutoff is bound by the caller.
 */
const foldable = (cutoff: Date) => Prisma.sql`
  e.type = 'read' AND e.deleted_at IS NULL
  AND e.created_at < ${naive(cutoff)}::timestamp
  -- Before ROLLUP_MIN_MS the reader counts raw rows, never cells, so a read folded there would vanish from usageActivity.
  AND e.created_at >= ${naive(new Date(ROLLUP_MIN_MS))}::timestamp
  AND e.tokens_in IS NULL AND e.tokens_out IS NULL AND e.model IS NULL AND e.provider IS NULL
  AND e.key_owner_type IS NULL AND e.cost_micro_cents IS NULL AND e.price_row_id IS NULL
  AND e.markup_basis_points IS NULL AND e.app_run_id IS NULL
  AND e.organization_id IS NULL AND e.billable_user_id IS NULL
  AND NOT (
    e.counts_as_activity AND e.session_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = e.session_id AND s.ended_at IS NULL)
    AND NOT EXISTS (
      SELECT 1 FROM usage_events n
      WHERE n.session_id = e.session_id AND n.counts_as_activity
        AND (n.created_at > e.created_at OR (n.created_at = e.created_at AND n.id > e.id))
    )
  )`;

const naive = (d: Date): string => d.toISOString().replace('Z', '');

export interface FoldResult {
  /** True for a dry run or a refusal (nothing written). False is apply mode, which may still have found nothing. */
  dryRun: boolean;
  /** Why nothing was folded, when a precondition failed. */
  refused?: 'rollup_incomplete';
  /** The start of the UTC day before which reads are folded. */
  cutoff: string;
  /** Rows folded (apply) or foldable now (dry run; at most batch x batches are counted). */
  rows: number;
  batches: number;
  /** usage_read_fold_state.folded_before after the run (null when no batch has ever committed). */
  foldedBefore: string | null;
}

/**
 * One fold run. See the file header for what is folded and the guarantees. `batchSize` and `maxBatches` are bounded
 * to positive integers; tests pass small ones.
 */
export async function foldReadUsageEvents(
  db: PrismaClient,
  options: { apply?: boolean; batchSize?: number; maxBatches?: number } = {},
): Promise<FoldResult> {
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? READ_FOLD_BATCH));
  const maxBatches = Math.max(1, Math.trunc(options.maxBatches ?? READ_FOLD_MAX_BATCHES));
  // The database clock decides the cutoff: the start of the UTC day READ_FOLD_AGE_DAYS before now.
  const [{ today }] = await db.$queryRaw<Array<{ today: Date }>>`
    SELECT date_trunc('day', now() AT TIME ZONE 'UTC') AS today`;
  const cutoff = new Date(today.getTime() - READ_FOLD_AGE_DAYS * DAY_MS);
  const state = async () => {
    const [row] = await db.$queryRaw<Array<{ folded_before: Date | null }>>`
      SELECT folded_before FROM usage_read_fold_state WHERE id = 1`;
    return row?.folded_before ? naive(row.folded_before) : null;
  };
  const [rollup] = await db.$queryRaw<Array<{ complete: boolean }>>`
    SELECT complete FROM usage_activity_rollup_state WHERE id = 1`;
  if (!rollup?.complete) {
    return { dryRun: true, refused: 'rollup_incomplete', cutoff: naive(cutoff), rows: 0, batches: 0, foldedBefore: await state() };
  }

  if (!options.apply) {
    const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM (
        SELECT 1 FROM usage_events e WHERE ${foldable(cutoff)} LIMIT ${batchSize * maxBatches}
      ) x`;
    return { dryRun: true, cutoff: naive(cutoff), rows: Number(n), batches: 0, foldedBefore: await state() };
  }

  let rows = 0;
  let batches = 0;
  while (batches < maxBatches) {
    const folded = await db.$transaction(async (tx) => {
      // Transaction-local: the rollup's delete trigger reads it and leaves the cells alone for these reads.
      await tx.$queryRaw`SELECT set_config('hadron.usage_fold', 'on', true)`;
      const picked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT e.id FROM usage_events e
        WHERE ${foldable(cutoff)}
        ORDER BY e.created_at, e.id
        LIMIT ${batchSize}
        FOR UPDATE OF e SKIP LOCKED`;
      if (picked.length === 0) return 0;
      const ids = picked.map((p) => p.id);
      // The boundary first, in this same transaction: whoever sees these rows gone also sees them below the boundary.
      // The state row's lock also orders concurrent batches; each still takes its own rows.
      await tx.$executeRaw`
        UPDATE usage_read_fold_state SET folded_before = ${naive(cutoff)}::timestamp
        WHERE id = 1 AND (folded_before IS NULL OR folded_before < ${naive(cutoff)}::timestamp)`;
      // Delete and count in one statement; the day rows are upserted in key order.
      await tx.$executeRaw`
        WITH gone AS (
          DELETE FROM usage_events d WHERE d.id = ANY(${ids}::text[])
          RETURNING d.memory_id, d.node_loc, d.node_id, (d.created_at)::date AS day
        )
        INSERT INTO usage_node_read_days (memory_id, node_loc, node_id, day, reads)
        SELECT memory_id, node_loc, node_id, day, count(*)::bigint FROM gone
        GROUP BY memory_id, node_loc, node_id, day
        ORDER BY memory_id NULLS FIRST, node_loc NULLS FIRST, node_id NULLS FIRST, day
        ON CONFLICT (memory_id, node_loc, node_id, day)
        DO UPDATE SET reads = usage_node_read_days.reads + EXCLUDED.reads`;
      return ids.length;
    }, { timeout: 600_000, maxWait: 60_000 });
    if (folded === 0) break;
    rows += folded;
    batches++;
    if (folded < batchSize) break;
  }
  return { dryRun: false, cutoff: naive(cutoff), rows, batches, foldedBefore: await state() };
}

/** The class name only: a database error's message can carry connection or query text. */
const errorClass = (err: unknown): string => (err instanceof Error ? err.constructor.name : typeof err);

/**
 * Start the daily fold (first run after 10 minutes). Returns the initial timer, or null when it does not start
 * (NODE_ENV=test, DISABLE_USAGE_READ_FOLD=true). A dry run unless USAGE_READ_FOLD_APPLY=true (read per run).
 */
export function startUsageReadFoldLoop(
  db: PrismaClient,
  options: { intervalMs?: number; initialDelayMs?: number } = {},
): NodeJS.Timeout | null {
  if (process.env.NODE_ENV === 'test') return null;
  if (process.env.DISABLE_USAGE_READ_FOLD === 'true') {
    console.warn('usage_read_fold.disabled');
    return null;
  }
  const run = async () => {
    try {
      const r = await foldReadUsageEvents(db, { apply: process.env.USAGE_READ_FOLD_APPLY === 'true' });
      console.log(
        `usage_read_fold.run dry_run=${r.dryRun} refused=${r.refused ?? 'none'} cutoff=${r.cutoff} rows=${r.rows} ` +
        `batches=${r.batches} folded_before=${r.foldedBefore ?? 'none'}`,
      );
    } catch (err) {
      console.error(`usage_read_fold.failed error=${errorClass(err)}`);
    }
  };
  return setTimeout(() => {
    void run();
    setInterval(run, options.intervalMs ?? DAY_MS).unref();
  }, options.initialDelayMs ?? 10 * 60 * 1000).unref();
}

if (isProcessEntry(import.meta.url)) {
  // The loop's policy for a hand run too: the class only, never a message that can carry connection or query text.
  // Loading the client, the fold and the disconnect all sit under it, so no failure reaches Node's default output.
  const fail = (err: unknown) => {
    console.error(`usage_read_fold.failed error=${errorClass(err)}`);
    process.exitCode = 1;
  };
  let client: { $disconnect(): Promise<void> } | null = null;
  try {
    const { db } = await import('../../../shared/integrations/db/client.js');
    client = db;
    console.log(JSON.stringify(await foldReadUsageEvents(db, { apply: process.argv.includes('--apply') })));
  } catch (err) {
    fail(err);
  }
  try {
    await client?.$disconnect();
  } catch (err) {
    fail(err);
  }
}
