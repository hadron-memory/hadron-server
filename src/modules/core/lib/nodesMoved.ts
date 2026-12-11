/**
 * Nodes changed address and the move committed: the moment `core` announces to the modules above (#6153).
 *
 * `moveNode` calls {@link announceNodesMoved} where it called the Git mirror of `tools/gh` directly before: after the
 * move's transaction committed, with the request's outer client, without awaiting. What is announced is `core`'s effect
 * slot `nodesMoved` (`../needs.ts`, where the filler's contract is); `tools/gh` fills it with the move's mirror.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { coreNeeds, type NodesMoved } from '../needs.js';

/**
 * Announce a committed move. Returns at once: every filler is called in the order it was provided, synchronously, and
 * its promise is dropped, not awaited. This function adds no error handling of its own (a filler never rejects).
 */
export function announceNodesMoved(db: PrismaClient, move: NodesMoved): void {
  for (const filler of coreNeeds.each('nodesMoved')) void filler(db, move);
}
