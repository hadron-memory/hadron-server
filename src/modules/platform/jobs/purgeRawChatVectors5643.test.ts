/**
 * #5643 (S1 of #2344): the operator tool that counts (census) and removes (purge) vectors stored for raw chat turns before the
 * #1282 guard landed. Plan: hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-2344-raw-chat-vector-cleanup, "S1: the tool".
 * Fixtures only: nothing here touches anything but the disposable test database.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { withSweepLock } from '../../../shared/lib/sweepLock.js';
import { NODE_TYPES } from '../../core/lib/nodeTypes.js';
import { isRawChatNode } from '../../core/services/embedding/rawChat.js';
import { upsertAbstractVector } from '../../core/services/embedding/vectors.js';
import { backfillMemoryEmbeddings, restampFailedEmbeddings, stampMemoryEmbeddingsBatch } from '../../core/services/embedding/enqueue.js';
import { embedNode } from '../../core/jobs/embedNodes.js';
import {
  censusRawChatVectors, CENSUS_EXCLUDED_TYPES, NAMED_OTHER_TYPES, exitCodeFor, listPurgeCandidates, parsePurgeArgs, purgeBatch, purgeRawChatVectors,
  PurgeLockHeldError, PurgeUsageError, PURGE_LOCK_NAME, resumeNotice, toolIdentity,
} from './purgeRawChatVectors.js';

vi.mock('../../billing/lib/metering/index.js', () => ({ recordLlmUsage: vi.fn(async () => {}) }));

const DIM = 768;
const unit = `[${Array.from({ length: DIM }, (_, i) => (i === 0 ? 1 : 0)).join(',')}]`;

type Shape = { key: string; nodeType: string; loc: string; raw: boolean; softDeleted?: boolean };
// The shapes of the plan's fixture. `raw` is what the landed predicate must say; the test asserts it against isRawChatNode too.
const SHAPES: Shape[] = [
  { key: 'turn', nodeType: 'chat-message', loc: 'x:messages:m1', raw: true },
  { key: 'recTurn', nodeType: 'record', loc: 'x:messages:a1', raw: true },
  { key: 'deepRec', nodeType: 'record', loc: 'x:messages:a1:summary', raw: false },
  { key: 'root', nodeType: 'chat', loc: 'x', raw: false },
  { key: 'container', nodeType: 'record', loc: 'x:messages', raw: false },
  { key: 'msgSummary', nodeType: 'abstract', loc: 'x:messages:a1-summary', raw: false },
  { key: 'chatSummary', nodeType: 'abstract', loc: 'x:summary', raw: false },
  { key: 'ledger', nodeType: 'record', loc: 'ledger:invoice', raw: false },
  { key: 'infoAtAtom', nodeType: 'info', loc: 'x:messages:a2', raw: false },
  { key: 'noteAtAtom', nodeType: 'note', loc: 'x:messages:a3', raw: false },
  { key: 'deletedTurn', nodeType: 'record', loc: 'x:messages:d1', raw: true, softDeleted: true },
];

type Fx = { memoryId: string; ids: Record<string, string> };
let plain: Fx;
let enc: Fx;
const all = () => [plain, enc];
const allIds = () => all().flatMap((f) => Object.values(f.ids));
const rawIds = () => all().flatMap((f) => SHAPES.filter((s) => s.raw).map((s) => f.ids[s.key]!));
const keptIds = () => all().flatMap((f) => SHAPES.filter((s) => !s.raw).map((s) => f.ids[s.key]!));

const INSERT_VECTOR = (kind: 'abstract' | 'chunk') =>
  `INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, char_start, char_end, chunk_text, embedding, created_at)
   VALUES ($1, $2, $3, '${kind}', 'test', 'stub', ${DIM}, ${kind === 'chunk' ? 0 : 'NULL'}, ${kind === 'chunk' ? 0 : 'NULL'}, ${kind === 'chunk' ? 10 : 'NULL'}, $4, '${unit}'::vector, now())`;

async function addVector(nodeId: string, memoryId: string, kind: 'abstract' | 'chunk', text: string | null = null) {
  await db.$executeRawUnsafe(INSERT_VECTOR(kind), generateId(), nodeId, memoryId, text);
}

/**
 * #5719: since #5094/#5519 (cor:sec:040:03) the trigger `node_embedding_no_text_when_encrypted` stores NULL for an encrypted
 * memory's chunk_text, so a normal write can no longer make the row the census exists to find. Seed that one violating row
 * (made-up text, test database only) with the trigger disabled inside ONE transaction that enables it again before commit:
 * ALTER TABLE is transactional, so a failed insert rolls the disable back too and no later statement runs without the rule.
 * The pin "the trigger is live again after the fixture" below proves it.
 */
async function addViolatingEncryptedChunk(nodeId: string, memoryId: string, text: string) {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('ALTER TABLE node_embeddings DISABLE TRIGGER node_embedding_no_text_when_encrypted');
    await tx.$executeRawUnsafe(INSERT_VECTOR('chunk'), generateId(), nodeId, memoryId, text);
    await tx.$executeRawUnsafe('ALTER TABLE node_embeddings ENABLE TRIGGER node_embedding_no_text_when_encrypted');
  });
}

async function buildFixture(memoryId: string, encrypted: boolean): Promise<Fx> {
  await db.memory.update({
    where: { id: memoryId },
    data: { vectorIndexEnabled: true, embeddingSource: 'contentChunks', ...(encrypted ? { isEncrypted: true, vectorIndexEncryptedAckAt: new Date() } : {}) },
  });
  const ids: Record<string, string> = {};
  for (const s of SHAPES) {
    const id = generateId();
    ids[s.key] = id;
    await db.node.create({
      data: {
        id, memoryId, loc: s.loc, nodeType: s.nodeType, name: s.loc,
        abstract: s.raw ? 'RAWTURN abstract' : 'Kept abstract', content: s.raw ? 'RAWTURN content' : 'Kept content',
      },
    });
    await addVector(id, memoryId, 'abstract');
    if (s.softDeleted) await db.node.update({ where: { id }, data: { deletedAt: new Date() } });
  }
  // The raw turn also has a passage row carrying text beside its vector (the unencrypted-text exposure the census counts).
  if (encrypted) await addViolatingEncryptedChunk(ids.turn!, memoryId, 'secret passage text');
  else await addVector(ids.turn!, memoryId, 'chunk', 'plain passage text');
  // A stamp from before the guard: pending, with a token and failure residue.
  await db.$executeRaw`
    UPDATE nodes SET embedding_work_token = gen_random_uuid(), embedding_pending_at = now(), embedding_attempts = 2,
      embedding_error = 'stale', embedding_truncated_chunks = 3 WHERE id = ${ids.turn!}`;
  return { memoryId, ids };
}

beforeEach(async () => {
  await cleanDb(db);
  const a = await createDbOrgAndGraph(db, { orgName: 'purge5643-a', graphName: 'purge5643/plain' });
  const b = await createDbOrgAndGraph(db, { orgName: 'purge5643-b', graphName: 'purge5643/enc' });
  plain = await buildFixture(a.graph.id, false);
  enc = await buildFixture(b.graph.id, true);
});

const vectorRows = (ids: string[]) => db.$queryRaw<Array<{ id: string; node_id: string; kind: string; chunk_text: string | null; emb: string }>>`
  SELECT id, node_id, kind::text AS kind, chunk_text, embedding::text AS emb FROM node_embeddings WHERE node_id = ANY(${ids}) ORDER BY id`;
const nodeCols = () => db.$queryRaw<Array<Record<string, unknown>>>`
  SELECT id, updated_at, rev_seq, revision_content_hash, content_rev_seq, content, abstract, node_type, loc, deleted_at,
    embedding_truncated_chunks, embedding_pending_at, embedding_work_token, embedding_failed_at, embedding_error, embedding_attempts
  FROM nodes ORDER BY id`;
const snapshot = async () => JSON.stringify({ v: await vectorRows(allIds()), n: await nodeCols() });
const countRows = async (ids: string[]) => (await vectorRows(ids)).length;

describe('#5643 the fixture says what the landed predicate says', () => {
  it('the shapes marked raw are exactly the nodes isRawChatNode names', () => {
    for (const s of SHAPES) expect(isRawChatNode({ nodeType: s.nodeType, loc: s.loc }), s.key).toBe(s.raw);
  });
});

describe('#5719 the violating encrypted row is seeded with the trigger disabled for that insert only', () => {
  it('the seeded row holds its text, and the trigger is live again after the fixture', async () => {
    const seeded = await vectorRows([enc.ids.turn!]);
    expect(seeded.filter((r) => r.kind === 'chunk').map((r) => r.chunk_text)).toEqual(['secret passage text']);
    // A normal write after the fixture: the rule holds again, so the text is stored as NULL.
    await addVector(enc.ids.ledger!, enc.memoryId, 'chunk', 'made-up text after the fixture');
    const after = await vectorRows([enc.ids.ledger!]);
    expect(after.filter((r) => r.kind === 'chunk').map((r) => r.chunk_text)).toEqual([null]);
  });
});

describe('#5643 census (read only, aggregate only)', () => {
  it('returns exactly the expected counts', async () => {
    const c = await censusRawChatVectors(db);
    expect(c).toMatchObject({
      rawNodesWithVectors: { live: 4, softDeleted: 2 },
      rawVectorRows: { abstract: 6, chunk: 2 },
      rawChunkRowsWithText: { encryptedMemory: 1, plaintextMemory: 1 },
      memoriesAffected: 2,
      rawNodesStillStamped: 2,
      preservedUnderMessages: 10,
      otherTypesAtMessagesAtom: { info: 2, other: 2 },
    });
    expect(c.toolCommit).toEqual(expect.any(String));
    expect(c.rawChatBlob).toMatch(/^[0-9a-f]{40}$/);
  });

  it('shows a per-class count below 5 as "<5" and a larger one exactly; totals stay exact (R4)', async () => {
    const c = await censusRawChatVectors(db);
    // Both fixture memories are class knowledge: six raw nodes with vectors there, none in any other class.
    expect(c.rawNodesWithVectorsByMemoryClass).toEqual({ app: '<5', system: '<5', knowledge: 6, group: '<5', personal: '<5', private: '<5' });
    expect(c.rawNodesWithVectors.live + c.rawNodesWithVectors.softDeleted).toBe(6);
  });

  it('prints no id, loc, name, memory id or text from the fixture', async () => {
    const out = JSON.stringify(await censusRawChatVectors(db));
    for (const needle of [...allIds(), plain.memoryId, enc.memoryId, ...SHAPES.map((s) => s.loc).filter((l) => l.length > 3), 'RAWTURN', 'secret passage text', 'plain passage text', 'purge5643']) {
      expect(out, needle).not.toContain(needle);
    }
  });

  it('names a platform node type by name and folds every other type into "other": an author-chosen type never reaches the output (LOCAL2/SEC10 P2)', async () => {
    const secret = 'acme-customer-secret-type';
    const id = generateId();
    await db.node.create({ data: { id, memoryId: plain.memoryId, loc: 'x:messages:a9', nodeType: secret, name: 'n' } });
    await addVector(id, plain.memoryId, 'abstract');
    const c = await censusRawChatVectors(db);
    expect(JSON.stringify(c)).not.toContain(secret);
    expect(c.otherTypesAtMessagesAtom).toEqual({ info: 2, other: 3 });
  });

  // #5678: one constant feeds the named-types filter and the census SQL. Dropping a type from it must fail a pin at EACH use.
  it('#5678 the filter use: the named types are the platform vocabulary minus the excluded three, so none of the three can be named', () => {
    expect([...CENSUS_EXCLUDED_TYPES].sort()).toEqual(['abstract', 'chat-message', 'record']);
    for (const t of CENSUS_EXCLUDED_TYPES) expect(NAMED_OTHER_TYPES).not.toContain(t);
    expect([...NAMED_OTHER_TYPES, ...CENSUS_EXCLUDED_TYPES].sort()).toEqual([...NODE_TYPES].sort());
  });

  it.each(['chat-message', 'record', 'abstract'])('#5678 the SQL use: a vector-bearing %s node at a turn loc is never counted, under its name or in "other"', async (type) => {
    const id = generateId();
    await db.node.create({ data: { id, memoryId: plain.memoryId, loc: `x:messages:z-${type}`, nodeType: type, name: 'n' } });
    await addVector(id, plain.memoryId, 'abstract');
    const c = await censusRawChatVectors(db);
    expect(c.otherTypesAtMessagesAtom).toEqual({ info: 2, other: 2 });
    expect(Object.keys(c.otherTypesAtMessagesAtom)).not.toContain(type);
  });

  it('reports the blob id of rawChat.ts from the file bytes, never "unknown" (SEC10 P3: unknown would equal unknown at the S3 stop)', () => {
    const bytes = readFileSync(new URL('../../core/services/embedding/rawChat.ts', import.meta.url));
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    expect(toolIdentity().rawChatBlob).toBe(blob);
  });

  it('writes nothing', async () => {
    const before = await snapshot();
    await censusRawChatVectors(db);
    expect(await snapshot()).toBe(before);
  });

  it('counts a vector-bearing node of an unknown type at a :messages:<atom> loc, and the purge keeps it', async () => {
    const c = await censusRawChatVectors(db);
    expect(c.otherTypesAtMessagesAtom.other).toBe(2);
    await purgeRawChatVectors(db, { apply: true });
    expect(await countRows([plain.ids.noteAtAtom!, enc.ids.noteAtAtom!])).toBe(2);
  });
});

describe('#5643 purge', () => {
  it('without --apply writes nothing and reports what an apply would do', async () => {
    const before = await snapshot();
    const dry = await purgeRawChatVectors(db, {});
    expect(await snapshot()).toBe(before);
    expect(dry).toMatchObject({ mode: 'dry-run', nodesLocked: 6, vectorRowsDeleted: 8, complete: true });
    const applied = await purgeRawChatVectors(db, { apply: true });
    expect(applied).toMatchObject({ mode: 'apply', nodesLocked: dry.nodesLocked, vectorRowsDeleted: dry.vectorRowsDeleted });
  });

  it('--apply deletes every raw row (live and soft-deleted, both memories, passage text included) and no other', async () => {
    const keptBefore = await vectorRows(keptIds());
    expect(keptBefore.length).toBe(keptIds().length);
    const report = await purgeRawChatVectors(db, { apply: true });
    expect(report).toMatchObject({ nodesLocked: 6, vectorRowsDeleted: 8, complete: true });
    expect(await countRows(rawIds())).toBe(0);
    expect(await vectorRows(keptIds())).toEqual(keptBefore);
    // A second run finds nothing.
    const again = await purgeRawChatVectors(db, { apply: true });
    expect(again).toMatchObject({ nodesLocked: 0, vectorRowsDeleted: 0, complete: true });
  });

  it('resets the six embedding columns of a purged node and touches no other column or trigger-owned figure', async () => {
    const [before] = (await nodeCols()).filter((r) => r.id === plain.ids.turn);
    await purgeRawChatVectors(db, { apply: true });
    const [after] = (await nodeCols()).filter((r) => r.id === plain.ids.turn);
    expect(after).toMatchObject({
      embedding_truncated_chunks: null, embedding_pending_at: null, embedding_work_token: null, embedding_failed_at: null, embedding_error: null, embedding_attempts: 0,
    });
    for (const col of ['updated_at', 'rev_seq', 'revision_content_hash', 'content_rev_seq', 'content', 'abstract', 'node_type', 'loc', 'deleted_at']) {
      expect(after![col], col).toEqual(before![col]);
    }
  });

  it('leaves the markers of a node it did not purge alone', async () => {
    await db.$executeRaw`UPDATE nodes SET embedding_pending_at = now(), embedding_work_token = gen_random_uuid() WHERE id = ${plain.ids.ledger!}`;
    const [before] = (await nodeCols()).filter((r) => r.id === plain.ids.ledger);
    await purgeRawChatVectors(db, { apply: true });
    expect((await nodeCols()).filter((r) => r.id === plain.ids.ledger)[0]).toEqual(before);
  });

  it('predicate parity: its candidates are exactly the vector-bearing nodes isRawChatNode names', async () => {
    const seen: string[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await listPurgeCandidates(db, { after, batch: 3 });
      if (page.length === 0) break;
      seen.push(...page);
      after = page[page.length - 1]!;
    }
    const nodes = await db.node.findMany({ where: { id: { in: allIds() } } });
    const expected = nodes.filter((n) => isRawChatNode(n)).map((n) => n.id).sort();
    expect([...seen].sort()).toEqual(expected);
  });

  it('a node moved out of the raw shape between listing and lock is not deleted', async () => {
    const listed = await listPurgeCandidates(db, { after: null, batch: 100 });
    expect(listed).toContain(plain.ids.recTurn!);
    await db.node.update({ where: { id: plain.ids.recTurn! }, data: { loc: 'elsewhere:a1' } });
    const res = await db.$transaction((tx) => purgeBatch(tx, listed, true));
    expect(res.nodesLocked).toBe(5);
    expect(await countRows([plain.ids.recTurn!])).toBe(1);
  });

  it('a second concurrent purge is refused (exit 1) and the first is untouched', async () => {
    const result = await withSweepLock(PURGE_LOCK_NAME, async () => {
      const refused = await purgeRawChatVectors(db, { apply: true }).then(() => null, (e: unknown) => e);
      expect(refused).toBeInstanceOf(PurgeLockHeldError);
      expect(exitCodeFor(refused)).toBe(1);
      return 'held';
    });
    expect(result).toEqual({ ran: true, value: 'held' });
    expect(await countRows(rawIds())).toBe(8);
    expect(exitCodeFor(new Error('x'))).toBe(3);
  });

  it('--limit then --after <cursor> covers every candidate exactly once', async () => {
    const batches: string[] = [];
    let after: string | null = null;
    let totalLocked = 0;
    let totalRows = 0;
    for (let guard = 0; guard < 10; guard++) {
      const r = await purgeRawChatVectors(db, { apply: true, batch: 2, limit: 2, after, onBatch: (cursor) => batches.push(cursor) });
      totalLocked += r.nodesLocked;
      totalRows += r.vectorRowsDeleted;
      if (r.complete) break;
      expect(r.cursor).not.toBeNull();
      after = r.cursor;
    }
    expect(totalLocked).toBe(6);
    expect(totalRows).toBe(8);
    expect(await countRows(rawIds())).toBe(0);
    expect(batches.length).toBeGreaterThanOrEqual(3);
  });

  it('a limit that lands exactly on the last candidate reports complete', async () => {
    const r = await purgeRawChatVectors(db, { apply: true, limit: 6 });
    expect(r).toMatchObject({ nodesLocked: 6, complete: true, cursor: null });
  });
});

describe('#5643 writer fencing', () => {
  const abstractRow = (f: Fx) => ({ nodeId: f.ids.turn!, memoryId: f.memoryId, provider: 'test', model: 'stub', dim: DIM, embedding: Array.from({ length: DIM }, (_, i) => (i === 0 ? 1 : 0)) });
  const tokenOf = async (f: Fx) => (await db.$queryRaw<Array<{ t: string }>>`SELECT embedding_work_token::text AS t FROM nodes WHERE id = ${f.ids.turn!}`)[0]!.t;
  const lockWaiters = async (n: number) => {
    const until = Date.now() + 10_000;
    for (;;) {
      const [{ c }] = await db.$queryRaw<Array<{ c: bigint }>>`
        SELECT count(*) AS c FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`;
      if (c >= BigInt(n)) return;
      if (Date.now() > until) throw new Error(`fewer than ${n} statements waited on a lock`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  /** Holds the raw turn's row lock until `release()`; resolves once the lock is held. */
  const holdLock = async (id: string) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const heldP = new Promise<void>((r) => { held = r; });
    const tx = db.$transaction(async (t) => {
      await t.$queryRaw`SELECT id FROM nodes WHERE id = ${id} FOR NO KEY UPDATE`;
      held();
      await gate;
    }, { timeout: 30_000 });
    await heldP;
    return { release, done: tx };
  };

  it('a stale writer that commits first has its row deleted by the purge, which waits for it', async () => {
    const token = await tokenOf(plain);
    const hold = await holdLock(plain.ids.turn!);
    const writer = upsertAbstractVector(db, abstractRow(plain), token);
    await lockWaiters(1);
    const purge = purgeRawChatVectors(db, { apply: true });
    await lockWaiters(2);
    hold.release();
    await hold.done;
    expect(await writer).toBe(true);
    await purge;
    expect(await countRows([plain.ids.turn!])).toBe(0);
  });

  it('a stale writer that starts before the purge commits but runs after it finds its token gone and writes nothing', async () => {
    const token = await tokenOf(plain);
    const hold = await holdLock(plain.ids.turn!);
    const purge = purgeRawChatVectors(db, { apply: true });
    await lockWaiters(1);
    const writer = upsertAbstractVector(db, abstractRow(plain), token);
    await lockWaiters(2);
    hold.release();
    await hold.done;
    await purge;
    expect(await writer).toBe(false);
    expect(await countRows([plain.ids.turn!])).toBe(0);
  });
});

describe('#5643 a re-embedding does not bring a purged vector back', () => {
  it('every memory-wide path, then the worker, leaves each raw node without a row and never sends one', async () => {
    await purgeRawChatVectors(db, { apply: true });
    const sent: string[] = [];
    const client = {
      provider: 'synthetic', model: 'test', dim: DIM,
      embed: vi.fn(async (inputs: string[]) => { sent.push(...inputs); return inputs.map(() => Array.from({ length: DIM }, (_, i) => (i === 0 ? 1 : 0))); }),
    };
    for (const f of all()) {
      await backfillMemoryEmbeddings(db, f.memoryId);
      await restampFailedEmbeddings(db, f.memoryId);
      await stampMemoryEmbeddingsBatch(db, f.memoryId, { limit: 100 });
    }
    for (const id of allIds()) await embedNode(db, id, undefined, client);
    expect(await countRows(rawIds())).toBe(0);
    expect(sent.some((t) => t.includes('RAWTURN'))).toBe(false);
    // The paths ran for real: something that may stay indexed was sent.
    expect(sent.length).toBeGreaterThan(0);
  });
});

describe('#5643 command line', () => {
  it('a dry run never says a batch was committed (QA P3)', () => {
    expect(resumeNotice(false, 'abc')).not.toMatch(/committed/);
    expect(resumeNotice(true, 'abc')).toMatch(/committed.*--after abc/);
  });

  it('parses both commands and refuses anything else', () => {
    expect(parsePurgeArgs(['census'])).toEqual({ command: 'census' });
    expect(parsePurgeArgs(['census', '--timeout-ms', '90000'])).toEqual({ command: 'census', timeoutMs: 90000 });
    expect(parsePurgeArgs(['purge'])).toEqual({ command: 'purge' });
    expect(parsePurgeArgs(['purge', '--apply', '--batch', '10', '--limit', '5', '--after', 'abc_1', '--timeout-ms', '1000']))
      .toEqual({ command: 'purge', apply: true, batch: 10, limit: 5, after: 'abc_1', timeoutMs: 1000 });
    for (const bad of [[], ['nope'], ['census', '--apply'], ['purge', '--batch', '0'], ['purge', '--batch'], ['purge', '--after', 'a b'], ['purge', '--wat'], ['purge', '--limit', '1.5']]) {
      expect(() => parsePurgeArgs(bad), JSON.stringify(bad)).toThrow(PurgeUsageError);
    }
    expect(exitCodeFor(new PurgeUsageError('bad'))).toBe(2);
  });
});

describe('#5740 --after refuses an option where the cursor belongs', () => {
  it('a dash-prefixed --after value is a usage error (exit 2), a real node id still parses', () => {
    for (const bad of [['purge', '--after', '--apply'], ['purge', '--apply', '--after', '--batch', '5'], ['purge', '--apply', '--after', '--apply'], ['purge', '--after', '-x'], ['purge', '--after'], ['purge', '--after', ''], ['purge', '--after', 'a/b']]) {
      let thrown: unknown;
      try { parsePurgeArgs(bad); } catch (e) { thrown = e; }
      expect(thrown, JSON.stringify(bad)).toBeInstanceOf(PurgeUsageError);
      expect(exitCodeFor(thrown), JSON.stringify(bad)).toBe(2);
    }
    const id = '01a2312186a5741bac0226f48987f5cd';
    expect(parsePurgeArgs(['purge', '--apply', '--after', id])).toEqual({ command: 'purge', apply: true, after: id });
    // A dash anywhere but first stays a cursor (the accepted id shapes are unchanged).
    expect(parsePurgeArgs(['purge', '--after', 'a-b_c'])).toEqual({ command: 'purge', after: 'a-b_c' });
  });
});
