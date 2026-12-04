/**
 * #5094 Acceptance 8: the shipped migration scrubs chunk_text of every encrypted memory's rows, leaves a plaintext memory's
 * rows and every vector alone, and a second run changes nothing. The file is run whole through psql, as migrate deploy would.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { restoreEncryptedChunkTriggers } from './restoreEncryptedChunkTriggers.js';

const run = promisify(execFile);
const FILE = resolve('prisma/migrations/20261129000000_encrypted_chunk_text_not_stored/migration.sql');

async function runFile(): Promise<void> {
  const url = new URL(process.env.DATABASE_URL!);
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(url.hostname);
  await run('psql', ['--no-psqlrc', '-q', '-v', 'ON_ERROR_STOP=1', '-f', FILE], {
    env: { ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432', PGDATABASE: url.pathname.slice(1), PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password) },
    timeout: 30_000,
  });
}

let encMem: string;
let plainMem: string;

async function rowsOf(memoryId: string) {
  return db.$queryRaw<Array<{ id: string; kind: string; chunk_text: string | null; v: string }>>`
    SELECT id, kind, chunk_text, embedding::text AS v FROM node_embeddings WHERE memory_id = ${memoryId} ORDER BY id`;
}

async function seedRows(memoryId: string, tag: string) {
  const nodeId = generateId();
  await db.node.create({ data: { id: nodeId, memoryId, loc: `n-${tag}`, name: tag, content: 'x' } as any });
  for (const [i, kind] of (['chunk', 'chunk', 'abstract'] as const).entries()) {
    await db.$executeRaw`
      INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, char_start, char_end, chunk_text, embedding, created_at)
      VALUES (${generateId()}, ${nodeId}, ${memoryId}, ${kind}::"EmbeddingKind", 'p', 'm', 768, ${kind === 'chunk' ? i : null}, ${kind === 'chunk' ? 0 : null}, ${kind === 'chunk' ? 4 : null},
        ${kind === 'chunk' ? `${tag} passage ${i}` : null}, array_fill(0.5::real, ARRAY[768])::vector, now())`;
  }
}

beforeEach(async () => {
  await cleanDb(db);
  encMem = (await createDbOrgAndGraph(db, { orgName: 'mig-enc', graphName: 'mig/enc' })).graph.id;
  plainMem = (await createDbOrgAndGraph(db, { orgName: 'mig-plain', graphName: 'mig/plain' })).graph.id;
  // The shipped triggers would refuse the seed (which is the point of them): drop the insert one so the table can hold the
  // pre-migration state. The migration under test recreates it.
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS node_embedding_no_text_when_encrypted ON node_embeddings');
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS memory_encrypted_chunk_text ON memories');
  await db.memory.update({ where: { id: encMem }, data: { isEncrypted: true } });
  await seedRows(encMem, 'enc');
  await seedRows(plainMem, 'plain');
});

// The seed drops the shipped triggers; put them back for the next file in this worker's database (the file is idempotent).
afterEach(async () => {
  await restoreEncryptedChunkTriggers(runFile, async () => {
    const rows = await db.$queryRaw<Array<{ tgname: string }>>`
      SELECT tgname FROM pg_trigger WHERE (tgrelid = 'public.node_embeddings'::regclass AND tgname = 'node_embedding_no_text_when_encrypted'
        OR tgrelid = 'public.memories'::regclass AND tgname = 'memory_encrypted_chunk_text') AND NOT tgisinternal`;
    return rows.map(({ tgname }) => tgname);
  });
});

describe('#5094 migration 20261129000000_encrypted_chunk_text_not_stored', () => {
  it('nulls the encrypted memory\'s chunk text, keeps its vectors, leaves the plaintext memory byte-identical, and is idempotent', async () => {
    const encBefore = await rowsOf(encMem);
    const plainBefore = await rowsOf(plainMem);
    expect(encBefore.filter((r) => r.chunk_text !== null)).toHaveLength(2);

    await runFile();
    const encAfter = await rowsOf(encMem);
    expect(encAfter.map((r) => r.chunk_text)).toEqual(encAfter.map(() => null));
    expect(encAfter.map(({ id, v }) => ({ id, v }))).toEqual(encBefore.map(({ id, v }) => ({ id, v })));
    expect(await rowsOf(plainMem)).toEqual(plainBefore);

    await runFile();
    expect(await rowsOf(encMem)).toEqual(encAfter);
    expect(await rowsOf(plainMem)).toEqual(plainBefore);
  });

  it('carries prisma/encrypted-chunk-text-invariants.sql verbatim, so dev/test databases and a migrated one hold the same triggers', () => {
    expect(readFileSync(FILE, 'utf8')).toContain(readFileSync(resolve('prisma/encrypted-chunk-text-invariants.sql'), 'utf8'));
  });

  it('leaves both triggers installed', async () => {
    await runFile();
    const t = await db.$queryRaw<Array<{ tgname: string }>>`
      SELECT tgname FROM pg_trigger WHERE tgname IN ('node_embedding_no_text_when_encrypted', 'memory_encrypted_chunk_text') AND NOT tgisinternal ORDER BY tgname`;
    expect(t.map((r) => r.tgname)).toEqual(['memory_encrypted_chunk_text', 'node_embedding_no_text_when_encrypted']);
  });
});
