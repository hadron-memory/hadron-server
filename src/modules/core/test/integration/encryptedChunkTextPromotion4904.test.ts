/**
 * #5094, the second production flip: the anonymous-memory promotion (`linkMemoryToUser`, resolvers.mutation.memory.ts) flips
 * `is_encrypted` too. The chunk_text trigger takes no lock of its own and relies on every flip site holding the memory
 * FOR UPDATE, which conflicts with an embed's FOR KEY SHARE (its foreign-key check). This pins that for the PROMOTION, beside
 * encryptedChunkText4904.test.ts's pin for `encryptMemory`: a promotion that arrives while an embed has already inserted a
 * text row waits for it, then scrubs it.
 *
 * Mutant disclosure (as anonymousPromotionMirror3178 states for the mirror fence): removing the promotion's ENTRY `FOR UPDATE`
 * does NOT turn this red, because its claim UPDATE rewrites `urn`, a key column, so the UPDATE itself takes FOR UPDATE strength and
 * equally waits for the embed's KEY SHARE. The entry lock is redundant for this property; the pin proves the promotion waits and the
 * trigger then scrubs (removing the scrub turns it red).
 */
import { describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { waitForLockWaiters } from '../../../../shared/test/lockWait.js';
import { withTestOperationKey } from '../../../../shared/test/operationKey.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const dataKey = Buffer.alloc(32, 46).toString('base64');

describe('#5094 the anonymous promotion holds the memory FOR UPDATE across its flip', () => {
  it('waits for an embed that already inserted text, then scrubs it', async () => {
    await cleanDb(db);
    const org = await db.organization.create({ data: { name: 'Promotion 4904', urn: 'promotion4904.test' } });
    const app = await db.app.create({ data: { name: 'Promotion', urn: 'promotion4904.test:app', organizationId: org.id } });
    const agent = await db.agent.create({ data: { name: 'Promotion', urn: 'promotion4904.test:agent', organizationId: org.id } });
    const memory = await db.memory.create({ data: {
      organizationId: org.id, urn: 'promotion4904.test:anon4904', name: 'Anonymous session (Promotion)',
      class: 'app', appId: app.id, userMemoryOfAgentId: agent.id, anonymousExpiresAt: new Date(Date.now() + 86_400_000),
      vectorIndexEnabled: true, embeddingSource: 'contentChunks', vectorIndexEncryptedAckAt: new Date(),
    } as never });
    const nodeId = (await db.node.create({ data: { memoryId: memory.id, loc: 'note', name: 'Note', content: 'anonymous plaintext', tags: [] } })).id;
    const insertRow = (tx: typeof db, id: string, text: string, idx: number) => tx.$executeRaw`
      INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, char_start, char_end, chunk_text, embedding, created_at)
      VALUES (${id}, ${nodeId}, ${memory.id}, 'chunk', 'p', 'm', 768, ${idx}, 0, 5, ${text}, array_fill(0.5::real, ARRAY[768])::vector, now())`;
    await insertRow(db, generateId(), 'plaintext row before the promotion', 0);

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let inserted!: () => void;
    const insertedP = new Promise<void>((r) => { inserted = r; });
    const embedTx = db.$transaction(async (tx) => {
      await insertRow(tx as typeof db, generateId(), 'in flight text', 1);
      inserted();
      await gate;
    }, { timeout: 30_000 });
    await insertedP;

    const appCtx: Context = { db, appId: app.id, roles: [] };
    const promote = (async () => withTestOperationKey(dataKey, app.id, () =>
      resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memory.id, externalUserId: 'promotion-owner-4904' }, appCtx)))();
    await waitForLockWaiters(db, 1);
    release();
    await embedTx;
    await promote;

    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).isEncrypted, 'the real promotion ran').toBe(true);
    const left = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM node_embeddings WHERE memory_id = ${memory.id} AND chunk_text IS NOT NULL`;
    expect(left[0]!.n, 'no row of the memory holds text').toBe(0);
    const rows = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM node_embeddings WHERE memory_id = ${memory.id}`;
    expect(rows[0]!.n, 'both rows kept their vectors').toBe(2);
  });
});
