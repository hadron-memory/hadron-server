import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { workerActivitySql, loadAppWorkerActivity } from '../../api/graphql/schema/resolvers.worker.js';
import type { Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../lib/workerSignature.js';
import { everyRowProbe, swapProbeFragments, rolledBack as rolledBackIn, type RolledBackOptions } from '../sessionActivityProbe.js';

/**
 * #4397: the roster's per-session latest-activity probe is ONE probe of usage_events_session_activity_idx, not a read
 * of every activity row of every open session (the 2026-11-17 P2028 incident). Plan and buffers are pinned under
 * skewed, ANALYZEd statistics in a transaction that always rolls back (seeds and ANALYZE never escape).
 */
const APP = 'app-4397';
const NOW = new Date('2026-11-17T12:00:00Z');
const HEAVY_ROWS = 60_000;

type Tx = Prisma.TransactionClient;
const rolledBack = <T>(fn: (tx: Tx) => Promise<T>, o: RolledBackOptions = {}) => rolledBackIn(db, fn, { timeout: 120_000, ...o });

const roster = (): Prisma.Sql => workerActivitySql(Prisma.sql`w.app_id = ${APP}`, NOW);

/**
 * #4627: "the buffers bound is not vacuous" — the every-row shape must read FAR more than the per-session probe under the
 * same skew. The bar is a ratio over the probe's own reading, so the margin depends on how many buffers the probe touched
 * on that run, which varies with the environment. Measured: private PG17, probe 49 or 67 / every-row 707; CI shard 2
 * (PG 17.12), probe 72 / every-row 712 in both failing runs 44806192859 and 44813299117 (their `720` is 10 x the probe,
 * so 72 is exact), and probe 67 / every-row 710 in diagnostic run 44831396073. Why the shard's probe reads 67-72 rather
 * than 49 is NOT confirmed. At 5x the every-row reading of ~710 fails only once the probe passes 142 buffers, about twice
 * the highest probe reading measured anywhere, while the old 10x bar had no margin left on the shard (720 > 712).
 */
const EVERY_ROW_MIN_RATIO = 5;
const everyRowFarLarger = (probeBuffers: number, everyRowBuffers: number): boolean =>
  everyRowBuffers > probeBuffers * EVERY_ROW_MIN_RATIO;
/** Names both sides and the server, so a failure says which one moved. */
const everyRowBoundMessage = (probeBuffers: number, everyRowBuffers: number, pg: string): string =>
  `every-row shape read ${everyRowBuffers} buffers, per-session probe read ${probeBuffers}; need every-row > ${EVERY_ROW_MIN_RATIO} x probe (${probeBuffers * EVERY_ROW_MIN_RATIO}); Postgres ${pg}`;

/** The pre-#4397 probe (#1952's max over `created_at + interval '0'`): reads every activity row of the session. */
function everyRowShape(sql: Prisma.Sql): Prisma.Sql {
  return everyRowProbe(sql, "max(e.created_at + interval '0')");
}

async function seed(tx: Tx, heavy: number): Promise<void> {
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO workers (id, app_id, agent_id, name, slug, signature, trailer)
    SELECT w.*, ${WORKER_SIGNATURE_DEFAULTS.signature}, ${WORKER_SIGNATURE_DEFAULTS.trailer}
    FROM (VALUES
      ('w4397-heavy', ${APP}, 'agent-4397', 'Heavy', 'heavy'),
      ('w4397-empty', ${APP}, 'agent-4397', 'Empty', 'empty'),
      ('w4397-nonact', ${APP}, 'agent-4397', 'NonAct', 'nonact'),
      ('w4397-closed', ${APP}, 'agent-4397', 'Closed', 'closed'),
      ('w4397-expired', ${APP}, 'agent-4397', 'Expired', 'expired')) AS w(id, app_id, agent_id, name, slug)`);
  await tx.$executeRawUnsafe(`
    INSERT INTO sessions (id, worker_id, type, started_at, updated_at, ended_at, auto_expired_at) VALUES
      ('s4397-heavy',  'w4397-heavy',  'DEVELOPER', '2026-11-01 00:00:00', '2026-11-01 00:00:00', NULL, NULL),
      ('s4397-empty',  'w4397-empty',  'DEVELOPER', '2026-11-10 00:00:00', '2026-11-10 00:00:00', NULL, NULL),
      ('s4397-nonact', 'w4397-nonact', 'DEVELOPER', '2026-11-10 00:00:00', '2026-11-10 00:00:00', NULL, NULL),
      ('s4397-closed', 'w4397-closed', 'DEVELOPER', '2026-11-05 00:00:00', '2026-11-06 00:00:00', '2026-11-06 00:00:00', NULL),
      ('s4397-expired','w4397-expired','DEVELOPER', '2026-11-05 00:00:00', '2026-11-06 00:00:00', '2026-11-06 00:00:00', '2026-11-06 00:00:00')`);
  await tx.$executeRawUnsafe(`
    INSERT INTO usage_events (id, type, session_id, counts_as_activity, created_at)
    SELECT 'ue4397-h-' || g, 'tool_call', 's4397-heavy', true, timestamp '2026-11-01 00:00:01' + g * interval '10 seconds'
    FROM generate_series(1, ${heavy}) g`);
  // Many small sessions, so the statistics are skewed like production's.
  await tx.$executeRawUnsafe(`
    INSERT INTO usage_events (id, type, session_id, counts_as_activity, created_at)
    SELECT 'ue4397-s-' || g, 'tool_call', 's4397-small-' || (g % 400), true, timestamp '2026-10-01' + g * interval '1 second'
    FROM generate_series(1, 4000) g`);
  await tx.$executeRawUnsafe(`
    INSERT INTO usage_events (id, type, session_id, counts_as_activity, created_at) VALUES
      -- newest row of s4397-nonact is NOT activity: the answer is the older activity row
      ('ue4397-na1', 'tool_call', 's4397-nonact', true,  '2026-11-12 08:00:00'),
      ('ue4397-na2', 'tool_call', 's4397-nonact', false, '2026-11-16 08:00:00'),
      -- closed + updated_at >= ended_at and not auto-expired: its events are not read (#4271)
      ('ue4397-c1', 'tool_call', 's4397-closed', true, '2026-11-05 12:00:00'),
      ('ue4397-c2', 'tool_call', 's4397-closed', true, '2026-11-16 12:00:00'),
      -- auto-expired: the exclusion does not apply, its events are read
      ('ue4397-x1', 'tool_call', 's4397-expired', true, '2026-11-05 12:00:00'),
      ('ue4397-x2', 'tool_call', 's4397-expired', true, '2026-11-05 18:00:00')`);
  await tx.$executeRawUnsafe('ANALYZE usage_events');
}

interface PlanNode { 'Node Type': string; 'Index Name'?: string; 'Shared Hit Blocks': number; 'Shared Read Blocks': number; Plans?: PlanNode[] }
const walk = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(walk)];

async function analyze(tx: Tx, sql: Prisma.Sql): Promise<{ buffers: number; indexes: string[]; text: string }> {
  const rows = await tx.$queryRaw<{ 'QUERY PLAN': { Plan: PlanNode }[] }[]>(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`);
  const root = rows[0]['QUERY PLAN'][0].Plan;
  const indexes = walk(root).flatMap((n) => (n['Index Name'] ? [n['Index Name']] : []));
  return { buffers: root['Shared Hit Blocks'] + root['Shared Read Blocks'], indexes, text: JSON.stringify(root) };
}

describe('#4397 roster liveness: one probe per open session', () => {
  // #4399 item 5: the 60k-row seed is the churn (every rolled-back insert leaves a dead tuple), so the two plan pins share ONE
  // seed and one transaction, and the tables are vacuumed afterwards.
  let heavyRun: { fix: Awaited<ReturnType<typeof analyze>>; every: Awaited<ReturnType<typeof analyze>>; pg: string };
  beforeAll(async () => {
    heavyRun = await rolledBack(async (tx) => {
      await seed(tx, HEAVY_ROWS);
      const [{ pg }] = await tx.$queryRaw<{ pg: string }[]>`SELECT current_setting('server_version') AS pg`;
      return { fix: await analyze(tx, roster()), every: await analyze(tx, everyRowShape(roster())), pg };
    }, { seedWithoutParents: true });
  }, 120_000);
  afterAll(async () => {
    for (const t of ['usage_events', 'sessions', 'workers']) await db.$executeRawUnsafe(`VACUUM ${t}`);
  }, 120_000);

  it('reads a bounded number of buffers however many activity rows a session holds, never walks created_at_idx', () => {
    const fix = heavyRun.fix;
    expect(fix.indexes, fix.text).not.toContain('usage_events_created_at_idx');
    expect(fix.indexes, fix.text).toContain('usage_events_session_activity_idx');
    // A probe's cost, not a scan's: the heavy session's 60k activity rows would be hundreds of pages.
    expect(fix.buffers, fix.text).toBeLessThan(150);
  });

  it('the buffers bound is not vacuous: the every-row shape (main) reads far more under the same skew', () => {
    const { fix, every, pg } = heavyRun;
    expect(everyRowFarLarger(fix.buffers, every.buffers), everyRowBoundMessage(fix.buffers, every.buffers, pg)).toBe(true);
  });

  it('the answer is the newest QUALIFYING row, NULL when none (cor:agt:020:11 rules 3, 4)', async () => {
    const rows = await rolledBack(async (tx) => {
      await seed(tx, 100);
      return tx.$queryRaw<{ workerId: string; lastActiveAt: Date }[]>(
        Prisma.sql`SELECT r."workerId", r."lastActiveAt" FROM (${roster()}) r ORDER BY r."workerId"`,
      );
    }, { seedWithoutParents: true });
    const at = Object.fromEntries(rows.map((r) => [r.workerId, r.lastActiveAt?.toISOString()]));
    // heavy: newest of 100 rows at +10s steps
    expect(at['w4397-heavy']).toBe('2026-11-01T00:16:41.000Z');
    // never driven: falls back to startedAt/updatedAt, not NULL and not "now"
    expect(at['w4397-empty']).toBe('2026-11-10T00:00:00.000Z');
    // newest row is not activity: the older activity row wins
    expect(at['w4397-nonact']).toBe('2026-11-12T08:00:00.000Z');
    // closed and capped by its own stamps: activity is capped at ended_at whatever the events say
    expect(at['w4397-closed']).toBe('2026-11-06T00:00:00.000Z');
    // auto-expired: the exclusion does not apply, its events are read (newest 18:00 is before the end, so uncapped)
    expect(at['w4397-expired']).toBe('2026-11-05T18:00:00.000Z');
  });
});

describe('#4627 the not-vacuous bound, at measured numbers', () => {
  it('holds at the CI shard numbers (fix 72, every 712), where the old 10x bar failed', () => {
    expect(everyRowFarLarger(72, 712)).toBe(true);
  });
  it('holds at the local PG17 numbers (fix 49, every 707)', () => {
    expect(everyRowFarLarger(49, 707)).toBe(true);
  });
  it('holds at the diagnostic shard reading (probe 67, every-row 710, run 44831396073)', () => {
    expect(everyRowFarLarger(67, 710)).toBe(true);
  });
  it('has headroom to about twice the highest measured probe: 142 holds at every-row 712, 143 does not', () => {
    expect(everyRowFarLarger(142, 712)).toBe(true);
    expect(everyRowFarLarger(143, 712)).toBe(false);
  });
  it('still fails when the every-row shape is no longer far larger', () => {
    expect(everyRowFarLarger(72, 73)).toBe(false);
    expect(everyRowFarLarger(72, 72 * 2)).toBe(false);
    // The cutoff is strict: at a probe of 72 the every-row shape needs MORE than 360.
    expect(everyRowFarLarger(72, 360)).toBe(false);
    expect(everyRowFarLarger(72, 361)).toBe(true);
    expect(everyRowFarLarger(149, 149 * 4)).toBe(false);
  });
  it('the failure message names both readings and the Postgres version', () => {
    const m = everyRowBoundMessage(72, 712, '17.6');
    for (const part of ['every-row shape read 712 buffers', 'per-session probe read 72;', 'Postgres 17.6']) expect(m).toContain(part);
  });
});

describe('#4397 the plan settings are transaction-local (they never reach the pool)', () => {
  // A leak would silently change plans fleet-wide. The read goes through the shipped entry point, then EVERY pooled
  // connection is asked for the two settings: set_config(..., false) (session scope) leaves one of them off on the
  // connection the read used, so the sweep below finds it. The defaults are read first, not assumed.
  it('after the roster read, no pooled connection sees enable_incremental_sort or jit changed', async () => {
    const show = async (): Promise<{ sort: string; jit: string }> => {
      const [r] = await db.$queryRaw<{ sort: string; jit: string }[]>`SELECT current_setting('enable_incremental_sort') AS sort, current_setting('jit') AS jit`;
      return r;
    };
    const before = await show();
    await loadAppWorkerActivity({ db } as unknown as Context, APP, { now: NOW });
    const seen = await Promise.all(Array.from({ length: 40 }, () => show()));
    for (const s of seen) expect(s).toEqual(before);
  });
});

describe('#4397 the plan settings are applied by the real read path (#4399 item 3)', () => {
  // The pins above call setWorkerActivityPlanSettings themselves, so they say nothing about whether queryWorkerActivity
  // does. These run the shipped entry point WITHOUT the pins' own call and read the settings back on the transaction the
  // read ran on. set_config(..., true) outside a transaction is a silent no-op, so reading it back in that same
  // transaction is what shows it took effect.
  type Settings = { sort: string; jit: string };
  const show = async (c: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<Settings> => {
    const [r] = await c.$queryRaw<Settings[]>`SELECT current_setting('enable_incremental_sort') AS sort, current_setting('jit') AS jit`;
    return r;
  };

  it('on a caller\'s transaction, the read leaves incremental sort and jit off for that transaction', async () => {
    const r = await rolledBack(async (tx) => {
      const before = await show(tx);
      await loadAppWorkerActivity({ db: tx } as unknown as Context, APP, { now: NOW });
      return { before, after: await show(tx) };
    }, { planSettings: false });
    expect(r.before.sort).not.toBe('off'); // the pins above set it themselves; here nothing has
    expect(r.after).toEqual({ sort: 'off', jit: 'off' });
  });

  it('on the shared client, the settings are in force inside the transaction the read opens', async () => {
    let inside: Settings | undefined;
    const spy = new Proxy(db as any, {
      get(target, prop, recv) {
        if (prop !== '$transaction') return Reflect.get(target, prop, recv);
        return (f: (tx: Tx) => Promise<unknown>, ...rest: unknown[]) => target.$transaction(async (tx: Tx) => {
          const out = await f(tx);
          inside = await show(tx);
          return out;
        }, ...rest);
      },
    });
    await loadAppWorkerActivity({ db: spy } as unknown as Context, APP, { now: NOW });
    expect(inside).toEqual({ sort: 'off', jit: 'off' });
  });
});

describe('swapProbeFragments (the shared shape helper, #4399 item 2)', () => {
  const sql = Prisma.sql`SELECT a   FROM t
      ORDER BY x DESC,
      y DESC LIMIT 1`;
  const text = (q: Prisma.Sql) => q.strings.join('?');

  it('matches a fragment across any whitespace and inserts the replacement literally ($ is not a pattern)', () => {
    expect(text(swapProbeFragments(sql, [['ORDER BY x DESC, y DESC LIMIT 1', "$& $1 'x'"]]))).toContain("$& $1 'x'");
  });
  it('refuses a fragment that is absent or occurs more than once, counting occurrences not chunks', () => {
    expect(() => swapProbeFragments(sql, [['NOT THERE', '']])).toThrow(/found 0/);
    expect(() => swapProbeFragments(Prisma.sql`a b a ${1} c`, [['a', 'z']])).toThrow(/found 2/);
    expect(() => swapProbeFragments(Prisma.sql`a b a`, [['a', 'z']])).toThrow(/found 2/);
  });
});
