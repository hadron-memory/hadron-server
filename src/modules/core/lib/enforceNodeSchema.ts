/**
 * Shared node-schema enforcement seam (#725 / #737).
 *
 * A single choke point every GraphQL node-WRITE path routes through, so the
 * "a structured record must satisfy its collection" invariant is enforced
 * uniformly — not re-implemented per resolver. Wraps the pure validator
 * (src/lib/validateNodeAgainstSchema.ts) with the memory-schema fetch + the
 * empty-objectType normalization + the BAD_USER_INPUT mapping.
 *
 * Used by writeNodeCore, mergeNodes, restoreNodeRevision, and mergeMemories.
 * (replaceSubtree used it too until #454 retired that mutation to a no-write
 * refusal.) MCP create/update share validateNodeSchemaOnWrite below and map
 * its transport-neutral violation to their existing tool-error text.
 */
import { GraphQLError } from 'graphql';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { validateNodeAgainstSchema, NodeSchemaViolation } from './validateNodeAgainstSchema.js';
import type { MemorySchema } from './memorySchema.js';

/**
 * An empty/whitespace objectType means "no collection" → null (an ordinary node).
 * `undefined` is PRESERVED (omit-on-update = leave unchanged) — do NOT collapse
 * it to null, or a partial update would clobber the existing objectType.
 */
export function normalizeObjectType(v: string | null | undefined): string | null | undefined {
  if (typeof v === 'string' && v.trim() === '') return null;
  return v;
}

/**
 * #1219 (cor:dmo:060:02, Holger ruling "A" via Vera): an empty/whitespace role
 * means "no role" → null, the same contract objectType has — one spelling of
 * "ungoverned", so a `WHERE role IS NULL` audit (the #1216 backfill class)
 * never skips a node every reader sees as role-less. `undefined` is PRESERVED
 * (omit-on-update = leave unchanged), exactly as normalizeObjectType.
 */
export function normalizeRole(v: string | null | undefined): string | null | undefined {
  if (typeof v === 'string' && v.trim() === '') return null;
  return v;
}

/** DB handle that can read a memory's schema — a PrismaClient or a transaction client. */
type MemorySchemaReader = Pick<PrismaClient, 'memory'>;

/**
 * Fetch the memory's schema and enforce it on a node's RESULTING objectType /
 * properties. No-op for an unschema'd memory or a non-collection node. Throws
 * GraphQLError(BAD_USER_INPUT) on a violation.
 *
 * @param db        PrismaClient or tx client (the schema read is tx-independent).
 * @param memoryId  the node's (target) memory.
 * @param objectType the resulting collection discriminator (input-overrides-else-existing).
 * @param properties the resulting properties.
 */
export async function enforceNodeSchemaOnWrite(
  db: MemorySchemaReader,
  memoryId: string,
  objectType: string | null | undefined,
  properties: unknown,
): Promise<void> {
  try {
    await validateNodeSchemaOnWrite(db, memoryId, objectType, properties);
  } catch (e) {
    if (e instanceof NodeSchemaViolation) {
      throw new GraphQLError(e.message, { extensions: { code: 'BAD_USER_INPUT' } });
    }
    throw e;
  }
}

/** #1186 / cor:dmo:020:05: transport-neutral validation from the caller's
 * locked resulting state. MCP maps NodeSchemaViolation to its existing text. */
export async function validateNodeSchemaOnWrite(
  db: MemorySchemaReader,
  memoryId: string,
  objectType: string | null | undefined,
  properties: unknown,
): Promise<void> {
  const norm = normalizeObjectType(objectType);
  if (norm == null) return;
  const row = await db.memory.findUnique({ where: { id: memoryId }, select: { schema: true } });
  validateNodeAgainstSchema(
    row?.schema as unknown as MemorySchema | null, norm,
    (properties ?? null) as Record<string, unknown> | null,
  );
}
