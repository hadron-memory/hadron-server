/**
 * #5789 — a deterministic two-transaction harness for the organization rename cascade racing a single Agent or App
 * rename, driven through the real public mutations (`updateOrganization`, `updateAgent`, `updateApp`).
 *
 * `pauseAfter` holds ONE interactive transaction open just after the first raw statement whose SQL matches, until the test
 * releases it. Every interactive transaction opened while the harness is installed runs under a short `lock_timeout`, so a
 * lock cycle or an unbounded wait fails the test with 55P03 instead of hanging it (acceptance 4: a bounded-time control,
 * which shows the tested paths complete, not global deadlock freedom).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { vi } from 'vitest';
import { db } from '../../integrations/db/client.js';

/** The `lock_timeout` every transaction the harness sees runs under. */
export const RACE_LOCK_TIMEOUT = '5s';

export interface Pause {
  /** Resolves once the paused transaction has run its matching statement and is holding its locks. */
  reached: Promise<void>;
  /** Lets the paused transaction go on to commit. */
  release: () => void;
  /** Whether a statement matched. */
  fired: () => boolean;
  /** The backend PID of the paused transaction, once it has matched. */
  pausedPid: () => number | undefined;
  /**
   * The transactions the mutation `raceUnderPause` started under `party` has open right now: each one's backend PID and
   * the unique, transaction-local `application_name` it runs under. A transaction leaves this list when it ends, and its
   * tag dies with it (`SET LOCAL`), so a pooled connection reused by any other transaction never carries it.
   */
  openOf: (party: Party) => readonly Contender[];
  restore: () => void;
}

/** Which of the two raced mutations opened a transaction. */
export type Party = 'first' | 'second';

/** One open transaction of a party: its backend and the tag that identifies this transaction, not the connection. */
export interface Contender {
  pid: number;
  tag: string;
}

let tagSequence = 0;

/**
 * The mutation the current async context belongs to. `raceUnderPause` starts each mutation inside `run`, so every
 * transaction it opens (and nothing else) carries that party, however the two interleave in time.
 */
const partyOf = new AsyncLocalStorage<Party>();

type Raw = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;

/** Install the harness: pause the first transaction that runs a raw statement whose SQL contains `marker`. */
export function pauseAfter(marker: string): Pause {
  const transaction = db.$transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
  let fired = false;
  let pid: number | undefined;
  const open: Record<Party, Contender[]> = { first: [], second: [] };
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => { reach = r; });
  const released = new Promise<void>((r) => { release = r; });
  const spy = vi.spyOn(db, '$transaction').mockImplementation((async (input: unknown, options: unknown) => {
    if (typeof input !== 'function') return transaction(input, options);
    return transaction(async (tx: Record<string, unknown>) => {
      await (tx.$executeRawUnsafe as (sql: string) => Promise<unknown>)(`SET LOCAL lock_timeout = '${RACE_LOCK_TIMEOUT}'`);
      const [{ backend }] = await (tx.$queryRawUnsafe as (sql: string) => Promise<{ backend: number }[]>)(
        'SELECT pg_backend_pid() AS backend',
      );
      const party = partyOf.getStore();
      let mine: Contender | undefined;
      if (party) {
        // Unique per transaction, and transaction-local: Postgres reverts it at commit or rollback, and pg_stat_activity
        // shows it only while this transaction is open on this backend.
        mine = { pid: backend, tag: `race5789-${process.pid}-${party}-${++tagSequence}` };
        await (tx.$executeRawUnsafe as (sql: string) => Promise<unknown>)(`SET LOCAL application_name = '${mine.tag}'`);
        open[party].push(mine);
      }
      const wrap = (raw: Raw): Raw => async (strings, ...values) => {
        const out = await raw(strings, ...values);
        if (!fired && strings.join('?').includes(marker)) {
          fired = true;
          pid = backend;
          reach();
          await released;
        }
        return out;
      };
      const paused = new Proxy(tx, {
        get(target, property) {
          const value = Reflect.get(target, property);
          if (property === '$queryRaw' || property === '$executeRaw') return wrap((value as Raw).bind(target));
          return value;
        },
      });
      try {
        return await (input as (t: unknown) => Promise<unknown>)(paused);
      } finally {
        if (party && mine) open[party] = open[party].filter((c) => c !== mine);
      }
    }, options);
  }) as never);
  return { reached, release, fired: () => fired, pausedPid: () => pid, openOf: (party) => open[party], restore: () => spy.mockRestore() };
}

/** How long the harness itself may take to reach each rendezvous before it fails the test. */
export const RACE_HARNESS_DEADLINE_MS = 10_000;

/**
 * Run one schedule: start `first`, wait until it is paused at the marker, start `second`, wait until `second`'s
 * transaction is blocked on a lock the paused transaction holds, then release. Fails promptly, rather than at the
 * test timeout, if `first` settles before reaching the marker or `second` settles before it blocks. Whatever happens,
 * the pause is released and every started mutation is awaited before this returns, so no write outlives the test.
 */
export async function raceUnderPause(
  pause: Pause,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<PromiseSettledResult<unknown>[]> {
  const started: Promise<unknown>[] = [];
  const start = (party: Party, run: () => Promise<unknown>): Promise<unknown> => {
    const p = partyOf.run(party, () => Promise.resolve().then(run));
    p.catch(() => undefined); // observed below; never an unhandled rejection
    started.push(p);
    return p;
  };
  /** A promise that rejects when `p` settles: settling at this point is the schedule failing. */
  const settlesEarly = (p: Promise<unknown>, what: string): Promise<never> => {
    const early = p.then(
      () => { throw new Error(`${what} settled before the schedule expected it to`); },
      (e: unknown) => { throw e; },
    );
    early.catch(() => undefined);
    return early;
  };
  try {
    const a = start('first', first);
    await withDeadline(Promise.race([pause.reached, settlesEarly(a, 'the first mutation')]), 'the pause marker');
    const pid = pause.pausedPid();
    if (pid === undefined) throw new Error('the pause fired without a backend pid');
    if (!pause.openOf('first').some((c) => c.pid === pid)) throw new Error('the paused transaction is not one the first mutation opened');
    // The contender is a transaction the second mutation opened: tagged by its async context, not by when it began.
    const b = start('second', second);
    const polling = { stop: false };
    try {
      await withDeadline(
        Promise.race([
          untilContenderBlockedBy(pid, () => pause.openOf('second'), polling),
          settlesEarly(b, 'the second mutation'),
        ]),
        'the second transaction blocking on the paused one',
      );
    } finally {
      polling.stop = true;
    }
  } finally {
    // On every path, a failed rendezvous included: let the paused transaction go and wait for both mutations, so
    // neither writes after this test has moved on to the next one's cleanDb.
    pause.release();
    await Promise.allSettled(started);
  }
  return Promise.allSettled(started);
}

async function withDeadline<T>(p: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the race harness did not reach ${what} in time`)), RACE_HARNESS_DEADLINE_MS);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait until an open transaction of the second mutation (`contenders`) is blocked by the paused transaction's backend
 * (`pg_blocking_pids(contender)` names it). The backend must still run under that transaction's own tag in the same
 * statement that reads its blockers, so a PID the second mutation used earlier and an unrelated transaction now holds
 * does not count; nor does another backend, or a wait on any other lock.
 */
async function untilContenderBlockedBy(
  pausedPid: number,
  contenders: () => readonly Contender[],
  polling: { stop: boolean },
): Promise<void> {
  while (!polling.stop) {
    const live = contenders().filter((c) => c.pid !== pausedPid);
    if (live.length > 0) {
      const pids = live.map((c) => c.pid);
      const tags = live.map((c) => c.tag);
      const [{ n }] = await db.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n
        FROM unnest(${pids}::int[], ${tags}::text[]) AS c(pid, tag)
        JOIN pg_stat_activity a ON a.pid = c.pid AND a.application_name = c.tag
        WHERE ${pausedPid}::int = ANY(pg_blocking_pids(c.pid))
      `;
      if (n > 0) return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The alias rows of one entity, as `old -> replacement`, sorted. */
export async function aliasesOf(entityType: 'AGENT' | 'APP', entityId: string): Promise<string[]> {
  const rows = await db.urnAlias.findMany({ where: { entityType, entityId }, select: { urn: true, replacedByUrn: true } });
  return rows.map((r) => `${r.urn} -> ${r.replacedByUrn}`).sort();
}
