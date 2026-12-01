/**
 * #5789 — a deterministic two-transaction harness for the organization rename cascade racing a single Agent or App
 * rename, driven through the real public mutations (`updateOrganization`, `updateAgent`, `updateApp`).
 *
 * `pauseAfter` holds ONE interactive transaction open just after the first raw statement whose SQL matches, until the test
 * releases it. Every interactive transaction opened while the harness is installed runs under a short `lock_timeout`, so a
 * lock cycle or an unbounded wait fails the test with 55P03 instead of hanging it (acceptance 4: a bounded-time control,
 * which shows the tested paths complete, not global deadlock freedom).
 */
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
  restore: () => void;
}

type Raw = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;

/** Install the harness: pause the first transaction that runs a raw statement whose SQL contains `marker`. */
export function pauseAfter(marker: string): Pause {
  const transaction = db.$transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
  let fired = false;
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => { reach = r; });
  const released = new Promise<void>((r) => { release = r; });
  const spy = vi.spyOn(db, '$transaction').mockImplementation((async (input: unknown, options: unknown) => {
    if (typeof input !== 'function') return transaction(input, options);
    return transaction(async (tx: Record<string, unknown>) => {
      await (tx.$executeRawUnsafe as (sql: string) => Promise<unknown>)(`SET LOCAL lock_timeout = '${RACE_LOCK_TIMEOUT}'`);
      const wrap = (raw: Raw): Raw => async (strings, ...values) => {
        const out = await raw(strings, ...values);
        if (!fired && strings.join('?').includes(marker)) {
          fired = true;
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
      return (input as (t: unknown) => Promise<unknown>)(paused);
    }, options);
  }) as never);
  return { reached, release, fired: () => fired, restore: () => spy.mockRestore() };
}

/**
 * Wait until another backend on this database is blocked on a lock: the second transaction has reached the row the
 * paused one holds. Bounded, so a schedule that never blocks fails here rather than releasing too early.
 */
export async function untilSomeoneWaitsOnALock(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [{ n }] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
    `;
    if (n > 0) return;
    if (Date.now() > deadline) throw new Error('no transaction blocked on a lock in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The alias rows of one entity, as `old -> replacement`, sorted. */
export async function aliasesOf(entityType: 'AGENT' | 'APP', entityId: string): Promise<string[]> {
  const rows = await db.urnAlias.findMany({ where: { entityType, entityId }, select: { urn: true, replacedByUrn: true } });
  return rows.map((r) => `${r.urn} -> ${r.replacedByUrn}`).sort();
}
