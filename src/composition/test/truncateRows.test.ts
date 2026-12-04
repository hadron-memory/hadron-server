/**
 * cleanDb's TRUNCATEs rewrite only the tables that hold rows (truncateRowsSql in helpers.ts). A bare TRUNCATE gave
 * guarantees every test in the suite leans on without saying so; these pin that the cheaper statement keeps each one:
 * every listed table ends empty, CASCADE still reaches tables outside the list, a missing list entry still fails loudly,
 * and a late writer's uncommitted row is still waited for rather than missed.
 *
 * The scratch tables live in this worker's own database clone for this file only (dropped in afterAll).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createPriceRowForTest, truncateRowsSql } from '../../shared/test/helpers.js';
import { waitForLockWaiters } from '../../shared/test/lockWait.js';

const SCRATCH = ['zz_trunc_g', 'zz_trunc_c', 'zz_trunc_p', 'zz_trunc_b', 'zz_trunc_a', 'zz_trunc_s', 'zz_trunc_x', 'zz_trunc_y'];

/** Drop the scratch tables, children first (CASCADE for the pair that reference each other). */
async function dropScratch(): Promise<void> {
  for (const t of SCRATCH) await db.$executeRawUnsafe(`DROP TABLE IF EXISTS public.${t} CASCADE`);
}

/** The file a table currently lives in: TRUNCATE gives the table a new one, a skipped table keeps its own. */
async function fileOf(table: string): Promise<string> {
  const rows = await db.$queryRawUnsafe<{ f: bigint | number | string }[]>(`SELECT pg_relation_filenode('public.${table}'::regclass) AS f`);
  return String(rows[0].f);
}

/** How many rows a table holds. */
async function countOf(table: string): Promise<number> {
  const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM public.${table}`);
  return Number(rows[0].n);
}

/** The SQLSTATE of a rejected raw statement, read from wherever the driver put it. */
function sqlStateOf(err: unknown): string {
  const e = err as { code?: string; meta?: { code?: string }; message?: string };
  return e.meta?.code ?? /Code: `(\w{5})`/.exec(e.message ?? '')?.[1] ?? e.code ?? '';
}

beforeAll(async () => {
  await dropScratch();
  // a, b: unrelated tables. p <- c <- g: a chain of foreign keys; c's reference is nullable.
  await db.$executeRawUnsafe('CREATE TABLE public.zz_trunc_a (id int PRIMARY KEY)');
  await db.$executeRawUnsafe('CREATE TABLE public.zz_trunc_b (id int PRIMARY KEY)');
  await db.$executeRawUnsafe('CREATE TABLE public.zz_trunc_p (id int PRIMARY KEY)');
  await db.$executeRawUnsafe('CREATE TABLE public.zz_trunc_c (id int PRIMARY KEY, p_id int REFERENCES public.zz_trunc_p(id))');
  await db.$executeRawUnsafe('CREATE TABLE public.zz_trunc_g (id int PRIMARY KEY, c_id int NOT NULL REFERENCES public.zz_trunc_c(id))');
  // s references itself; x and y reference each other.
  await db.$executeRawUnsafe('CREATE TABLE public.zz_trunc_s (id int PRIMARY KEY, parent_id int REFERENCES public.zz_trunc_s(id))');
  await db.$executeRawUnsafe('CREATE TABLE public.zz_trunc_x (id int PRIMARY KEY, y_id int)');
  await db.$executeRawUnsafe('CREATE TABLE public.zz_trunc_y (id int PRIMARY KEY, x_id int REFERENCES public.zz_trunc_x(id))');
  await db.$executeRawUnsafe('ALTER TABLE public.zz_trunc_x ADD FOREIGN KEY (y_id) REFERENCES public.zz_trunc_y(id)');
});

afterAll(async () => {
  await dropScratch();
});

beforeEach(async () => {
  await db.$executeRawUnsafe(
    'TRUNCATE public.zz_trunc_a, public.zz_trunc_b, public.zz_trunc_p, public.zz_trunc_c, public.zz_trunc_g, public.zz_trunc_s, public.zz_trunc_x, public.zz_trunc_y',
  );
});

describe('truncateRowsSql', () => {
  it('empties a table that holds a row and leaves an empty table\'s file alone', async () => {
    await db.$executeRawUnsafe('INSERT INTO public.zz_trunc_b VALUES (1), (2)');
    const before = { a: await fileOf('zz_trunc_a'), b: await fileOf('zz_trunc_b') };

    await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_a', 'zz_trunc_b']));

    expect(await countOf('zz_trunc_b')).toBe(0);
    expect(await fileOf('zz_trunc_b')).not.toBe(before.b);
    expect(await fileOf('zz_trunc_a')).toBe(before.a);
  });

  it('does nothing at all when every listed table is empty', async () => {
    const before = [await fileOf('zz_trunc_a'), await fileOf('zz_trunc_b')];
    await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_a', 'zz_trunc_b']));
    expect([await fileOf('zz_trunc_a'), await fileOf('zz_trunc_b')]).toEqual(before);
  });

  it('with cascade, empties tables that reference an EMPTY listed table from outside the list, down the chain', async () => {
    // c's reference is null, so it holds a row while the listed table p holds none: TRUNCATE p CASCADE empties c and g anyway.
    await db.$executeRawUnsafe('INSERT INTO public.zz_trunc_c VALUES (1, NULL)');
    await db.$executeRawUnsafe('INSERT INTO public.zz_trunc_g VALUES (1, 1)');
    const pBefore = await fileOf('zz_trunc_p');

    await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_p'], { cascade: true }));

    expect([await countOf('zz_trunc_c'), await countOf('zz_trunc_g')]).toEqual([0, 0]);
    // p held nothing and references nothing that was truncated, so it keeps its file.
    expect(await fileOf('zz_trunc_p')).toBe(pBefore);
  });

  it('takes the tables that reference a table with rows along, as Postgres requires, even when they are empty', async () => {
    await db.$executeRawUnsafe('INSERT INTO public.zz_trunc_p VALUES (1)');
    const before = { p: await fileOf('zz_trunc_p'), c: await fileOf('zz_trunc_c'), g: await fileOf('zz_trunc_g') };

    await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_p', 'zz_trunc_c', 'zz_trunc_g']));

    expect(await countOf('zz_trunc_p')).toBe(0);
    expect(await fileOf('zz_trunc_p')).not.toBe(before.p);
    expect(await fileOf('zz_trunc_c')).not.toBe(before.c);
    expect(await fileOf('zz_trunc_g')).not.toBe(before.g);
  });

  it('without cascade, refuses a list that a table outside it references, with TRUNCATE\'s own SQLSTATE, rows or not', async () => {
    // The control: what a bare TRUNCATE answers for the same list.
    const bare = await db.$executeRawUnsafe('TRUNCATE public.zz_trunc_p').then(() => null, (e: unknown) => e);
    expect(sqlStateOf(bare)).toBe('0A000');

    // Everything is empty, so nothing would be truncated: the refusal must not depend on that.
    const emptyCase = await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_p'])).then(() => null, (e: unknown) => e);
    expect(sqlStateOf(emptyCase)).toBe('0A000');
    expect(String((emptyCase as Error).message)).toContain('zz_trunc_c');

    await db.$executeRawUnsafe('INSERT INTO public.zz_trunc_p VALUES (1)');
    const busyCase = await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_p'])).then(() => null, (e: unknown) => e);
    expect(sqlStateOf(busyCase)).toBe('0A000');
    expect(await countOf('zz_trunc_p')).toBe(1);
  });

  it('waits for a writer\'s uncommitted row instead of reading the table as empty', async () => {
    // The previous test's late writer: its row is invisible to any other transaction until it commits. A check for rows
    // taken without the lock would call the table empty, skip it, and hand the row to the next test.
    const writer = new Client({ connectionString: process.env.DATABASE_URL });
    const cleaner = new Client({ connectionString: process.env.DATABASE_URL });
    await writer.connect();
    await cleaner.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('INSERT INTO public.zz_trunc_a VALUES (7)');
      let done = false;
      const cleaning = cleaner.query(truncateRowsSql(['zz_trunc_a'])).then(() => { done = true; });
      await waitForLockWaiters(db, 1, 5_000);
      expect(done).toBe(false);
      await writer.query('COMMIT');
      await cleaning;
      expect(await countOf('zz_trunc_a')).toBe(0);
    } finally {
      await writer.query('ROLLBACK').catch(() => undefined);
      await writer.end();
      await cleaner.end();
    }
  }, 20_000);

  it('runs inside a caller\'s transaction, and rolls back with it', async () => {
    await db.$executeRawUnsafe('INSERT INTO public.zz_trunc_a VALUES (1)');
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(truncateRowsSql(['zz_trunc_a']));
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
    expect(await countOf('zz_trunc_a')).toBe(1);
  });

  it('refuses to run under REPEATABLE READ or SERIALIZABLE, where its look for rows could miss a late writer', async () => {
    // Under those levels the snapshot predates the lock wait, so a row a writer committed while the block waited would
    // be read as absent and left behind; a bare TRUNCATE removes it. The block refuses instead of running wrong.
    await db.$executeRawUnsafe('INSERT INTO public.zz_trunc_a VALUES (1)');
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
        await c.query(`BEGIN ISOLATION LEVEL ${level}`);
        const err = await c.query(truncateRowsSql(['zz_trunc_a'])).then(() => null, (e: unknown) => e);
        await c.query('ROLLBACK');
        expect((err as { code?: string } | null)?.code, level).toBe('25000');
        expect(String((err as Error).message), level).toContain('READ COMMITTED');
      }
      expect(await countOf('zz_trunc_a')).toBe(1);
      // The control: the same statement on the same connection, at the level cleanDb runs at.
      await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await c.query(truncateRowsSql(['zz_trunc_a']));
      await c.query('COMMIT');
      expect(await countOf('zz_trunc_a')).toBe(0);
    } finally {
      await c.end();
    }
  });

  it('turns the commit wait off for its own transaction only', async () => {
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    const setting = async () => (await c.query<{ v: string }>("SELECT current_setting('synchronous_commit') AS v")).rows[0].v;
    try {
      // Start from a known value: a CI cluster runs with the setting off for everything.
      await c.query("SET synchronous_commit = 'on'");
      await c.query(truncateRowsSql(['zz_trunc_a']));
      expect(await setting()).toBe('on');
      await c.query('BEGIN');
      await c.query(truncateRowsSql(['zz_trunc_a']));
      expect(await setting()).toBe('off');
      await c.query('COMMIT');
      expect(await setting()).toBe('on');
    } finally {
      await c.end();
    }
  });

  it('treats a table that references itself, and two that reference each other, as TRUNCATE does', async () => {
    // A self-reference is inside the list, so it is no reason to refuse.
    await db.$executeRawUnsafe('INSERT INTO public.zz_trunc_s VALUES (1, NULL), (2, 1)');
    await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_s']));
    expect(await countOf('zz_trunc_s')).toBe(0);

    // x <-> y: one alone is refused (the control is the bare statement), both together or one with cascade empty both.
    const seed = async () => {
      await db.$executeRawUnsafe('INSERT INTO public.zz_trunc_x VALUES (1, NULL)');
      await db.$executeRawUnsafe('INSERT INTO public.zz_trunc_y VALUES (1, 1)');
    };
    await seed();
    const bare = await db.$executeRawUnsafe('TRUNCATE public.zz_trunc_x').then(() => null, (e: unknown) => e);
    expect(sqlStateOf(bare)).toBe('0A000');
    const alone = await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_x'])).then(() => null, (e: unknown) => e);
    expect(sqlStateOf(alone)).toBe('0A000');
    expect([await countOf('zz_trunc_x'), await countOf('zz_trunc_y')]).toEqual([1, 1]);

    await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_x', 'zz_trunc_y']));
    expect([await countOf('zz_trunc_x'), await countOf('zz_trunc_y')]).toEqual([0, 0]);

    await seed();
    await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_x'], { cascade: true }));
    expect([await countOf('zz_trunc_x'), await countOf('zz_trunc_y')]).toEqual([0, 0]);
  });

  it('refuses a missing table, as TRUNCATE does', async () => {
    const err = await db.$executeRawUnsafe(truncateRowsSql(['zz_trunc_no_such_table'])).then(() => null, (e: unknown) => e);
    expect(sqlStateOf(err)).toBe('42P01');
  });

  it('refuses anything but a plain list of distinct table names before any SQL is built', () => {
    expect(() => truncateRowsSql([])).toThrow(/no tables/);
    expect(() => truncateRowsSql(['zz_trunc_a', 'zz_trunc_a'])).toThrow(/listed twice/);
    for (const bad of ['Users', 'a b', 'a;drop', 'public.a', '"a"', "a'", '', '1a']) {
      expect(() => truncateRowsSql([bad]), bad).toThrow(/not a plain table name/);
    }
  });
});

describe('cleanDb and the schema\'s TRUNCATE triggers', () => {
  it('the schema has exactly the three TRUNCATE triggers cleanDb accounts for', async () => {
    // A TRUNCATE trigger fires only when its table is truncated, and cleanDb now leaves an empty table alone. Before
    // adding a name here, read "Limits" on truncateRowsSql: whatever the new trigger does for cleanup, cleanDb must do
    // itself (as it lists usage_activity_cells), or keep the table out of its lists.
    const rows = await db.$queryRawUnsafe<{ t: string }[]>(
      `SELECT tgrelid::regclass::text || '.' || tgname AS t FROM pg_trigger
       WHERE NOT tgisinternal AND (tgtype & 32) <> 0 ORDER BY 1`,
    );
    expect(rows.map((r) => r.t)).toEqual([
      'nodes.memory_node_total_truncate',
      'served_prompts.served_prompts_no_truncate',
      'usage_events.usage_events_rollup_truncate',
    ]);
  });

  it('cleanDb empties the usage rollup\'s cells when there is no usage event left to truncate', async () => {
    await cleanDb(db);
    await db.$executeRawUnsafe(
      `INSERT INTO usage_activity_cells (scope_kind, scope_id, cell, reads, writes) VALUES ('user', 'u-leftover', now(), 3, 1)`,
    );
    expect(await countOf('usage_events')).toBe(0);

    await cleanDb(db);

    expect(await countOf('usage_activity_cells')).toBe(0);
  });

  it('cleanDb empties the cells when a price row makes it truncate usage_events too', async () => {
    // usage_events references ai_model_prices, so a price row takes usage_events along, and usage_events' trigger then
    // truncates the cells. Were the cells in that same statement, Postgres would refuse the nested truncate (55006):
    // the first full run of this change failed 248 files that way.
    await cleanDb(db);
    await createPriceRowForTest(db, {
      data: { id: 'price-trunc-rows', provider: 'anthropic', model: 'claude-trunc-rows', tier: 1, inputMicroCentsPerMTok: 1n, outputMicroCentsPerMTok: 1n, effectiveAt: new Date('2026-01-01') },
    });
    await db.$executeRawUnsafe(
      `INSERT INTO usage_activity_cells (scope_kind, scope_id, cell, reads, writes) VALUES ('user', 'u-with-price', now(), 1, 0)`,
    );

    await cleanDb(db);

    expect([await countOf('ai_model_prices'), await countOf('usage_activity_cells')]).toEqual([0, 0]);
  });

  it('cleanDb empties a table its first list reaches only by CASCADE, while the listed table it references is empty', async () => {
    // A passkey ceremony with no credential: passkey_ceremonies references the listed passkey_credentials, which holds
    // nothing here. (A measured prototype that skipped empty listed tables without walking the foreign keys left
    // exactly this row behind, and the next test's insert of the same id failed.)
    await cleanDb(db);
    await db.$executeRawUnsafe(
      `INSERT INTO passkey_ceremonies (id, purpose, browser_nonce_hash, challenge_hash, expires_at)
       VALUES ('c-leftover', 'AUTHENTICATE', 'n', 'c', now())`,
    );
    expect(await countOf('passkey_credentials')).toBe(0);

    await cleanDb(db);

    expect(await countOf('passkey_ceremonies')).toBe(0);
  });

  it('a second cleanDb on a clean database rewrites none of the tables it truncates', async () => {
    await cleanDb(db);
    const tables = ['node_signatures', 'passkey_ceremonies', 'credit_ledger_entries', 'agent_tasks', 'grants', 'usage_events', 'ai_model_prices', 'usage_activity_cells'];
    const before = await Promise.all(tables.map(fileOf));

    await cleanDb(db);

    expect(await Promise.all(tables.map(fileOf))).toEqual(before);
  });
});
