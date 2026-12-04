/** #3496 — operational counters do not participate in a root's revision state. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { appendChatMessage, updateChatRootData, withChatRootLock, type ChatRootRef } from './chatRoot.js';
import { computeRevisionStateHash, ensureCurrentNodeRevisionInTransaction } from '../../core/lib/nodeRevisionSnapshot.js';
import { encryptNodeFields, decryptNodeFields } from '../../core/lib/nodeCrypto.js';
import { generateDataKey } from '../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../core/lib/sessionKeyCache.js';
let chat: ChatRootRef;
let enc: {
    id: string;
    isEncrypted: boolean;
};
beforeEach(async () => {
    await cleanDb(db);
    sessionKeyCache.clear();
    const org = await db.organization.create({ data: { id: generateId(), name: 'counter', urn: `counter-${generateId()}` } });
    const mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `counter-${generateId()}`, name: 'counter', class: 'knowledge' } });
    enc = { id: mem.id, isEncrypted: false };
    const root = await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'chats:counter', name: 'counter', nodeType: 'record', data: { messageCount: 9, lastMessageAt: '2026-01-01T00:00:00.000Z', title: 'keep' } } });
    chat = { id: root.id, memoryId: mem.id, loc: root.loc };
    await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: `${root.loc}:messages`, name: 'messages', nodeType: 'record' } });
});
async function post() {
    return appendChatMessage(db, chat, enc, async ({ tx, seq, msgNum }) => {
        await tx.node.create({ data: { id: generateId(), memoryId: chat.memoryId, loc: `${chat.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'record', seq } });
    });
}
async function counter() { return (await db.$queryRaw<Array<{
    message_count: number;
    last_message_at: Date | null;
}>> `SELECT message_count,last_message_at FROM chat_root_counters WHERE chat_root_node_id=${chat.id}`)[0]; }
async function fingerprint() { await db.node.update({ where: { id: chat.id }, data: { revisionContentHash: 'refresh', authorshipKind: 'TASK', authoredByTask: 'tasks:author', authoredByRevision: 1, authoredAt: new Date() } }); }
async function reconcile() { return db.$transaction(tx => ensureCurrentNodeRevisionInTransaction(tx, chat.id, { expectedMemoryId: chat.memoryId })); }
async function raw() { return db.node.findUniqueOrThrow({ where: { id: chat.id } }); }
describe('#3496 counters', () => {
    it.each(
        [false, true].flatMap(encrypted =>
            [false, true].flatMap(nested =>
                [false, true].map(spread => ({ encrypted, nested, spread })))),
    )('persists in-place callback edits without aliasing the baseline ($encrypted/$nested/$spread)', async ({ encrypted, nested, spread }) => {
        if (encrypted) {
            enc.isEncrypted = true;
            await db.memory.update({ where: { id: enc.id }, data: { isEncrypted: true } });
            sessionKeyCache.set(generateId(), enc.id, generateDataKey());
        }
        await db.node.update({
            where: { id: chat.id },
            data: encryptNodeFields({ data: { messageCount: 9, title: 'before', settings: { mode: 'before' } } }, enc),
        });
        await post();
        await fingerprint();
        const before = await raw();
        const countBefore = await counter();
        const result = await withChatRootLock(db, chat, enc, async ({ chatData }) => {
            if (nested) (chatData.settings as { mode: string }).mode = 'after';
            else chatData.title = 'after';
            return { chatData: spread ? { ...chatData } : chatData, value: 'applied' };
        });
        expect(result).toBe('applied');
        const actual = decryptNodeFields({ data: (await raw()).data }, enc).data;
        expect(actual).toEqual({
            title: nested ? 'before' : 'after',
            settings: { mode: nested ? 'after' : 'before' },
        });
        expect(await counter()).toEqual(countBefore);
        await reconcile();
        const after = await raw();
        expect(after.revSeq).toBe(before.revSeq + 1);
        expect(after.authoredByTask).toBeNull();
    });

    it('a send preserves a synchronized fingerprint, revision and authorship, and strips the keys', async () => {
        await fingerprint();
        const before = await raw();
        await post();
        await reconcile();
        const after = await raw();
        expect(after.revSeq).toBe(before.revSeq);
        expect(after.authoredByTask).toBe(before.authoredByTask);
        expect(after.revisionContentHash).toBe(await computeRevisionStateHash(db, chat.id));
        expect(after.data).toEqual({ title: 'keep' });
        expect((await counter()).message_count).toBe(10);
    });
    it('strips only the legacy keys without round-tripping unrelated plaintext jsonb numbers', async () => {
        await db.$executeRaw`UPDATE nodes SET data='{"messageCount":9,"big":12345678901234567890,"dec":1.10,"nested":{"big":12345678901234567890}}'::jsonb WHERE id=${chat.id}`;
        await fingerprint();
        const before = await raw();
        const [expected] = await db.$queryRaw<Array<{ value: string }>>`SELECT (data - 'messageCount' - 'lastMessageAt')::text AS value FROM nodes WHERE id=${chat.id}`;
        await post();
        const [stored] = await db.$queryRaw<Array<{ value: string }>>`SELECT data::text AS value FROM nodes WHERE id=${chat.id}`;
        expect(stored.value).toBe(expected.value);
        await reconcile();
        const after = await raw();
        expect(after.revSeq).toBe(before.revSeq);
        expect(after.authoredByTask).toBe(before.authoredByTask);
        expect(after.revisionContentHash).toBe(await computeRevisionStateHash(db, chat.id));
        expect((await counter()).message_count).toBe(10);
    });
    it('a row wins over restored or overlap keys and retains hard-deleted allocation history', async () => {
        await post();
        await db.node.deleteMany({ where: { memoryId: chat.memoryId, seq: 10 } });
        await db.node.update({ where: { id: chat.id }, data: { data: { messageCount: 100, title: 'restore' } } });
        expect((await post()).seq).toBe(11);
        expect((await raw()).data).toEqual({ title: 'restore' });
    });
    it('the MAX(seq) arm still includes soft-deleted messages but not summaries (control)', async () => {
        await db.node.create({ data: { id: generateId(), memoryId: chat.memoryId, loc: `${chat.loc}:messages:040-old`, name: 'old', nodeType: 'record', seq: 40, deletedAt: new Date() } });
        await db.node.create({ data: { id: generateId(), memoryId: chat.memoryId, loc: `${chat.loc}:messages:999-summary`, name: 'summary', nodeType: 'abstract', seq: 999 } });
        expect((await post()).seq).toBe(41);
    });
    it.each([false, true])('does not launder drift when lazily stripping keys (encrypted=%s)', async (encrypted) => {
        if (encrypted) {
            enc.isEncrypted = true;
            await db.memory.update({ where: { id: enc.id }, data: { isEncrypted: true } });
            sessionKeyCache.set(generateId(), enc.id, generateDataKey());
            await db.node.update({ where: { id: chat.id }, data: encryptNodeFields({ data: { messageCount: 9, title: 'keep' } }, enc) });
        }
        await fingerprint();
        const before = await raw();
        await db.node.update({ where: { id: chat.id }, data: { name: 'outside' } });
        await post();
        await reconcile();
        const after = await raw();
        expect(after.revSeq).toBe(before.revSeq + 1);
        expect(after.authoredByTask).toBeNull();
        await reconcile();
        expect((await raw()).revSeq).toBe(after.revSeq);
    });
    it.each([false, true])('ordinary root-data edits still drift; counter-only timestamp updates do not (encrypted=%s)', async (encrypted) => {
        if (encrypted) {
            enc.isEncrypted = true;
            await db.memory.update({ where: { id: enc.id }, data: { isEncrypted: true } });
            sessionKeyCache.set(generateId(), enc.id, generateDataKey());
            await db.node.update({ where: { id: chat.id }, data: encryptNodeFields({ data: { messageCount: 9, lastMessageAt: '2026-01-01T00:00:00.000Z', title: 'keep' } }, enc) });
        }
        await post();
        await fingerprint();
        const before = await raw();
        await updateChatRootData(db, chat, enc, f => ({ ...f, lastMessageAt: '2026-02-01T00:00:00.000Z' }));
        await reconcile();
        expect((await raw()).revSeq).toBe(before.revSeq);
        expect((await counter()).last_message_at?.toISOString()).toBe('2026-02-01T00:00:00.000Z');
        await updateChatRootData(db, chat, enc, f => ({ ...f, title: 'real change' }));
        await reconcile();
        expect((await raw()).revSeq).toBe(before.revSeq + 1);
    });
    it('lazy-seeds encrypted legacy data and keeps the ciphertext fingerprint synchronized', async () => {
        enc.isEncrypted = true;
        await db.memory.update({ where: { id: enc.id }, data: { isEncrypted: true } });
        sessionKeyCache.set(generateId(), enc.id, generateDataKey());
        await db.node.update({ where: { id: chat.id }, data: encryptNodeFields({ data: { messageCount: 40, title: 'secret' } }, enc) });
        await fingerprint();
        const before = await raw();
        expect((await post()).seq).toBe(41);
        await reconcile();
        expect((await raw()).revSeq).toBe(before.revSeq);
        expect(decryptNodeFields(await raw(), enc).data).toEqual({ title: 'secret' });
    });
});
it.each([1.5, 3e10, -1, '12', null])('lazy seed rejects invalid legacy count %j without aborting', async (value) => {
    await db.node.update({ where: { id: chat.id }, data: { data: { messageCount: value, lastMessageAt: 'nonsense' } } });
    expect((await post()).seq).toBe(1);
    expect((await counter()).message_count).toBe(1);
});
it('a scalar legacy blob is left untouched and a send uses zero', async () => {
    await db.node.update({ where: { id: chat.id }, data: { data: 'scalar' } });
    expect((await post()).seq).toBe(1);
    expect((await raw()).data).toBe('scalar');
});
it('hard deletion of a root cascades its counter', async () => {
    await post();
    await db.node.delete({ where: { id: chat.id } });
    expect(await db.chatRootCounter.count()).toBe(0);
});

it('accepts a finite PostgreSQL timestamp outside JS Date range without poisoning reads or the next send',async()=>{
 const {readChatCounters}=await import('./chatRootCounters.js');
 await db.node.update({where:{id:chat.id},data:{data:{messageCount:9,lastMessageAt:'280000-01-01T00:00:00Z'}}});
 const legacy=await readChatCounters(db,[await raw()]);expect(legacy.get(chat.id)?.lastMessageAt).toBe('280000-01-01T00:00:00.000Z');
 await updateChatRootData(db,chat,enc,f=>({...f}));
 expect((await readChatCounters(db,[await raw()])).get(chat.id)?.lastMessageAt).toBe('280000-01-01T00:00:00.000Z');
 expect((await post()).seq).toBe(10);
});

it('a persistent database fault in legacyTime surfaces and rolls back the send', async () => {
    const transaction = db.$transaction.bind(db);
    const fault = new Prisma.PrismaClientKnownRequestError('injected database fault', {
        code: 'P2010', clientVersion: '6.19.2', meta: { code: '08006' },
    });
    let injected = false;
    const spy = vi.spyOn(db, '$transaction');
    spy.mockImplementation(((callback: (tx: unknown) => Promise<unknown>) => transaction(async tx => {
        const wrapped = new Proxy(tx, { get(target, key, receiver) {
            if (key !== '$queryRaw') return Reflect.get(target, key, receiver);
            return async (...args: unknown[]) => {
                if (Array.isArray(args[0]) && args[0].join('').includes('SELECT CASE WHEN isfinite')) {
                    injected = true;
                    throw fault;
                }
                return Reflect.apply(target.$queryRaw, target, args);
            };
        } });
        return callback(wrapped);
    })) as typeof db.$transaction);
    try {
        await expect(post()).rejects.toBe(fault);
        expect(injected).toBe(true);
    } finally {
        spy.mockRestore();
    }
    expect(await db.chatRootCounter.count()).toBe(0);
    expect(await db.node.count({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chat.loc}:messages:` } } })).toBe(0);
});
