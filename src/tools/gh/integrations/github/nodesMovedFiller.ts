/**
 * `tools/gh`'s filler of `core`'s effect slot `nodesMoved` (`src/modules/core/needs.ts`, #6153): a committed move is
 * mirrored into the affected repositories by {@link mirrorNodeMoveToGit}, exactly as `core`'s `moveNode` called it
 * before. A file of its own, apart from `mirrorNodeMove.ts`, so a test that replaces that module with `vi.mock` still
 * replaces the function this filler calls.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { NodesMoved } from '../../../../modules/core/needs.js';
import { mirrorNodeMoveToGit } from './mirrorNodeMove.js';

/** Mirror a committed move. Never rejects (`mirrorNodeMoveToGit` catches its own failures). */
export function mirrorMovedNodes(db: PrismaClient, move: NodesMoved): Promise<void> {
  return mirrorNodeMoveToGit(db, {
    srcMemoryId: move.fromMemoryId,
    destMemoryId: move.toMemoryId,
    moved: move.moved,
    clientId: move.clientId,
  });
}
