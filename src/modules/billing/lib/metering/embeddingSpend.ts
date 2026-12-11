/**
 * `billing`'s filler of `core`'s effect slot `embeddingSpent` (`src/modules/core/needs.ts`, #6153): one usage unit of
 * the platform's own embedding service for a node, recorded by {@link recordLlmUsage} exactly as `core`'s embedding job
 * recorded it before. A file of its own, apart from `index.ts`, so a test that replaces that module with `vi.mock` still
 * replaces the function this filler calls.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { EmbeddingSpend } from '../../../core/needs.js';
import { recordLlmUsage } from './index.js';

/** Record one node's embedding spend. Resolves whatever happens: an internal failure logs and answers null. */
export function recordEmbeddingSpend(db: PrismaClient, spend: EmbeddingSpend): ReturnType<typeof recordLlmUsage> {
  // Embedding infra is host-configured (EMBEDDING_* env) ⇒ platform key.
  return recordLlmUsage(db, {
    type: 'embedding',
    nodeLoc: spend.nodeLoc,
    nodeId: spend.nodeId,
    memoryId: spend.memoryId, // #796
    // #5020: the attribution is unchanged (the memory's organization, none for a memory a person owns) until
    // section 13 item 3 is ruled; an embedding is never debited whoever it names (NEVER_DEBITED_TYPES).
    billableAccount: spend.organizationId ? { organizationId: spend.organizationId } : null,
    provider: spend.provider,
    model: spend.model,
    tokensIn: spend.tokensIn,
    tokensOut: 0,
    keyOwnerType: 'HADRON_SERVER',
  });
}
