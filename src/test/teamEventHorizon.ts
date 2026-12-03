/** #4098: deterministic assertions on the commit-safe forward feed; negative interleaving pins deliberately do NOT use this. */
import { afterAll, beforeAll, vi } from 'vitest';
import { Client } from 'pg';
import type { PrismaClient } from '../generated/prisma/index.js';
import { maintenanceUrl } from './dbWorkers.js';

/**
 * #4316 item 3: a file whose tests wait on the horizon sets its own 60 s timeout by calling this, replacing the
 * import side effect this module used to have (a top-level `vi.setConfig` on every importer). xmin is
 * cluster-wide: another transaction can briefly delay an otherwise committed fixture, so waiting can legitimately
 * outgrow the default 5 s. 60 s covers a settle's 20 s budget twice (#5165).
 */
export function useTeamEventHorizonTimeout(): void {
  vi.setConfig({ testTimeout: 60_000 });
  useTeamEventHorizonGate();
}

/**
 * #6101: the horizon gate. The horizon is the oldest open transaction on the whole Postgres instance, so a test
 * that holds one transaction open for a minute (a large subtree move) stalls every horizon wait in every other
 * worker database until it commits, and the 20 s settle budget runs out (the holders those failures named were the
 * move's `UPDATE edges` / `INSERT INTO urn_aliases`). The gate is one advisory lock in the instance's `postgres`
 * database, so it spans every worker database and every concurrent run on the instance: a file that waits on the
 * horizon holds it SHARED from its first test to its last, and a known long transaction runs under it EXCLUSIVE
 * (`withLongTransactionGate`). The two never overlap; the settle budget and the product horizon are unchanged.
 * Postgres queues a shared request behind a waiting exclusive one, so neither side starves.
 */
const GATE_KEY = 'hadron-test:team-event-horizon-gate';
/** How long a horizon file may wait for a long transaction to finish before its first test. */
export const HORIZON_GATE_WAIT_MS = 600_000;
let gateHeldShared = false;

/**
 * Take the gate on a session of its own; the returned function ends that session, which releases the lock, so a
 * crashed file can never leave the gate held. Exported for the #6101 pins; tests use the two wrappers below.
 */
export async function acquireTeamEventHorizonGate(mode: 'shared' | 'exclusive'): Promise<() => Promise<void>> {
  const client = new Client({ connectionString: maintenanceUrl() });
  await client.connect();
  const release = () => client.end().catch(() => undefined);
  try {
    await client.query(
      mode === 'shared'
        ? 'SELECT pg_advisory_lock_shared(hashtextextended($1, 0))'
        : 'SELECT pg_advisory_lock(hashtextextended($1, 0))',
      [GATE_KEY],
    );
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

/** Hold the gate shared for this file (called by `useTeamEventHorizonTimeout`). */
export function useTeamEventHorizonGate(): void {
  let release: (() => Promise<void>) | null = null;
  beforeAll(async () => {
    release = await acquireTeamEventHorizonGate('shared');
    gateHeldShared = true;
  }, HORIZON_GATE_WAIT_MS);
  afterAll(async () => {
    gateHeldShared = false;
    await release?.();
    release = null;
  });
}

/**
 * Run `work`, which holds one transaction open for a long time, with the gate held exclusive: it starts once no
 * horizon file is running anywhere on the instance, and no horizon file starts until it ends. Never call it from a
 * file that waits on the horizon: that file already holds the gate shared, and the wait would never end.
 */
export async function withLongTransactionGate<T>(work: () => Promise<T>): Promise<T> {
  if (gateHeldShared) throw new Error('withLongTransactionGate: this file holds the horizon gate shared; a long transaction here would wait on itself');
  const release = await acquireTeamEventHorizonGate('exclusive');
  try {
    return await work();
  } finally {
    await release();
  }
}
/** Wait budget for one settle. The horizon is instance-wide (cor:agt:050:11), so another file's open transaction can hold it. */
export const TEAM_EVENT_HORIZON_WAIT_MS = 20_000;
const POLL_MS = 50;
/**
 * #5165: on a timeout, name the holders (test output only, never a product log line). Rows come from
 * pg_stat_activity for the whole instance, because the horizon is the oldest open transaction on the instance.
 */
async function describeHorizonHolders(db: Pick<PrismaClient, '$queryRaw'>): Promise<string> {
  try {
    const rows = await db.$queryRaw<Array<Record<string, unknown>>>`
      SELECT pid, datname, state, wait_event_type, wait_event,
             backend_xid::text AS backend_xid, backend_xmin::text AS backend_xmin,
             to_char(now() - xact_start, 'HH24:MI:SS.MS') AS xact_age,
             left(regexp_replace(query, '\s+', ' ', 'g'), 200) AS query
        FROM pg_stat_activity
       WHERE pid <> pg_backend_pid() AND xact_start IS NOT NULL
         AND (backend_xid IS NOT NULL OR backend_xmin IS NOT NULL)
       ORDER BY xact_start ASC LIMIT 10`;
    return rows.length ? JSON.stringify(rows) : 'none visible in pg_stat_activity';
  } catch (error) {
    return `holder lookup failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
export async function settleTeamEventHorizon(
  db: Pick<PrismaClient, '$queryRaw'>,
  options: { budgetMs?: number } = {},
): Promise<void> {
  const budgetMs = options.budgetMs ?? TEAM_EVENT_HORIZON_WAIT_MS;
  const [{ x }] = await db.$queryRaw<Array<{ x: string }>>`SELECT pg_current_xact_id()::text AS x`;
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const [{ done }] = await db.$queryRaw<Array<{ done: boolean }>>`
      SELECT pg_snapshot_xmin(pg_current_snapshot()) > ${x}::xid8 AS done`;
    if (done) return;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
  throw new Error(
    `team event horizon: an older transaction stayed open for ${Math.round(budgetMs / 1000)} seconds; holders: ${await describeHorizonHolders(db)}`,
  );
}
/** Preserve the real resolvers/gates; only wait before positive forward-read fixture assertions. */
export function settledTeamEventQueries<T extends Record<string, any>>(queries: T, db: Pick<PrismaClient, '$queryRaw'>): T {
  const wrapped = { ...queries };
  for (const name of ['agentTeamEvents', 'agentTeamEventsPage']) {
    const read = queries[name];
    if (typeof read !== 'function') continue;
    (wrapped as Record<string, any>)[name] = async (...args: any[]) => {
      if (args[1]?.newestFirst !== true) await settleTeamEventHorizon(db);
      return read(...args);
    };
  }
  return wrapped;
}
