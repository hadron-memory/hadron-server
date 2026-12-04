/**
 * #5461 (Rodolfo, #5464 local delta P3-A) — the SQL twin `hadron_is_boot_prompt_role` counts the legacy rule spellings
 * (`boot-prompt-rule`, `boot-prompt-rule.<x>`) as the family, on the database every test runs on (built by post-push.sql
 * from prisma/boot-prompt-approval-invariants.sql, not from the migration copy). An approval given outside the gate ends
 * when such a rule ENTERS a placed memory: by a move here, which only the function decides (the trigger's `WHEN` sees
 * the role either way).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';

async function sql(text: string) {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try { return await c.query(text); } finally { await c.end(); }
}

let orgId: string;
let systemMem: string;
let knowledgeMem: string;

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'l5461', urn: 'l5461-org' } })).id;
  const memory = async (name: string, data: Record<string, unknown>) =>
    (await db.memory.create({ data: { id: generateId(), name, urn: `l5461-org:${name}`, organizationId: orgId, ...data } as never })).id;
  systemMem = await memory('sys', { class: 'system' });
  await db.agent.create({ data: { id: generateId(), name: 'Ada', urn: 'l5461-org:ada', organizationId: orgId, systemMemoryId: systemMem } });
  knowledgeMem = await memory('kb', { class: 'knowledge' });
});

describe('#5461 a legacy-spelled rule moved into an Agent\'s system memory loses an approval no manager gave', () => {
  it.each([['boot-prompt-rule'], ['boot-prompt-rule.house'], ['prompt.boot.rule']])('%s', async (role) => {
    const id = generateId();
    const hash = 'a'.repeat(64);
    await sql(`INSERT INTO nodes (id, memory_id, loc, name, content, role, approved_rev_no, approved_at, approved_by_info, approval_hash, updated_at)
      VALUES ('${id}', '${knowledgeMem}', 'rules:x', 'x', 'x', '${role}', 1, now(), 'a writer', '${hash}', now())`);
    await db.nodeRevision.create({ data: { nodeId: id, memoryId: knowledgeMem, loc: 'rules:x', name: 'x', content: 'older', revNo: 0, tags: [], approvedAt: new Date(), approvedByInfo: 'w', approvalHash: hash } as never });
    expect((await db.node.findUniqueOrThrow({ where: { id } })).approvalHash).toBe(hash);
    await sql(`UPDATE nodes SET memory_id = '${systemMem}' WHERE id = '${id}'`);
    expect((await db.node.findUniqueOrThrow({ where: { id } })).approvalHash).toBeNull();
    expect((await db.nodeRevision.findFirstOrThrow({ where: { nodeId: id } })).approvalHash).toBeNull();
  });

  it('an ordinary role moved the same way keeps its approval (the move alone ends nothing)', async () => {
    const id = generateId();
    await sql(`INSERT INTO nodes (id, memory_id, loc, name, content, role, approved_rev_no, approved_at, approved_by_info, approval_hash, updated_at)
      VALUES ('${id}', '${knowledgeMem}', 'rules:y', 'y', 'y', 'note', 1, now(), 'a writer', '${'b'.repeat(64)}', now())`);
    await sql(`UPDATE nodes SET memory_id = '${systemMem}' WHERE id = '${id}'`);
    expect((await db.node.findUniqueOrThrow({ where: { id } })).approvalHash).toBe('b'.repeat(64));
  });
});
