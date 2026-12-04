/** #4098: deterministic assertions on the commit-safe forward feed; negative interleaving pins deliberately do NOT use this. */
import { afterAll, beforeAll, vi } from 'vitest';
import { Client } from 'pg';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { maintenanceUrl } from './dbWorkers.js';

/**
 * #6101: it also holds the horizon gate shared for the file (`useTeamEventHorizonGate`, below), so no known long
 * transaction runs anywhere on the instance while the file's tests wait on the horizon.
 *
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
/** How long a horizon file may wait for a long transaction to finish before its first test (its `beforeAll`). */
export const HORIZON_GATE_WAIT_MS = 540_000;
/**
 * How long a long transaction may wait for the horizon files running now to finish. Postgres grants the gate in
 * order, so it waits for the files already holding it (one per other worker at most), never for files that ask
 * after it. A caller's test timeout must allow this on top of its own work.
 */
export const LONG_TRANSACTION_GATE_WAIT_MS = 120_000;
let gateHeldShared = false;

/**
 * The #6101 pins only: run the gate's code on a lock of their own, so the real horizon files running in parallel
 * (about 28, each holding the real gate shared for 25-30 s) cannot make a pin's short exclusive wait run out. Every
 * real caller leaves it out and gets the one shared gate.
 */
export interface GateKeyOption { readonly key?: string }

/** A held gate. `release` ends the session, which releases the lock, and throws if the session was lost while held. */
export interface TeamEventHorizonGate { readonly pid: number; release(): Promise<void> }

/**
 * Take the gate on a session of its own, waiting at most `waitMs` (Postgres's `lock_timeout`, so a wait that runs
 * out ends with this error rather than a test or hook timeout that leaves the request queued). Exported for the
 * #6101 pins; tests use the two wrappers below.
 */
export async function acquireTeamEventHorizonGate(
  mode: 'shared' | 'exclusive',
  waitMs: number,
  signal?: AbortSignal,
  options: GateKeyOption = {},
): Promise<TeamEventHorizonGate> {
  const key = options.key ?? GATE_KEY;
  if (signal?.aborted) throw new Error(`team event horizon gate: the ${mode} request was aborted before it queued`);
  const client = new Client({ connectionString: maintenanceUrl() });
  // A gate session that drops releases the lock with it, so the exclusion is gone: record it and fail on release,
  // instead of letting an unhandled 'error' event take the worker down.
  let lost: Error | null = null;
  client.on('error', (error) => { lost ??= error; });
  const end = () => client.end().catch(() => undefined);
  let pid = 0;
  // An aborted caller (a test past its timeout) cancels its queued request, then ends the session. Ending alone is
  // not enough: a backend blocked on a lock does not read its client's goodbye, so the request would stay queued
  // (holding every later shared request behind it) until its lock_timeout.
  let cancelling: Promise<void> | null = null;
  const onAbort = () => {
    cancelling = (pid ? cancelBackend(pid) : Promise.resolve()).then(end);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await client.connect();
    await client.query(`SET lock_timeout = ${Math.max(1, Math.floor(waitMs))}`);
    pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    if (signal?.aborted) throw new Error('aborted');
    await client.query(
      mode === 'shared'
        ? 'SELECT pg_advisory_lock_shared(hashtextextended($1, 0))'
        : 'SELECT pg_advisory_lock(hashtextextended($1, 0))',
      [key],
    );
    if (signal?.aborted) throw new Error('aborted');
  } catch (error) {
    signal?.removeEventListener('abort', onAbort);
    await cancelling;
    await end();
    if (signal?.aborted) throw new Error(`team event horizon gate: the ${mode} request was aborted while it waited`);
    if ((error as { code?: string }).code === '55P03') {
      throw new Error(`team event horizon gate: no ${mode} hold within ${Math.round(waitMs / 1000)} seconds`);
    }
    throw error;
  }
  signal?.removeEventListener('abort', onAbort);
  return {
    pid,
    async release() {
      await end();
      if (lost) throw new Error(`team event horizon gate: the ${mode} session was lost while held (${lost.message})`);
    },
  };
}

/** Cancel the gate session's running statement (its lock wait) from a session of its own. */
async function cancelBackend(pid: number): Promise<void> {
  const canceller = new Client({ connectionString: maintenanceUrl() });
  try {
    await canceller.connect();
    await canceller.query('SELECT pg_cancel_backend($1)', [pid]);
  } catch {
    // Ending the gate session (next) still frees the lock at its lock_timeout at the latest.
  } finally {
    await canceller.end().catch(() => undefined);
  }
}

/**
 * Hold the gate shared for this file, from its first test to its last (called by `useTeamEventHorizonTimeout`).
 * `afterAll` keeps the acquire itself, not only its result, so a hold granted after a hook failure is still released.
 */
export function useTeamEventHorizonGate(): void {
  let pending: Promise<TeamEventHorizonGate> | null = null;
  beforeAll(async () => {
    pending = acquireTeamEventHorizonGate('shared', HORIZON_GATE_WAIT_MS);
    await pending;
    gateHeldShared = true;
  }, HORIZON_GATE_WAIT_MS + 30_000);
  afterAll(async () => {
    gateHeldShared = false;
    const held = pending;
    pending = null;
    const gate = await held?.catch(() => null);
    await gate?.release();
  });
}

/**
 * Run `work`, which holds one transaction open for a long time, with the gate held exclusive: it starts once no
 * horizon file is running anywhere on the instance, and no horizon file starts until it ends. It waits at most
 * `LONG_TRANSACTION_GATE_WAIT_MS` first. Pass the test's `signal` (Vitest's test context): a test that times out
 * while waiting then leaves the queue, and its work never starts after the test has ended. Never call it from a file that waits on the horizon: that file already
 * holds the gate shared, and the wait would never end.
 */
export async function withLongTransactionGate<T>(
  work: () => Promise<T>,
  signal?: AbortSignal,
  options: GateKeyOption = {},
): Promise<T> {
  if (gateHeldShared) throw new Error('withLongTransactionGate: this file holds the horizon gate shared; a long transaction here would wait on itself');
  const gate = await acquireTeamEventHorizonGate('exclusive', LONG_TRANSACTION_GATE_WAIT_MS, signal, options);
  let result: T;
  try {
    result = await work();
  } catch (error) {
    await gate.release().catch(() => undefined);
    throw error;
  }
  await gate.release();
  return result;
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
