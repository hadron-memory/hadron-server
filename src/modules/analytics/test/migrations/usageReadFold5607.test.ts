/**
 * #5607 (usage retention S2): the read fold's SQL is one source, shared verbatim by post-push.sql and migration
 * 20261202170000_usage_read_fold, applied AFTER the rollup's invariants (whose delete function it replaces), and the
 * database built from them carries the replaced function, the users delete trigger and the day rows' unique key.
 * Red on main: neither file exists.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';

const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
const SOURCE = read('usage-read-fold-invariants.sql');
const MIGRATION = read('migrations/20261202170000_usage_read_fold/migration.sql');

describe('#5607 the read fold SQL', () => {
  it('the migration ends with the shared invariants file, and post-push.sql includes it after the rollup invariants', () => {
    expect(MIGRATION.endsWith(SOURCE)).toBe(true);
    const push = read('post-push.sql');
    const rollup = push.indexOf('\\ir usage-activity-rollup-invariants.sql');
    const fold = push.indexOf('\\ir usage-read-fold-invariants.sql');
    expect(rollup).toBeGreaterThan(0);
    expect(fold).toBeGreaterThan(rollup);
  });

  it('the database carries the fold-aware delete function, the users delete trigger and the unique key', async () => {
    const [fn] = await db.$queryRaw<Array<{ src: string }>>`SELECT prosrc AS src FROM pg_proc WHERE proname = 'hadron_usage_rollup_after_delete'`;
    expect(fn.src).toContain(`NOT (folding AND o.type = 'read')`);
    const triggers = await db.$queryRaw<Array<{ tgname: string }>>`
      SELECT tgname FROM pg_trigger WHERE tgrelid = 'users'::regclass AND tgname = 'users_usage_rollup_delete'`;
    expect(triggers).toHaveLength(1);
    const [idx] = await db.$queryRaw<Array<{ def: string }>>`SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'usage_node_read_days_key'`;
    expect(idx.def).toMatch(/UNIQUE INDEX .* \(memory_id, node_loc, node_id, day\) NULLS NOT DISTINCT/);
    const [state] = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM usage_read_fold_state WHERE id = 1`;
    expect(Number(state.n)).toBe(1);
  });
});
