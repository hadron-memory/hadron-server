/**
 * #5647 — the migration that carries prisma/boot-prompt-part-type-invariants.sql to production (which never runs
 * post-push.sql). It must carry the file verbatim, apply on a database that lacks the trigger, apply twice, and leave
 * the trigger firing before every other BEFORE trigger that reads the row (they run in name order).
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { isBootPromptPartRole } from './bootPrompt.js';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const MIGRATION = read('../../../../prisma/migrations/20261201180000_boot_prompt_part_type/migration.sql');
const INVARIANTS = read('../../../../prisma/boot-prompt-part-type-invariants.sql');
const POST_PUSH = read('../../../../prisma/post-push.sql');

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
let connected = false;
const sql = async (text: string) => {
  if (!connected) { await client.connect(); connected = true; }
  return client.query(text);
};
afterAll(async () => { if (connected) await client.end(); });

let memoryId: string;
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'bpt-org', urn: 'bpt-org' } });
  memoryId = (await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'k', urn: 'bpt-org:k', organizationId: org.id } })).id;
});

describe('#5647 the boot-prompt part type migration', () => {
  it('carries the invariants file verbatim, and post-push includes it after the file that defines its predicate', () => {
    expect(MIGRATION).toContain(INVARIANTS);
    const at = (s: string) => POST_PUSH.indexOf(s);
    expect(at('\\ir boot-prompt-part-type-invariants.sql')).toBeGreaterThan(at('\\ir boot-prompt-approval-invariants.sql'));
    expect(at('\\ir boot-prompt-approval-invariants.sql')).toBeGreaterThan(-1);
  });

  it('applies where the trigger is missing, applies again, and then a source written as info is stored as system', async () => {
    // One connection, one transaction, rolled back whatever happens (#5884 blind P2): the DROP, both migration runs and
    // every row below are undone by the ROLLBACK, so no failure here can leave the shared worker database without the
    // trigger, and no fallible restore can hide the original error. DDL is transactional in Postgres.
    const tx = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await tx.connect();
    try {
      await tx.query('BEGIN');
      await tx.query('DROP TRIGGER IF EXISTS boot_prompt_part_type ON "nodes"; DROP FUNCTION IF EXISTS hadron_boot_prompt_part_type()');
      const mk = async (loc: string, role: string | null) => (await tx.query(
        'INSERT INTO "nodes" (id, memory_id, loc, name, node_type, role, updated_at) VALUES ($1, $2, $3, $3, \'info\', $4, now()) RETURNING node_type',
        [generateId(), memoryId, loc, role])).rows[0].node_type;
      const typeOf = async (loc: string) => (await tx.query('SELECT node_type FROM "nodes" WHERE memory_id = $1 AND loc = $2', [memoryId, loc])).rows[0].node_type;
      expect(await mk('before', 'prompt.boot.source')).toBe('info');
      await tx.query(MIGRATION);
      await tx.query(MIGRATION);
      expect(await mk('after', 'prompt.boot.source')).toBe('system');
      expect(await mk('plain', 'prompt')).toBe('info');
      // Schema only: the row written before is untouched until its next write, which brings it in line.
      expect(await typeOf('before')).toBe('info');
      await tx.query('UPDATE "nodes" SET content = \'edit\' WHERE memory_id = $1 AND loc = $2', [memoryId, 'before']);
      expect(await typeOf('before')).toBe('system');
    } finally {
      await tx.query('ROLLBACK').catch(() => undefined);
      await tx.end();
    }
  });

  it('leaves the retired compiled type to its CHECK: a source or rule written with it is refused, not made system', async () => {
    for (const role of ['prompt.boot.source', 'prompt.boot.rule', 'boot-prompt']) {
      await expect(db.node.create({ data: { id: generateId(), memoryId, loc: `r:${generateId().slice(-6)}`, name: 'r', nodeType: 'compiled-boot-prompt', role } }))
        .rejects.toThrow(/chk_nodes_compiled_boot_prompt_kind/);
    }
  });

  it('fires before every BEFORE trigger on nodes except boot_prompt_approval_entry_node, which never reads the type', async () => {
    const { rows } = await sql(`SELECT tgname FROM pg_trigger WHERE tgrelid = '"nodes"'::regclass AND NOT tgisinternal
      AND (tgtype & 2) = 2 ORDER BY tgname`);
    const names = rows.map((r: { tgname: string }) => r.tgname);
    expect(names).toContain('boot_prompt_part_type');
    // Only boot_prompt_approval_entry_node may sort first: it reads the role, memory and approval hash, never the type.
    expect(names.filter((n: string) => n < 'boot_prompt_part_type')).toEqual(['boot_prompt_approval_entry_node']);
  });

  it('the TypeScript twin agrees with the SQL predicate on every role', async () => {
    const roles = [null, '', 'prompt', 'prompt.bootleg', 'prompt.boot', 'prompt.boot.source', 'prompt.boot.rule', 'prompt.boot.rule.style',
      'prompt.boot.compiled', 'prompt.boot.compiled.x', 'boot-prompt', 'boot-prompt.compiled', 'boot-prompt-rule', 'boot-prompt-rule.x', 'guide'];
    for (const role of roles) {
      const { rows } = await sql(`SELECT hadron_is_boot_prompt_role(${role === null ? 'NULL' : `'${role}'`}) AND ${role === null ? 'NULL' : `'${role}'`} IS DISTINCT FROM 'prompt.boot.compiled' AS part`);
      expect([role, rows[0].part === true]).toEqual([role, isBootPromptPartRole(role)]);
    }
  });
});
