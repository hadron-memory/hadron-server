/**
 * #6254 (minting removal, slice 4, the contract half): the five node mint columns `minted_at`, `minted_by`,
 * `minted_by_info`, `minted_rev_no` and `minted_hash` are physically gone, with `chk_node_mint_complete`, and the
 * comment invariant `chk_nodes_comment_unapproved` no longer reads them. Nothing else changes.
 *
 * Slices 1-3 (#6252, the clients, #6253) stopped every writer and every GraphQL reader; minting has no spec behind it
 * (hrn:node:hadronmemory.com:specs:cor:dmo:120:00). Shape follows #5063 PR 2 (corpusColumnDrop5063.test.ts):
 *
 * - D1: a database built from empty has none of the five columns and neither mint clause; the comment invariant still
 *   holds for approval.
 * - D1b: the generated Prisma client no longer selects them (a stale scalar is a P2022 on every Node read).
 * - D2: the migration, replayed on a populated old shape (minted rows, a minted comment-free row, a plain row and an
 *   approved comment-free row), drops exactly the five columns and the mint constraint, rewrites the comment invariant,
 *   changes no other value, and a second run is a no-op.
 * - D3: the HDPRF preflight refuses when a view, a trigger or a function still reads a mint column, and leaves the
 *   columns in place. The function match is on body text and over-refuses on purpose (the header of the migration):
 *   a trigger function reading NEW.minted_by, a function reading a field of a nodes-typed parameter, a SQL-standard
 *   body (matched on its recorded dependency), a function naming nodes and reading action_tickets.minted_by, and one
 *   reading only action_tickets.minted_by all refuse. Blind and LOCAL delta seats on #6277 at 336a1003.
 *   The match ignores letter case (an unquoted MINTED_BY reads minted_by); delta seats on #6277 at 796ccd7b.
 * - D3b: a function that reads the whole row (to_jsonb(NEW)) names no mint column and does not refuse.
 * - D4: a table the file alters that another session holds (lock timeout) is the HDPRF refusal, not a 55P03 that
 *   would stop boot; the columns stay. Blind seat on #6277.
 */
import { existsSync, readFileSync } from 'node:fs';
import { Client } from 'pg';
import { Prisma } from '../../../../generated/prisma/index.js';
import { describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';

const MIGRATION = '20261208200000_drop_node_mint_columns';
const migrationPath = new URL(`../../../../../prisma/migrations/${MIGRATION}/migration.sql`, import.meta.url);
const historical = (name: string) => readFileSync(new URL(`../../../../../prisma/migrations/${name}/migration.sql`, import.meta.url), 'utf8');

/**
 * The migration's statements, split on top-level semicolons (a dollar-quoted body, `$$` or `$tag$`, is one statement). The file's own
 * BEGIN and COMMIT, if any, are left out: the replay runs inside the test's transaction, where COMMIT would end it.
 */
const statements = (sql: string) => {
  const body = sql.replace(/^\s*--.*$/gm, '');
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null; // the open dollar-quote tag ($$ or $name$), if any
  for (let i = 0; i < body.length; i++) {
    const tag = /^\$[A-Za-z_]*\$/.exec(body.slice(i))?.[0];
    if (tag && (quote === null || tag === quote)) { quote = quote === null ? tag : null; cur += tag; i += tag.length - 1; continue; }
    const ch = body[i]!;
    if (ch === ';' && quote === null) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out.filter(s => s && !/^(BEGIN|COMMIT)$/i.test(s));
};

const DROPPED = ['minted_at', 'minted_by', 'minted_by_info', 'minted_rev_no', 'minted_hash'] as const;

const columnsOf = async (table: string) =>
  (await db.$queryRaw<Array<{ column_name: string }>>`
    SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table}`)
    .map(r => r.column_name);

const constraintDef = async (name: string) =>
  (await db.$queryRaw<Array<{ def: string }>>`
    SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
    WHERE c.conrelid = 'public.nodes'::regclass AND c.conname = ${name}`)[0]?.def ?? null;

/** Rebuild the pre-#6254 shape of `nodes` as a temp table private to this transaction (the #5063 pattern). */
async function oldShape(tx: Prisma.TransactionClient) {
  await tx.$executeRawUnsafe('CREATE TEMP TABLE nodes (LIKE public.nodes INCLUDING DEFAULTS) ON COMMIT DROP');
  await tx.$executeRawUnsafe(`DO $$ DECLARE c text; BEGIN FOR c IN SELECT attname FROM pg_attribute
    WHERE attrelid = 'pg_temp.nodes'::regclass AND attnum > 0 AND NOT attisdropped AND attname <> 'id'
    LOOP EXECUTE format('ALTER TABLE pg_temp.nodes ALTER COLUMN %I DROP NOT NULL', c); END LOOP; END $$`);
  await tx.$executeRawUnsafe(`ALTER TABLE pg_temp.nodes ADD COLUMN IF NOT EXISTS minted_at TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS minted_by TEXT, ADD COLUMN IF NOT EXISTS minted_by_info TEXT,
    ADD COLUMN IF NOT EXISTS minted_rev_no INTEGER, ADD COLUMN IF NOT EXISTS minted_hash TEXT`);
  // The two constraints exactly as main had them (post-push.sql and comment-invariants.sql before #6254).
  await tx.$executeRawUnsafe(`ALTER TABLE pg_temp.nodes ADD CONSTRAINT "chk_node_mint_complete" CHECK (CASE
    WHEN "minted_at" IS NULL THEN
      "minted_by" IS NULL AND "minted_by_info" IS NULL AND "minted_rev_no" IS NULL AND "minted_hash" IS NULL
    ELSE
      ("minted_by" IS NOT NULL OR "minted_by_info" IS NOT NULL)
        AND ("minted_rev_no" IS NULL) = ("minted_hash" IS NULL)
        AND ("minted_rev_no" IS NULL OR "minted_rev_no" > 0)
    END)`);
  await tx.$executeRawUnsafe(`ALTER TABLE pg_temp.nodes ADD CONSTRAINT "chk_nodes_comment_unapproved" CHECK (
    "node_type" <> 'comment'
    OR ("approved_rev_no" IS NULL AND "approval_hash" IS NULL AND "minted_at" IS NULL AND "minted_hash" IS NULL))`);
}

const tempConstraint = async (tx: Prisma.TransactionClient, name: string) =>
  (await tx.$queryRawUnsafe<Array<{ def: string }>>(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'pg_temp.nodes'::regclass AND conname = $1`, name))[0]?.def ?? null;

const tempMintColumns = async (tx: Prisma.TransactionClient) =>
  (await tx.$queryRawUnsafe<Array<{ attname: string }>>(`SELECT attname FROM pg_attribute WHERE attnum > 0 AND NOT attisdropped
    AND attrelid = 'pg_temp.nodes'::regclass AND attname LIKE 'minted%' ORDER BY attname`)).map(r => r.attname);

describe('#6254: the node mint columns are dropped', () => {
  it('D1: a database built from empty has none of the five columns and neither mint clause', async () => {
    const nodes = await columnsOf('nodes');
    for (const c of DROPPED) expect(nodes, `nodes.${c} must be dropped`).not.toContain(c);
    // The columns on either side of the dropped block in schema.prisma stay, and so does the approval record.
    expect(nodes).toEqual(expect.arrayContaining(['approved_rev_no', 'approval_hash', 'content_changed_at', 'created_at']));
    expect(await constraintDef('chk_node_mint_complete'), 'chk_node_mint_complete must be gone').toBeNull();
    const comment = await constraintDef('chk_nodes_comment_unapproved');
    expect(comment, 'the comment invariant stays').not.toBeNull();
    expect(comment).not.toMatch(/minted/);
    expect(comment).toMatch(/approved_rev_no IS NULL/);
  });

  it('D1b: the generated Prisma client no longer selects them', () => {
    const fields = Prisma.dmmf.datamodel.models.find(m => m.name === 'Node')!.fields.map(f => f.name);
    for (const f of ['mintedAt', 'mintedBy', 'mintedByInfo', 'mintedRevNo', 'mintedHash']) expect(fields, `Node.${f}`).not.toContain(f);
    expect(fields).toEqual(expect.arrayContaining(['approvedRevNo', 'approvalHash', 'contentChangedAt']));
  });

  it('D2: the migration drops exactly the five columns from a populated old shape, rewrites the comment invariant, and is a no-op the second time', async () => {
    const created = historical('20261001030000_node_minting');
    for (const c of DROPPED) expect(created).toContain(c);
    expect(existsSync(migrationPath), `${MIGRATION}/migration.sql must exist`).toBe(true);
    const sql = readFileSync(migrationPath, 'utf8');
    expect(sql, 'no tool banner pasted into the migration').not.toMatch(/[─-╿]/);
    expect(sql, 'a lock timeout before the ACCESS EXCLUSIVE drop').toMatch(/SET LOCAL lock_timeout/);

    await db.$transaction(async tx => {
      const publicNodes = Number((await tx.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM public.nodes`)[0]!.n);
      await oldShape(tx);
      const [minted, backfilled, plain, approved, comment] = [generateId(), generateId(), generateId(), generateId(), generateId()];
      await tx.$executeRawUnsafe(`INSERT INTO pg_temp.nodes (id, memory_id, loc, name, node_type, tags,
          approved_rev_no, approved_at, approval_hash, approved_by,
          minted_at, minted_by, minted_by_info, minted_rev_no, minted_hash) VALUES
        ('${minted}', 'm', 'a', 'a', 'info', '{x}', 1, '2026-10-01', '${'a'.repeat(64)}', 'u1', '2026-10-01', 'u1', NULL, 1, '${'a'.repeat(64)}'),
        ('${backfilled}', 'm', 'b', 'b', 'info', '{}', NULL, NULL, NULL, NULL, '2026-09-01', NULL, 'backfill', NULL, NULL),
        ('${plain}', 'm', 'c', 'c', 'info', '{}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
        ('${approved}', 'm', 'd', 'd', 'info', '{}', 2, '2026-10-02', '${'b'.repeat(64)}', 'u2', NULL, NULL, NULL, NULL, NULL),
        ('${comment}', 'm', 'comments:1', 'c1', 'comment', '{}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`);

      const snap = () => tx.$queryRawUnsafe<unknown[]>(
        `SELECT to_jsonb(t) - 'minted_at' - 'minted_by' - 'minted_by_info' - 'minted_rev_no' - 'minted_hash' AS r FROM pg_temp.nodes t ORDER BY id`);
      const before = await snap();
      expect(before).toHaveLength(5);

      for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement);
      expect(await snap()).toEqual(before);
      expect(await tempMintColumns(tx)).toEqual([]);
      expect(await tempConstraint(tx, 'chk_node_mint_complete')).toBeNull();
      const rewritten = await tempConstraint(tx, 'chk_nodes_comment_unapproved');
      expect(rewritten).not.toBeNull();
      expect(rewritten).not.toMatch(/minted/);

      // A second run is a no-op: nothing refuses, nothing changes.
      for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement);
      expect(await snap()).toEqual(before);
      expect(await tempConstraint(tx, 'chk_nodes_comment_unapproved')).toBe(rewritten);

      // The rewritten invariant still refuses an approved comment.
      await tx.$executeRawUnsafe('SAVEPOINT approve_comment');
      await expect(tx.$executeRawUnsafe(`UPDATE pg_temp.nodes SET approved_rev_no = 1, approval_hash = '${'c'.repeat(64)}' WHERE id = '${comment}'`))
        .rejects.toThrow(/chk_nodes_comment_unapproved/);
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT approve_comment');

      // The statements hit the temp table, never the real one.
      expect(Number((await tx.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM public.nodes`)[0]!.n)).toBe(publicNodes);
      // Roll back: the comment invariants the file carries are re-applied to this database's real tables too.
      throw new Error('rollback');
    }, { timeout: 60_000 }).catch((e: Error) => { if (e.message !== 'rollback') throw e; });
  });

  describe('D3: the HDPRF preflight refuses while something still reads a mint column', () => {
    const readers: Array<[string, string]> = [
      ['a view', `CREATE TEMP VIEW mint_reader_6254 AS SELECT id, minted_at FROM pg_temp.nodes`],
      ['a trigger on UPDATE OF a mint column', `CREATE TRIGGER mint_reader_6254 BEFORE UPDATE OF minted_hash ON pg_temp.nodes
        FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`],
      ['a public function whose body names a mint column', `CREATE FUNCTION public.mint_reader_6254() RETURNS bigint LANGUAGE sql
        AS 'SELECT count(*) FROM pg_temp.nodes WHERE minted_rev_no IS NOT NULL'`],
      ['a public function whose body names only minted_by', `CREATE FUNCTION public.mint_reader_6254() RETURNS bigint LANGUAGE sql
        AS 'SELECT count(*) FROM pg_temp.nodes WHERE minted_by IS NOT NULL'`],
      // Jane, blind delta at 336a1003: the body never names nodes; the trigger has no UPDATE OF list and no WHEN.
      ['a trigger function reading NEW.minted_by, on a plain AFTER UPDATE trigger', `CREATE FUNCTION public.mint_reader_6254() RETURNS trigger
        LANGUAGE plpgsql AS $f$ BEGIN IF NEW.minted_by IS NOT NULL THEN RAISE NOTICE 'x'; END IF; RETURN NULL; END $f$;;
        CREATE TRIGGER mint_reader_6254 AFTER UPDATE ON pg_temp.nodes FOR EACH ROW EXECUTE FUNCTION public.mint_reader_6254()`],
      // Jane and Joost, delta seats at 796ccd7b: unquoted identifiers fold to lower case, so the body match ignores case.
      ['an upper-case reader (MINTED_BY)', `CREATE FUNCTION public.mint_reader_6254() RETURNS bigint LANGUAGE sql
        AS 'SELECT count(*) FROM pg_temp.nodes WHERE MINTED_BY IS NOT NULL'`],
      ['a mixed-case trigger function reader (NEW.Minted_Hash)', `CREATE FUNCTION public.mint_reader_6254() RETURNS trigger
        LANGUAGE plpgsql AS $f$ BEGIN IF NEW.Minted_Hash IS NOT NULL THEN RAISE NOTICE 'x'; END IF; RETURN NULL; END $f$;;
        CREATE TRIGGER mint_reader_6254 AFTER UPDATE ON pg_temp.nodes FOR EACH ROW EXECUTE FUNCTION public.mint_reader_6254()`],
      ['a function reading a field of a nodes-typed parameter', `CREATE FUNCTION public.mint_reader_6254(n public.nodes) RETURNS text
        LANGUAGE plpgsql AS $f$ BEGIN RETURN n.minted_by; END $f$`],
      ['a SQL-standard body (matched on its dependency)', `CREATE FUNCTION mint_reader_6254() RETURNS bigint LANGUAGE sql
        BEGIN ATOMIC SELECT count(*) FROM pg_temp.nodes WHERE minted_hash IS NOT NULL; END`],
      // Joost, LOCAL delta at 336a1003: names nodes and reads only action_tickets.minted_by. Text cannot tell the two
      // apart, so it refuses by design (the migration's header); the reader is rewritten before the drop.
      ['a function naming nodes and reading only action_tickets.minted_by', `CREATE FUNCTION public.mint_reader_6254() RETURNS bigint LANGUAGE sql
        AS 'SELECT (SELECT count(*) FROM pg_temp.nodes) + (SELECT count(*) FROM public.action_tickets WHERE minted_by IS NOT NULL)'`],
      ['a function reading only action_tickets.minted_by', `CREATE FUNCTION public.mint_reader_6254() RETURNS bigint LANGUAGE sql
        AS 'SELECT count(*) FROM public.action_tickets WHERE minted_by IS NOT NULL'`],
    ];
    for (const [what, ddl] of readers) {
      it(`refuses with HDPRF for ${what} and leaves the columns in place`, async () => {
        const sql = readFileSync(migrationPath, 'utf8');
        await db.$transaction(async tx => {
          await oldShape(tx);
          for (const statement of ddl.split(';;')) await tx.$executeRawUnsafe(statement); // ';;' separates a reader's statements
          await tx.$executeRawUnsafe('SAVEPOINT preflight');
          let code: string | undefined;
          try {
            for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement);
          } catch (e) {
            code = (e as { meta?: { code?: string } }).meta?.code ?? String(e);
          }
          expect(code, `the migration must refuse for ${what}`).toMatch(/HDPRF/);
          await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT preflight');
          expect(await tempMintColumns(tx)).toEqual([...DROPPED].sort());
          // Never commit the reader: the throw below rolls the whole transaction back.
          throw new Error('rollback');
        }, { timeout: 60_000 }).catch((e: Error) => { if (e.message !== 'rollback') throw e; });
      });
    }
  });

  it('D3b: a trigger function that reads the whole row names no mint column and does not refuse', async () => {
    const sql = readFileSync(migrationPath, 'utf8');
    await db.$transaction(async tx => {
      await oldShape(tx);
      await tx.$executeRawUnsafe(`CREATE FUNCTION public.row_reader_6254() RETURNS trigger LANGUAGE plpgsql
        AS $f$ BEGIN RAISE NOTICE '%', to_jsonb(NEW); RETURN NULL; END $f$`);
      await tx.$executeRawUnsafe(`CREATE TRIGGER row_reader_6254 AFTER UPDATE ON pg_temp.nodes
        FOR EACH ROW EXECUTE FUNCTION public.row_reader_6254()`);
      for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement);
      expect(await tempMintColumns(tx)).toEqual([]);
      throw new Error('rollback');
    }, { timeout: 60_000 }).catch((e: Error) => { if (e.message !== 'rollback') throw e; });
  });

  describe('D4: a busy table is the HDPRF refusal, not a lock timeout that stops boot', () => {
    // pg_temp.nodes is private to the test's session, so the held lock is on the other tables the file alters, each in a
    // mode that conflicts with the one the file takes.
    const held: Array<[string, string]> = [
      ['edges', 'ACCESS SHARE'],
      ['comment_meta', 'ACCESS SHARE'],
      ['memories', 'ROW EXCLUSIVE'],
    ];
    for (const [table, mode] of held) {
      it(`refuses with HDPRF while another session holds ${table} (${mode}) and leaves the columns in place`, async () => {
        // A short timeout so the test does not wait the file's 10 s; the statement is otherwise the file's own.
        const sql = readFileSync(migrationPath, 'utf8').replace(/SET LOCAL lock_timeout = '10s'/, "SET LOCAL lock_timeout = '200ms'");
        expect(sql).toMatch(/lock_timeout = '200ms'/);
        const holder = new Client({ connectionString: process.env.DATABASE_URL });
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query(`LOCK TABLE public.${table} IN ${mode} MODE`);
          await db.$transaction(async tx => {
            await oldShape(tx);
            await tx.$executeRawUnsafe('SAVEPOINT preflight');
            let code: string | undefined;
            try {
              for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement);
            } catch (e) {
              code = (e as { meta?: { code?: string } }).meta?.code ?? String(e);
            }
            expect(code, `the migration must refuse while ${table} is held`).toMatch(/HDPRF/);
            await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT preflight');
            expect(await tempMintColumns(tx)).toEqual([...DROPPED].sort());
            throw new Error('rollback');
          }, { timeout: 60_000 }).catch((e: Error) => { if (e.message !== 'rollback') throw e; });
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await holder.end();
        }
      });
    }
  });
});
