/**
 * The platform's own embedding service embedded a node's text: the moment `core` announces to the modules above (#6153).
 *
 * The embedding job (`jobs/embedNodes.ts`) calls {@link embeddingSpent} where it called `billing`'s usage record
 * directly before. What is announced is `core`'s effect slot `embeddingSpent` (`../../needs.ts`, where the filler's
 * contract is); `billing` fills it with the usage unit of the spend. With no filler nothing is recorded.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { coreNeeds, type EmbeddingSpend } from '../../needs.js';

/** Announce one node's embedding spend and wait for the filler. Adds no error handling of its own. */
export async function embeddingSpent(db: PrismaClient, spend: EmbeddingSpend): Promise<void> {
  await coreNeeds.use('embeddingSpent')(db, spend);
}
