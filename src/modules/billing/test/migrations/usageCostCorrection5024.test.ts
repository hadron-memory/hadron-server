/**
 * #5024 (Billing A15, ruling 5, hrn:node:hadronmemory.com:hadron-server:conventions:append-only-table-trigger):
 * `usage_cost_corrections` is append-only. The database refuses every UPDATE and DELETE of a correction, and a
 * `created_by` moves only from a user to the user it was merged into, along a `user_merges` row. One SQL source is shared
 * verbatim by post-push.sql and the migration. Red on main: the table does not exist.
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createPriceRowForTest } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { mergeUsers } from '../../../../shared/test/mergeConsent.js';

const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
const SOURCE = read('usage-cost-correction-invariants.sql');
const MIGRATION = read('migrations/20261129140000_usage_cost_corrections/migration.sql');

let pg: Client;
beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });

let correctionId: string;
let creator: string;
let survivor: string;

beforeEach(async () => {
  await cleanDb(db);
  creator = (await db.user.create({ data: { id: generateId(), githubId: 50261, githubUsername: 'ucc-creator' } })).id;
  survivor = (await db.user.create({ data: { id: generateId(), githubId: 50262, githubUsername: 'ucc-survivor' } })).id;
  const price = (await createPriceRowForTest(db, { data: { id: generateId(), provider: 'anthropic', model: 'ucc', tier: 1, inputMicroCentsPerMTok: 1n, outputMicroCentsPerMTok: 1n, effectiveAt: new Date('2026-01-01T00:00:00Z') } })).id;
  const unit = generateId();
  await pg.query(`INSERT INTO usage_events (id, type, provider, model, tokens_in, tokens_out, cost_micro_cents, price_row_id) VALUES ($1, 'app-run', 'anthropic', 'ucc', 1, 1, 1, $2)`, [unit, price]);
  correctionId = generateId();
  await pg.query(
    `INSERT INTO usage_cost_corrections (id, usage_event_id, price_row_id, corrected_cost_micro_cents, reason, created_by) VALUES ($1, $2, $3, 1, 'r', $4)`,
    [correctionId, unit, price, creator]);
});

async function code(sql: string, params: unknown[] = []): Promise<string | null> {
  try { await pg.query(sql, params); return null; } catch (e) { return (e as { code?: string }).code ?? 'unknown'; }
}

describe('#5024 pin 14: corrections are only ever added', () => {
  it('a DELETE is refused', async () => {
    expect(await code('DELETE FROM usage_cost_corrections WHERE id = $1', [correctionId])).toBe('23514');
  });

  it('an UPDATE of any content column is refused, including the cost, the charge, the reason and the row', async () => {
    for (const set of ['corrected_cost_micro_cents = 2', 'corrected_charge_micro_cents = 2', `reason = 'x'`, `created_at = now() + interval '1 day'`, `id = 'other'`]) {
      expect(await code(`UPDATE usage_cost_corrections SET ${set} WHERE id = $1`, [correctionId]), set).toBe('23514');
    }
    expect((await pg.query('SELECT reason, corrected_cost_micro_cents::text AS c FROM usage_cost_corrections WHERE id = $1', [correctionId])).rows[0]).toEqual({ reason: 'r', c: '1' });
  });

  it('created_by cannot be changed to an arbitrary user, but follows an account merge', async () => {
    expect(await code('UPDATE usage_cost_corrections SET created_by = $2 WHERE id = $1', [correctionId, survivor])).toBe('23514');
    await mergeUsers(db, { sourceUserId: creator, targetUserId: survivor });
    expect((await pg.query('SELECT created_by FROM usage_cost_corrections WHERE id = $1', [correctionId])).rows[0].created_by).toBe(survivor);
  });

  it('the usage event a correction names cannot be deleted while the correction exists', async () => {
    const unit = (await pg.query('SELECT usage_event_id FROM usage_cost_corrections WHERE id = $1', [correctionId])).rows[0].usage_event_id;
    expect(await code('DELETE FROM usage_events WHERE id = $1', [unit])).toBe('23503');
  });

  it('the migration ends with the shared invariants file, which post-push.sql includes', () => {
    expect(MIGRATION.endsWith(SOURCE)).toBe(true);
    expect(read('post-push.sql')).toContain('\\ir usage-cost-correction-invariants.sql');
  });

  it('the function that judges a merge pins its search_path, in the database and in the migration text', async () => {
    const r = await pg.query(`SELECT proname, proconfig FROM pg_proc WHERE proname IN ('hadron_usage_cost_correction_user_merged', 'hadron_usage_cost_corrections_append_only') ORDER BY proname`);
    expect(r.rows).toEqual([
      { proname: 'hadron_usage_cost_correction_user_merged', proconfig: ['search_path=public, pg_temp'] },
      { proname: 'hadron_usage_cost_corrections_append_only', proconfig: ['search_path=public, pg_temp'] },
    ]);
    expect(MIGRATION.match(/SET search_path = public, pg_temp/g)).toHaveLength(2);
  });
});
