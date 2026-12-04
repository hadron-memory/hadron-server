/**
 * #5094 (option (a) of #4904, Holger 2026-11-24): an encrypted memory's chunk rows store the vector and the locators and
 * NO passage text. hrn:node:hadronmemory.com:specs:cor:sec:040:03 keeps `abstract` enciphered because plaintext "would hand
 * a reader the most informative part of every node"; a plaintext chunk_text copy of `content` did the same through a derived
 * table.
 *
 * Acceptance 1-4 and 6 of the issue, on the #4914 harness (createNode on an encrypted, acknowledged memory with its key
 * cached; the plaintext prompt the write hands the embedding dispatcher does the embedding).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { chunkNode } from '../../lib/chunking.js';
import { generateDataKey, isCiphertext, parseDataKey } from '../../../../shared/lib/crypto.js';
import { resetEmbeddingClientForTests, setEmbeddingClientForTests } from '../../lib/embedding/index.js';
import { sessionKeyCache } from '../../lib/sessionKeyCache.js';
import { embeddingDispatcher } from '../../jobs/embedNodes.js';
import { upsertChunkVectors } from '../../services/embedding/vectors.js';
import { waitForLockWaiters } from '../../../../shared/test/lockWait.js';
import { encryptWithSecret } from '../../../platform/test/encryptMemoryWithSecret.js';
import { resolvers, type Context as GqlContext } from '../../../../composition/api/graphql/schema/resolvers.js';

// A pass-through spy: the database trigger would mask a writer that still passes text, so the writer is pinned directly.
vi.mock('../../services/embedding/vectors.js', async (orig) => {
  const actual = await orig<typeof import('../../services/embedding/vectors.js')>();
  return { ...actual, upsertChunkVectors: vi.fn(actual.upsertChunkVectors) };
});

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DIM = 768;
const CHUNK = { chunkTokens: 16, chunkOverlap: 4 };
const ABSTRACT = 'Abstract sentinel 5094.';
// Several passages, non-ASCII, quotes, inner line breaks and edge whitespace: "byte for byte" means none is altered.
const CONTENT = `  Für 5094: “first” passage, it's here.\n\n${'Zażółć gęślą jaźń; second passage 🙂 runs on. '.repeat(4)}\n\tlast passage\\ends with spaces.  \n`;

let calls = 0;
const embed = vi.fn(async (texts: string[]) => {
  calls += 1;
  return texts.map(() => [1, calls, ...new Array<number>(DIM - 2).fill(0)]);
});
let ctx: GqlContext;
let orgId: string;

const idle = () => vi.waitFor(
  () => expect(embeddingDispatcher(db).state()).toMatchObject({ active: 0, selecting: false, scheduled: false, dirty: false }),
  { timeout: 10_000 },
);

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  embed.mockClear();
  calls = 0;
  vi.stubEnv('EMBEDDING_API_URL', 'http://stub.invalid/api/embed');
  setEmbeddingClientForTests({ provider: 'test', model: 'stub-5094', dim: DIM, embed });
  const org = await db.organization.create({ data: { id: generateId(), name: 'embed5094', urn: 'embed5094' } });
  const admin = await db.user.create({ data: { id: generateId(), handle: 'embed5094', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  orgId = org.id;
  ctx = { db, roles: ['ADMIN'], userId: admin.id };
});

afterEach(async () => {
  await idle();
  resetEmbeddingClientForTests();
  sessionKeyCache.clear();
  vi.unstubAllEnvs();
});

const storedRows = (nodeId: string) => db.nodeEmbedding.findMany({
  where: { nodeId },
  orderBy: [{ kind: 'asc' }, { chunkIndex: 'asc' }],
  select: { id: true, kind: true, chunkIndex: true, charStart: true, charEnd: true, chunkText: true },
});

/** An encrypted memory acknowledged for `embeddingSource`, its key cached. */
async function encryptedMemory(embeddingSource: 'contentChunks' | 'both', name: string) {
  const memory = await resolvers.Mutation.createMemory({}, { orgRef: orgId, name }, ctx);
  await db.memory.update({ where: { id: memory.id }, data: { vectorIndexEnabled: false, isEncrypted: true } });
  const updated = await resolvers.Mutation.updateMemory(
    {},
    { ref: memory.id, vectorIndexEnabled: true, embeddingSource, ...CHUNK, forceFixedSize: true, acknowledgeVectorInversionRisk: true },
    ctx,
  );
  expect(updated.vectorIndexEncryptedAckAt, 'the risk is acknowledged').not.toBeNull();
  sessionKeyCache.set('embed5094', memory.id, parseDataKey(generateDataKey().raw.toString('base64')));
  await idle();
  return memory.id;
}

async function plaintextMemory(name: string) {
  const memory = await resolvers.Mutation.createMemory({}, { orgRef: orgId, name }, ctx);
  await resolvers.Mutation.updateMemory(
    {},
    { ref: memory.id, vectorIndexEnabled: true, embeddingSource: 'contentChunks', ...CHUNK, forceFixedSize: true },
    ctx,
  );
  await idle();
  return memory.id;
}

async function writeNode(memoryId: string, loc: string) {
  const { id } = await resolvers.Mutation.createNode(
    {},
    { input: { memoryRef: memoryId, loc, name: loc, content: CONTENT, abstract: ABSTRACT } } as never,
    ctx,
  );
  await idle();
  return id;
}

const expectedSpans = chunkNode(CONTENT, { ...CHUNK, forceFixedSize: true });

describe('#5094 Acceptance 1: the write path stores no chunk text for an encrypted memory', () => {
  it.each(['contentChunks', 'both'] as const)('%s: every chunk row has chunk_text NULL and still carries its vector and locators', async (source) => {
    const memoryId = await encryptedMemory(source, `enc-${source}`);
    const nodeId = await writeNode(memoryId, 'secret');
    const node = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
    expect(isCiphertext(node.content), 'the node is encrypted at rest').toBe(true);
    expect(node.embeddingError).toBeNull();

    const chunks = (await storedRows(nodeId)).filter((r) => r.kind === 'chunk');
    expect(expectedSpans.length, 'several passages').toBeGreaterThan(2);
    expect(chunks.map((r) => [r.chunkIndex, r.charStart, r.charEnd])).toEqual(expectedSpans.map((c) => [c.chunkIndex, c.charStart, c.charEnd]));
    expect(chunks.map((r) => r.chunkText), 'no passage text is stored').toEqual(chunks.map(() => null));
    const withVector = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM node_embeddings WHERE node_id = ${nodeId} AND kind = 'chunk' AND embedding IS NOT NULL`;
    expect(withVector[0]!.n, 'the vectors are kept').toBe(expectedSpans.length);
  });

  it('the writer hands the store no chunk text for an encrypted memory (the trigger is a backstop, not the rule)', async () => {
    vi.mocked(upsertChunkVectors).mockClear();
    const memoryId = await encryptedMemory('contentChunks', 'enc-writer');
    await writeNode(memoryId, 'secret');
    const handed = vi.mocked(upsertChunkVectors).mock.calls.flatMap(([, , rows]) => rows);
    expect(handed.length, 'the writer ran').toBeGreaterThan(2);
    expect(handed.map((r) => r.chunkText)).toEqual(handed.map(() => null));
  });

  it('a re-embed after updateNode stores none either', async () => {
    const memoryId = await encryptedMemory('contentChunks', 'enc-reembed');
    const nodeId = await writeNode(memoryId, 'secret');
    await resolvers.Mutation.updateNode({}, { input: { ref: nodeId, content: `${CONTENT} Edited tail passage.` } } as never, ctx);
    await idle();
    const chunks = (await storedRows(nodeId)).filter((r) => r.kind === 'chunk');
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.map((r) => r.chunkText)).toEqual(chunks.map(() => null));
  });
});

describe('#5094 Acceptance 2: the database refuses to hold the text for any writer', () => {
  it('a raw INSERT and a raw UPDATE of chunk_text on an encrypted memory both leave it NULL', async () => {
    const memoryId = await encryptedMemory('contentChunks', 'enc-raw');
    const nodeId = await writeNode(memoryId, 'secret');
    const [seed] = await storedRows(nodeId);
    const rowId = generateId();
    await db.$executeRaw`
      INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, char_start, char_end, chunk_text, embedding, created_at)
      SELECT ${rowId}, node_id, memory_id, 'chunk', provider, model, dim, 99, 0, 5, 'raw insert text', embedding, now()
      FROM node_embeddings WHERE id = ${seed!.id}`;
    const [inserted] = await db.$queryRaw<Array<{ chunk_text: string | null }>>`SELECT chunk_text FROM node_embeddings WHERE id = ${rowId}`;
    expect(inserted!.chunk_text, 'raw INSERT').toBeNull();

    await db.$executeRaw`UPDATE node_embeddings SET chunk_text = 'raw update text' WHERE id = ${seed!.id}`;
    const [updated] = await db.$queryRaw<Array<{ chunk_text: string | null }>>`SELECT chunk_text FROM node_embeddings WHERE id = ${seed!.id}`;
    expect(updated!.chunk_text, 'raw UPDATE').toBeNull();
  });
});

describe('#5094 Acceptance 3: a memory that becomes encrypted loses its earlier chunk text', () => {
  it('the flip nulls every chunk row, keeping the row count and the vectors', async () => {
    const memoryId = await plaintextMemory('flip');
    const nodeId = await writeNode(memoryId, 'plain');
    const before = await storedRows(nodeId);
    const beforeChunks = before.filter((r) => r.kind === 'chunk');
    expect(beforeChunks.map((r) => r.chunkText), 'plaintext rows hold their text').toEqual(expectedSpans.map((c) => c.text));
    const vectorsBefore = await db.$queryRaw<Array<{ id: string; v: string }>>`SELECT id, embedding::text AS v FROM node_embeddings WHERE node_id = ${nodeId} ORDER BY id`;

    await db.memory.update({ where: { id: memoryId }, data: { isEncrypted: true, vectorIndexEncryptedAckAt: new Date() } });

    const after = await storedRows(nodeId);
    expect(after.length, 'the same rows').toBe(before.length);
    expect(after.map((r) => r.chunkText), 'no text survives encryption').toEqual(after.map(() => null));
    const vectorsAfter = await db.$queryRaw<Array<{ id: string; v: string }>>`SELECT id, embedding::text AS v FROM node_embeddings WHERE node_id = ${nodeId} ORDER BY id`;
    expect(vectorsAfter).toEqual(vectorsBefore);
  });
});

describe('#5094 Acceptance 4: the flip and an embed in flight cannot leave text behind', () => {
  it('a chunk insert that waits behind the flip stores NULL once the flip commits', async () => {
    const memoryId = await plaintextMemory('race');
    const nodeId = await writeNode(memoryId, 'plain');
    const [seed] = (await storedRows(nodeId)).filter((r) => r.kind === 'chunk');
    const rowId = generateId();

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let flipOpen!: () => void;
    const opened = new Promise<void>((r) => { flipOpen = r; });
    // A: the flip, held open.
    const flip = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
      await tx.memory.update({ where: { id: memoryId }, data: { isEncrypted: true, vectorIndexEncryptedAckAt: new Date() } });
      flipOpen();
      await gate;
    }, { timeout: 30_000 });
    await opened;
    // B: an embed writing a chunk with text for the same memory; it blocks behind A.
    // An async wrapper starts the statement now: a bare Prisma raw query is lazy and only runs once awaited.
    const insert = (async () => db.$executeRaw`
      INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, char_start, char_end, chunk_text, embedding, created_at)
      SELECT ${rowId}, node_id, memory_id, 'chunk', provider, model, dim, 98, 0, 5, 'raced text', embedding, now()
      FROM node_embeddings WHERE id = ${seed!.id}`)();
    await waitForLockWaiters(db, 1);
    release();
    await flip;
    await insert;

    const [row] = await db.$queryRaw<Array<{ chunk_text: string | null }>>`SELECT chunk_text FROM node_embeddings WHERE id = ${rowId}`;
    expect(row, 'the insert landed').toBeDefined();
    expect(row!.chunk_text, 'the raced row holds no text').toBeNull();
    const rest = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM node_embeddings WHERE memory_id = ${memoryId} AND chunk_text IS NOT NULL`;
    expect(rest[0]!.n, 'no row of the memory holds text').toBe(0);
  });
});

describe('#5094 Acceptance 6: a plaintext memory is unchanged byte for byte', () => {
  it('rows hold CONTENT.slice(char_start, char_end), and stay identical after an unrelated memory update', async () => {
    const memoryId = await plaintextMemory('plain-stays');
    const nodeId = await writeNode(memoryId, 'plain');
    const rows = (await storedRows(nodeId)).filter((r) => r.kind === 'chunk');
    expect(rows.length).toBeGreaterThan(2);
    for (const r of rows) expect(r.chunkText).toBe(CONTENT.slice(r.charStart!, r.charEnd!));

    await resolvers.Mutation.updateMemory({}, { ref: memoryId, name: 'plain-stays-renamed' }, ctx);
    // A write that names is_encrypted but leaves a plaintext memory plaintext must not touch its text either.
    await db.memory.update({ where: { id: memoryId }, data: { isEncrypted: false } });
    const after = (await storedRows(nodeId)).filter((r) => r.kind === 'chunk');
    expect(after).toEqual(rows);
  });
});

describe('#5094 fix head: the chunk rebuild and the flip, in either lock order', () => {
  it('the chunk rebuild takes the memory lock before it deletes, so a flip that follows cannot deadlock with it', async () => {
    const memoryId = await plaintextMemory('nodeadlock');
    const nodeId = await writeNode(memoryId, 'plain');
    const [seed] = (await storedRows(nodeId)).filter((r) => r.kind === 'chunk');
    const [{ v }] = await db.$queryRaw<Array<{ v: string }>>`SELECT embedding::text AS v FROM node_embeddings WHERE id = ${seed!.id}`;
    const vector = JSON.parse(v) as number[];
    const rows = expectedSpans.map((c) => ({ nodeId, memoryId, provider: 'test', model: 'stub-5094', dim: DIM, chunkIndex: c.chunkIndex, charStart: c.charStart, charEnd: c.charEnd, chunkText: c.text, embedding: vector }));

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const heldP = new Promise<void>((r) => { held = r; });
    // A: the flip's transaction, holding the memory FOR UPDATE, before its UPDATE.
    const flip = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
      held();
      await gate;
      await tx.memory.update({ where: { id: memoryId }, data: { isEncrypted: true, vectorIndexEncryptedAckAt: new Date() } });
    }, { timeout: 30_000 });
    await heldP;
    // B: the rebuild. With the lock first it waits before deleting; without it, it deletes (locking the old rows) and then waits.
    const rebuild = (async () => upsertChunkVectors(db, nodeId, rows))();
    await waitForLockWaiters(db, 1);
    release(); // A's trigger now updates the memory's rows: it must not wait on rows B locked.
    await expect(Promise.all([flip, rebuild])).resolves.toBeDefined();
    const left = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM node_embeddings WHERE memory_id = ${memoryId} AND chunk_text IS NOT NULL`;
    expect(left[0]!.n, 'no row holds text').toBe(0);
  });

  it('the REAL encryptMemory holds the memory FOR UPDATE across the flip: it waits for an embed that already inserted text, then scrubs it', async () => {
    // The trigger takes no lock of its own; it relies on every flip site holding FOR UPDATE (an embed's foreign-key check
    // holds KEY SHARE, which FOR UPDATE conflicts with). This drives the production flip, not a hand-rolled lock.
    const owner = { id: ctx.userId! };
    const priv = await db.memory.create({ data: { id: generateId(), name: 'priv5094', urn: 'enc5094:priv', class: 'private', organizationId: orgId, userId: owner.id, vectorIndexEnabled: true, embeddingSource: 'contentChunks', ...CHUNK, forceFixedSize: true, vectorIndexEncryptedAckAt: new Date() } as never });
    const nodeId = await writeNode(priv.id, 'plain');
    const [seed] = (await storedRows(nodeId)).filter((r) => r.kind === 'chunk');
    expect(seed!.chunkText, 'plaintext rows hold text before the flip').not.toBeNull();
    const rowId = generateId();

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let inserted!: () => void;
    const insertedP = new Promise<void>((r) => { inserted = r; });
    const embedTx = db.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, char_start, char_end, chunk_text, embedding, created_at)
        SELECT ${rowId}, node_id, memory_id, 'chunk', provider, model, dim, 96, 0, 5, 'in flight text', embedding, now()
        FROM node_embeddings WHERE id = ${seed!.id}`;
      inserted();
      await gate;
    }, { timeout: 30_000 });
    await insertedP;
    const dataKey = Buffer.alloc(32, 7).toString('base64');
    const flip = (async () => encryptWithSecret({}, { memoryRef: priv.id, dataKey }, { db, userId: owner.id, roles: ['READER'] } as GqlContext))();
    await waitForLockWaiters(db, 1);
    release();
    await embedTx;
    await flip;

    expect((await db.memory.findUniqueOrThrow({ where: { id: priv.id } })).isEncrypted, 'the real flip ran').toBe(true);
    const left = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM node_embeddings WHERE memory_id = ${priv.id} AND chunk_text IS NOT NULL`;
    expect(left[0]!.n, 'no row of the memory holds text').toBe(0);
  });
});
