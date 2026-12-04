/**
 * #3919, the contract half of #3689's expand/contract (#3910): `AppRun.agentId` is required in schema.prisma.
 *
 * #3910 kept the Prisma field optional so a build serving the old nullable column after an HDPRF-refused migration (#3770)
 * could still read the retained agentless runs (#3910 F1). The migration `20261117500000_app_run_agent_required` has since
 * applied in production (ledger read: finished_at 2026-11-19 05:34:43, rolled_back_at NULL; #3919 comment 7203450058), so
 * that state no longer occurs and the type follows the database.
 *
 * What this file pins:
 *   - The generated client models `agentId` and `agent` as required (step 1).
 *   - `post-push.sql` no longer restores NOT NULL by hand: `db push` of the required field creates it (step 2). The 23502
 *     pin in 3689-apprun-agent-required.test.ts runs on the test template, which is push-built, so it covers the push.
 *   - The drift whitelist no longer carries `app_runs.agent_id` (step 3), and the `duration_ms` row it shared a statement
 *     with names the line Prisma now prints for it alone.
 *   - A row with no Agent is an error to this build, not a run with a null Agent (step 5, replacing #3910's HDPRF read pin).
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';

const read = (path: string) => readFileSync(new URL(`../../../../../prisma/${path}`, import.meta.url), 'utf8');

interface WhitelistRow { name: string; kind: string; why: string; line: string }
const whitelist = (): WhitelistRow[] => (JSON.parse(read('post-push-manifest.json')) as { 'diff-whitelist': WhitelistRow[] })['diff-whitelist'];

async function withPg<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

describe('#3919 AppRun.agentId is required', () => {
  it('the generated client models agentId and agent as required', () => {
    const model = Prisma.dmmf.datamodel.models.find(m => m.name === 'AppRun');
    const field = (name: string) => model?.fields.find(f => f.name === name);
    expect(field('agentId')).toMatchObject({ isRequired: true, type: 'String' });
    expect(field('agent')).toMatchObject({ isRequired: true, type: 'Agent' });
  });

  it('post-push.sql no longer sets NOT NULL on app_runs.agent_id: the push of the required field does', () => {
    expect(read('post-push.sql')).not.toMatch(/ALTER TABLE app_runs ALTER COLUMN agent_id SET NOT NULL/i);
  });

  it('the drift whitelist has no app_runs.agent_id row, and the duration_ms row is its own statement', () => {
    const rows = whitelist();
    expect(rows.filter(r => r.name === 'app_runs.agent_id' || r.line.includes('"agent_id"'))).toEqual([]);
    expect(rows.find(r => r.name === 'app_runs.duration_ms')?.line).toBe('ALTER TABLE "app_runs" ALTER COLUMN "duration_ms" DROP DEFAULT;');
  });
});

describe('#3919 a run with no Agent is an error to this build', () => {
  const ids = { org: '', app: '', run: '' };

  afterEach(async () => {
    await withPg(async (c) => {
      await c.query('DELETE FROM app_runs WHERE agent_id IS NULL');
      await c.query('ALTER TABLE app_runs ALTER COLUMN agent_id SET NOT NULL');
      const shape = await c.query(`SELECT is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'app_runs' AND column_name = 'agent_id'`);
      expect(shape.rows).toEqual([{ is_nullable: 'NO' }]);
    });
  });

  it('reading an agentless row fails loudly instead of returning a run whose agentId is null', async () => {
    // The state #3910's HDPRF read pin served: a database whose column is still nullable and holds an agentless run. It no
    // longer occurs (the migration applied everywhere); if it ever did, this build must fail on the row, never treat it as
    // a run with no Agent.
    ids.org = (await db.organization.create({ data: { id: generateId(), name: 'c3919-org', urn: 'c3919-org' } })).id;
    ids.app = (await db.app.create({ data: { id: generateId(), organizationId: ids.org, name: 'c3919', urn: 'c3919-org:c3919' } })).id;
    ids.run = generateId();
    await withPg(async (c) => {
      await c.query('ALTER TABLE app_runs ALTER COLUMN agent_id DROP NOT NULL');
      await c.query(
        `INSERT INTO app_runs (id, organization_id, app_id, agent_id, trigger_kind, entry_node_urn) VALUES ($1, $2, $3, NULL, 'MANUAL', 'c3919-org:mem:entry')`,
        [ids.run, ids.org, ids.app],
      );
    });
    await expect(db.appRun.findUnique({ where: { id: ids.run } })).rejects.toThrow(/agentId|agent_id|null/i);
  });
});
