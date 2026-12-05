/**
 * #5643 (S1 of #2344) — the OPERATOR tool that counts and removes vectors stored for raw chat turns before the #1282 guard landed
 * (D-2026-08-07-006: raw chat is not vector-indexed). Plan: hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-2344-raw-chat-vector-cleanup.
 *
 *   pnpm tsx src/jobs/purgeRawChatVectors.ts census [--timeout-ms N]
 *   pnpm tsx src/jobs/purgeRawChatVectors.ts purge [--apply] [--batch N] [--limit N] [--after <node id>] [--timeout-ms N]
 *
 * Hand-run: never scheduled, never part of a migration, no GraphQL / MCP / CLI / portal surface. Running it against production
 * needs its own recorded grant per run (S2 the measure, S3 the cleanup); this file's merge permits neither.
 *
 * WHAT IS RAW: the landed guard's own predicate, `NOT embeddingEligibleSql('n')` (`src/modules/core/services/embedding/rawChat.ts`), never a second
 * definition, so the tool and the guard cannot drift. It reads node type and loc only, which stay plaintext on an encrypted memory
 * (`cor:sec:040:03`): the tool loads no key and never reads `content`, `abstract`, `data`, `name` or the vector.
 *
 * census  one READ ONLY transaction, aggregate counts only, printed as one JSON object. No id, loc, name, URN, memory or text.
 * purge   DRY RUN BY DEFAULT. Bounded batches, one transaction each: lock the listed nodes (`FOR NO KEY UPDATE`, id order, the lock
 *         the vector writers take) judging the predicate again under the lock, delete their vector rows, and clear the six embedding
 *         markers (including the work token, which fences a stale writer). Raw SQL naming only those columns, so `updated_at`,
 *         `rev_seq` and the revision hash are untouched. One runner at a time (a session advisory lock). Idempotent and resumable.
 *
 * Exit codes: 0 ok, 1 refused (another purge holds the lock), 2 usage, 3 any other failure (connect, statement).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Prisma, type PrismaClient } from '../../../generated/prisma/index.js';
import { isProcessEntry } from '../../../shared/jobs/isProcessEntry.js';
import { withSweepLock } from '../../../shared/lib/sweepLock.js';
import { NODE_TYPES } from '../../core/lib/nodeTypes.js';
import { embeddingEligibleSql, RAW_CHAT_TURN_LOC_PATTERN } from '../../core/services/embedding/rawChat.js';

export const DEFAULT_STATEMENT_TIMEOUT_MS = 60_000;
export const DEFAULT_BATCH = 500;
/** The single-runner lock name (a source constant, never input). */
export const PURGE_LOCK_NAME = 'purge-raw-chat-vectors-5643';
/** R4 (Holger, 2026-11-30): in the by-class breakdown only, a count below this is shown as "<5". */
export const SMALL_CELL = 5;
/**
 * The transaction budget is the sum of what its statements may each wait: `statement_timeout` bounds ONE statement (a lock wait counts
 * toward it), so a contended batch of four statements may legitimately take four times it. A shorter transaction timeout would kill it
 * with a generic transaction-timeout error (rolled back, safe, but misleading) before the statement limit says what happened.
 */
const STATEMENTS_PER_BATCH = 4;
const STATEMENTS_PER_CENSUS = 10;
const MEMORY_CLASSES = ['app', 'system', 'knowledge', 'group', 'personal', 'private'] as const;

export class PurgeLockHeldError extends Error {
  constructor() {
    super('Another purge holds the lock (or the lock session could not be opened): refusing to run.');
    this.name = 'PurgeLockHeldError';
  }
}
export class PurgeUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PurgeUsageError';
  }
}
export function exitCodeFor(error: unknown): 1 | 2 | 3 {
  if (error instanceof PurgeLockHeldError) return 1;
  if (error instanceof PurgeUsageError) return 2;
  return 3;
}

// ── The command line ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface PurgeArgs {
  command: 'census' | 'purge';
  apply?: boolean;
  batch?: number;
  limit?: number;
  after?: string;
  timeoutMs?: number;
}

/** Strict: an unknown or malformed flag throws, so a typo never silently drops a bound the operator set. */
export function parsePurgeArgs(argv: readonly string[]): PurgeArgs {
  const [command, ...rest] = argv;
  if (command !== 'census' && command !== 'purge') throw new PurgeUsageError('The first argument must be census or purge.');
  const out: PurgeArgs = { command };
  const positive = (flag: string, raw: string | undefined): number => {
    if (raw === undefined || !/^[1-9][0-9]{0,8}$/.test(raw)) throw new PurgeUsageError(`${flag} needs a plain positive integer (got ${JSON.stringify(raw)}).`);
    return Number(raw);
  };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    if (flag === '--timeout-ms') out.timeoutMs = positive(flag, rest[++i]);
    else if (command === 'purge' && flag === '--apply') out.apply = true;
    else if (command === 'purge' && flag === '--batch') out.batch = positive(flag, rest[++i]);
    else if (command === 'purge' && flag === '--limit') out.limit = positive(flag, rest[++i]);
    else if (command === 'purge' && flag === '--after') {
      const raw = rest[++i];
      // #5740: a leading dash is the next option, never a cursor these tools print, so `--after --apply` is refused, not read as id '--apply'.
      if (!raw || !/^[0-9A-Za-z_][0-9A-Za-z_-]*$/.test(raw)) throw new PurgeUsageError(`--after needs a node id (got ${JSON.stringify(raw)}).`);
      out.after = raw;
    } else throw new PurgeUsageError(`Unknown argument ${JSON.stringify(flag)} for ${command}.`);
  }
  return out;
}

// ── What this build is ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const here = dirname(fileURLToPath(import.meta.url));
/**
 * The commit the tool runs from and the git blob id of the predicate file it runs (S3 stops if the blob changed since the measure).
 * The blob id is computed from the file's own bytes (git's `blob <length>\0<bytes>` SHA-1), so it exists wherever the file does:
 * it is never "unknown", and two runs can never "match" on a missing value. The commit needs git and may read "unknown".
 */
export function toolIdentity(): { toolCommit: string; rawChatBlob: string } {
  let toolCommit = 'unknown';
  try {
    toolCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown';
  } catch { /* no git here: the commit is simply not known */ }
  const bytes = readFileSync(resolve(here, '../../core/services/embedding/rawChat.ts'));
  const rawChatBlob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return { toolCommit, rawChatBlob };
}

/** What the operator's terminal says after a batch: a dry run commits nothing, so it never says so. */
export function resumeNotice(apply: boolean, cursor: string): string {
  return apply ? `batch committed: resume with --after ${cursor}` : `batch walked (dry run, nothing written): continue with --after ${cursor}`;
}

// ── census ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type ClassCell = number | '<5';
export interface RawChatCensus {
  rawNodesWithVectors: { live: number; softDeleted: number };
  rawVectorRows: { abstract: number; chunk: number };
  rawChunkRowsWithText: { encryptedMemory: number; plaintextMemory: number };
  rawNodesWithVectorsByMemoryClass: Record<(typeof MEMORY_CLASSES)[number], ClassCell>;
  memoriesAffected: number;
  rawNodesStillStamped: number;
  preservedUnderMessages: number;
  otherTypesAtMessagesAtom: Record<string, number>;
  toolCommit: string;
  rawChatBlob: string;
}

/**
 * `node_type` is a free string (any App may write its own), so a type outside the platform's vocabulary can carry user-authored
 * text and is never printed: the census names the platform types below (the vocabulary minus the three the predicate treats
 * as raw or as a summary) and folds every other type into one `other` bucket. A non-zero count anywhere still stops S3.
 */
export const OTHER_TYPES_BUCKET = 'other';
/**
 * The three types the census does not count in the "other types" bucket: two the predicate can treat as raw (`chat-message`, `record`)
 * and the summary type. This is the census's own list for that bucket, NOT the guard's eligibility rule (`rawChat.ts`, where `abstract`
 * stays eligible and `record` is raw only at a turn loc): neither is derived from the other. Both uses below read this one constant.
 */
export const CENSUS_EXCLUDED_TYPES: readonly string[] = ['chat-message', 'record', 'abstract'];
export const NAMED_OTHER_TYPES: readonly string[] = NODE_TYPES.filter((t) => !CENSUS_EXCLUDED_TYPES.includes(t));

const num = (v: bigint | number | null | undefined): number => Number(v ?? 0);

/**
 * Read-only, aggregate-only. It reads `nodes.id/node_type/loc/deleted_at/memory_id/embedding_work_token`, `memories.class/is_encrypted`
 * and, from `node_embeddings`, only `node_id`, `kind` and whether `chunk_text` is null.
 */
export async function censusRawChatVectors(db: PrismaClient, opts: { timeoutMs?: number } = {}): Promise<RawChatCensus> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  const raw = Prisma.sql`NOT ${embeddingEligibleSql('n')}`;
  const kept = embeddingEligibleSql('n');
  const hasVector = Prisma.sql`EXISTS (SELECT 1 FROM node_embeddings e WHERE e.node_id = n.id)`;
  const body = await db.$transaction(async (tx) => {
    // Deliberate redundancy: every statement below is a SELECT, so the transaction cannot write anyway. READ ONLY plus the check
    // that follows make that a property the database enforces and this tool verifies, not one a later edit could quietly lose.
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
    const [{ transaction_read_only }] = await tx.$queryRawUnsafe<Array<{ transaction_read_only: string }>>('SHOW transaction_read_only');
    if (transaction_read_only !== 'on') throw new Error('The census transaction is not read only: refusing to run.');

    const byClass = await tx.$queryRaw<Array<{ cls: string; live: bigint; soft: bigint }>>(Prisma.sql`
      SELECT m."class"::text AS cls,
             count(*) FILTER (WHERE n.deleted_at IS NULL) AS live, count(*) FILTER (WHERE n.deleted_at IS NOT NULL) AS soft
      FROM nodes n JOIN memories m ON m.id = n.memory_id
      WHERE ${raw} AND ${hasVector} GROUP BY m."class"`);
    const [memories] = await tx.$queryRaw<Array<{ c: bigint }>>(Prisma.sql`
      SELECT count(DISTINCT n.memory_id) AS c FROM nodes n WHERE ${raw} AND ${hasVector}`);
    const kinds = await tx.$queryRaw<Array<{ kind: string; c: bigint }>>(Prisma.sql`
      SELECT e.kind::text AS kind, count(*) AS c FROM node_embeddings e JOIN nodes n ON n.id = e.node_id WHERE ${raw} GROUP BY e.kind`);
    const withText = await tx.$queryRaw<Array<{ enc: boolean; c: bigint }>>(Prisma.sql`
      SELECT m.is_encrypted AS enc, count(*) AS c
      FROM node_embeddings e JOIN nodes n ON n.id = e.node_id JOIN memories m ON m.id = n.memory_id
      WHERE ${raw} AND e.kind = 'chunk' AND e.chunk_text IS NOT NULL GROUP BY m.is_encrypted`);
    const [stamped] = await tx.$queryRaw<Array<{ c: bigint }>>(Prisma.sql`
      SELECT count(*) AS c FROM nodes n WHERE ${raw} AND n.embedding_work_token IS NOT NULL`);
    const [preserved] = await tx.$queryRaw<Array<{ c: bigint }>>(Prisma.sql`
      SELECT count(*) AS c FROM nodes n WHERE ${kept} AND n.loc ~ ':messages(:|$)' AND ${hasVector}`);
    const others = await tx.$queryRaw<Array<{ t: string; c: bigint }>>(Prisma.sql`
      SELECT CASE WHEN n.node_type = ANY(${NAMED_OTHER_TYPES as unknown as string[]}::text[]) THEN n.node_type ELSE ${OTHER_TYPES_BUCKET} END AS t, count(*) AS c
      FROM nodes n
      WHERE n.loc ~ ${RAW_CHAT_TURN_LOC_PATTERN} AND n.node_type <> ALL(${CENSUS_EXCLUDED_TYPES as unknown as string[]}::text[]) AND ${hasVector}
      GROUP BY 1`);
    return { byClass, memories, kinds, withText, stamped, preserved, others };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: STATEMENTS_PER_CENSUS * timeoutMs + 5_000 });

  const classTotals = new Map(body.byClass.map((r) => [r.cls, num(r.live) + num(r.soft)]));
  const cell = (cls: string): ClassCell => { const n = classTotals.get(cls) ?? 0; return n < SMALL_CELL ? '<5' : n; };
  const kind = (k: string) => num(body.kinds.find((r) => r.kind === k)?.c);
  const text = (enc: boolean) => num(body.withText.find((r) => r.enc === enc)?.c);
  return {
    rawNodesWithVectors: {
      live: body.byClass.reduce((s, r) => s + num(r.live), 0),
      softDeleted: body.byClass.reduce((s, r) => s + num(r.soft), 0),
    },
    rawVectorRows: { abstract: kind('abstract'), chunk: kind('chunk') },
    rawChunkRowsWithText: { encryptedMemory: text(true), plaintextMemory: text(false) },
    rawNodesWithVectorsByMemoryClass: Object.fromEntries(MEMORY_CLASSES.map((c) => [c, cell(c)])) as RawChatCensus['rawNodesWithVectorsByMemoryClass'],
    memoriesAffected: num(body.memories?.c),
    rawNodesStillStamped: num(body.stamped?.c),
    preservedUnderMessages: num(body.preserved?.c),
    otherTypesAtMessagesAtom: Object.fromEntries(body.others.map((r) => [r.t, num(r.c)])),
    ...toolIdentity(),
  };
}

// ── purge ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

type Client = PrismaClient | Prisma.TransactionClient;

/** The next `batch` raw-turn nodes that still have a vector row, lowest id first, after the cursor. Live and soft-deleted alike. */
export async function listPurgeCandidates(client: Client, opts: { after: string | null; batch: number }): Promise<string[]> {
  const rows = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT n.id FROM nodes n
    WHERE NOT ${embeddingEligibleSql('n')}
      AND EXISTS (SELECT 1 FROM node_embeddings e WHERE e.node_id = n.id)
      AND (${opts.after}::text IS NULL OR n.id > ${opts.after})
    ORDER BY n.id LIMIT ${opts.batch}`);
  return rows.map((r) => r.id);
}

/**
 * One batch in the caller's transaction. The predicate is judged AGAIN under the lock, so a node moved or retyped out of the raw
 * shape since it was listed is skipped. Without `apply` it takes no lock and writes nothing, and only counts what an apply would do (so `nodesLocked` there means "would lock").
 */
export async function purgeBatch(
  tx: Prisma.TransactionClient, ids: string[], apply: boolean,
): Promise<{ nodesLocked: number; vectorRowsDeleted: number }> {
  if (ids.length === 0) return { nodesLocked: 0, vectorRowsDeleted: 0 };
  const locked = (await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT n.id FROM nodes n
    WHERE n.id = ANY(${ids}::text[]) AND NOT ${embeddingEligibleSql('n')}
    ORDER BY n.id
    ${apply ? Prisma.sql`FOR NO KEY UPDATE OF n` : Prisma.empty}`)).map((r) => r.id);
  if (locked.length === 0) return { nodesLocked: 0, vectorRowsDeleted: 0 };
  if (!apply) {
    const [rows] = await tx.$queryRaw<Array<{ c: bigint }>>(Prisma.sql`SELECT count(*) AS c FROM node_embeddings WHERE node_id = ANY(${locked}::text[])`);
    return { nodesLocked: locked.length, vectorRowsDeleted: num(rows?.c) };
  }
  const vectorRowsDeleted = await tx.$executeRaw(Prisma.sql`DELETE FROM node_embeddings WHERE node_id = ANY(${locked}::text[])`);
  // The guard's own clearing for a raw node (`clearMarkers` clears every column below except `embedding_truncated_chunks`, which
  // this purge resets as well, as the plan has it): the token null is what fences a stale writer.
  await tx.$executeRaw(Prisma.sql`
    UPDATE nodes SET embedding_truncated_chunks = NULL, embedding_pending_at = NULL, embedding_work_token = NULL,
      embedding_failed_at = NULL, embedding_error = NULL, embedding_attempts = 0
    WHERE id = ANY(${locked}::text[])`);
  return { nodesLocked: locked.length, vectorRowsDeleted };
}

export interface PurgeOptions {
  apply?: boolean;
  batch?: number;
  limit?: number;
  after?: string | null;
  timeoutMs?: number;
  /** After each batch: the cursor to resume from (for the operator's terminal only), what the batch did, and its number. */
  onBatch?: (cursor: string, nodesLocked: number, vectorRowsDeleted: number, batchNo: number) => void;
}
export interface PurgeReport {
  mode: 'dry-run' | 'apply';
  batches: number;
  nodesListed: number;
  nodesLocked: number;
  vectorRowsDeleted: number;
  complete: boolean;
  /** Pass to `--after` to continue; null when the walk is complete. A node id: terminal only, never in a receipt. */
  cursor: string | null;
  toolCommit: string;
  rawChatBlob: string;
}

async function walk(db: PrismaClient, opts: PurgeOptions): Promise<PurgeReport> {
  const apply = opts.apply === true;
  const batch = Math.max(1, Math.floor(opts.batch ?? DEFAULT_BATCH));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  let remaining = Math.max(1, Math.floor(opts.limit ?? Number.MAX_SAFE_INTEGER));
  let after: string | null = opts.after ?? null;
  const report: PurgeReport = { mode: apply ? 'apply' : 'dry-run', batches: 0, nodesListed: 0, nodesLocked: 0, vectorRowsDeleted: 0, complete: true, cursor: null, ...toolIdentity() };
  while (remaining > 0) {
    const step = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
      const ids = await listPurgeCandidates(tx, { after, batch: Math.min(batch, remaining) });
      return { ids, ...(await purgeBatch(tx, ids, apply)) };
    }, { timeout: STATEMENTS_PER_BATCH * timeoutMs + 5_000 });
    if (step.ids.length === 0) return report;
    report.batches += 1;
    report.nodesListed += step.ids.length;
    report.nodesLocked += step.nodesLocked;
    report.vectorRowsDeleted += step.vectorRowsDeleted;
    remaining -= step.ids.length;
    after = step.ids[step.ids.length - 1]!;
    report.cursor = after;
    opts.onBatch?.(after, step.nodesLocked, step.vectorRowsDeleted, report.batches);
  }
  // The budget ended the run: say so unless nothing is left to do.
  if ((await listPurgeCandidates(db, { after, batch: 1 })).length === 0) report.cursor = null;
  else report.complete = false;
  return report;
}

/** One runner at a time: a second concurrent purge (dry run or apply) is refused with `PurgeLockHeldError`. */
export async function purgeRawChatVectors(db: PrismaClient, opts: PurgeOptions = {}): Promise<PurgeReport> {
  const result = await withSweepLock(PURGE_LOCK_NAME, () => walk(db, opts));
  if (!result.ran) throw new PurgeLockHeldError();
  return result.value;
}

// Hand-run entry point (run through tsx; `isProcessEntry` is the shared guard the sibling jobs use, #4348).
if (isProcessEntry(import.meta.url)) {
  const { db: prisma } = await import('../../../shared/integrations/db/client.js');
  const shutdown = async (code: number): Promise<never> => {
    await prisma.$disconnect();
    process.exit(code);
  };
  let args: PurgeArgs;
  try {
    args = parsePurgeArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${(e as Error).message}\nusage: purgeRawChatVectors.ts census [--timeout-ms N]\n       purgeRawChatVectors.ts purge [--apply] [--batch N] [--limit N] [--after <node id>] [--timeout-ms N]\n--limit counts nodes LISTED as candidates per run, not nodes purged.`);
    await shutdown(exitCodeFor(e));
  }
  try {
    if (args!.command === 'census') {
      console.log(JSON.stringify(await censusRawChatVectors(prisma, { timeoutMs: args!.timeoutMs }), null, 2));
    } else {
      const report = await purgeRawChatVectors(prisma, {
        ...args!,
        onBatch: (cursor, locked, rows, n) => {
          console.log(`batch ${n}: locked ${locked}, vectorRows ${args!.apply ? 'deleted' : 'to delete'} ${rows}`);
          console.error(resumeNotice(args!.apply === true, cursor));
        },
      });
      const { cursor, ...totals } = report; // the cursor is a node id: terminal only, never in the printed totals
      console.log(JSON.stringify(totals, null, 2));
      if (args!.apply !== true) console.error('Dry run, nothing written. Re-run with --apply (production needs the recorded grant).');
      if (!report.complete) console.error(`Partial: continue with --after ${cursor}`);
    }
  } catch (e) {
    console.error(e instanceof PurgeLockHeldError || e instanceof PurgeUsageError ? e.message : e);
    await shutdown(exitCodeFor(e));
  }
  await shutdown(0);
}
