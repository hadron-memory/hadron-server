// #5532 (Part D of #5531) — what a worker's own open session can do after a context reset keeps it open:
//   1a  sessionBootPrompt   read the boot prompt a bind would serve now (cor:agt:040:10, "what would be served");
//       it records nothing (1b, recording the read as served, is held for a ruling and is not built here);
//   2   registerSessionCheckpoint / takeSessionCheckpoint   a checkpoint is handed over once (cor:agt:050:27 part 3).
// Every one is judged on the caller's own session first (the gate createResumeClaim uses), so another worker's session,
// an ended session and an unbound caller get today's refusals and learn nothing about the pointer or the node.
import { GraphQLError } from 'graphql';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { ownSessionForClaim, sessionEndedForClaim } from '../../../../platform/api/graphql/schema/resolvers.mutation.session.js';
import { previewServedBootPrompt } from '../../../../platform/lib/bootPrompt/serve.js';
import { workerServeTarget } from '../../../../platform/api/graphql/schema/resolvers.worker.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';

/** The caller's own OPEN worker session, with its worker's serving facts. Refuses before anything else is read. */
async function ownOpenWorkerSession(ctx: Context, sessionId: string) {
  const own = await ownSessionForClaim(ctx, sessionId);
  if (own.endedAt) throw sessionEndedForClaim(sessionId);
  const worker = await ctx.db.worker.findUnique({
    where: { id: own.workerId },
    select: { id: true, appId: true, agentId: true, memoryId: true },
  });
  if (!worker) throw new GraphQLError('Session not found', { extensions: { code: 'BAD_USER_INPUT' } });
  return { own, worker };
}

type Db = Pick<Context['db'], '$queryRaw' | 'session'>;

/** The guarded write of register: only while the session is open. Returns whether a row changed. */
export async function writeSessionCheckpointRegistration(db: Db, sessionId: string, checkpointNodeId: string | null): Promise<boolean> {
  const n = await db.session.updateMany({ where: { id: sessionId, endedAt: null }, data: { pendingCheckpointNodeId: checkpointNodeId } });
  return n.count > 0;
}

/**
 * The guarded take, ONE statement: it reads the pending id, clears it and resolves the node it names, so a failure can
 * never leave the once-only hand-over spent with nothing returned (#5532 blind P2-2). The row lock the SELECT takes
 * (FOR UPDATE) serializes two takers, and the predicate is re-judged after the wait, so the second finds nothing
 * pending. Only while the session is open. The node is named only if it is still live and still in the worker's own
 * working memory (`workerMemoryId`); otherwise the hand-over is spent and `loc` and `memoryUrn` are null.
 * Returns null when nothing was pending.
 */
export async function takePendingSessionCheckpoint(
  db: Db,
  sessionId: string,
  workerMemoryId: string | null,
): Promise<{ nodeId: string; loc: string | null; memoryUrn: string | null } | null> {
  const rows = await db.$queryRaw<Array<{ taken: string; loc: string | null; urn: string | null }>>`
    WITH pending AS (
      SELECT id, pending_checkpoint_node_id AS taken FROM sessions
      WHERE id = ${sessionId} AND ended_at IS NULL AND pending_checkpoint_node_id IS NOT NULL
      FOR UPDATE
    ), cleared AS (
      UPDATE sessions s SET pending_checkpoint_node_id = NULL, checkpoint_taken_at = CURRENT_TIMESTAMP
      FROM pending WHERE s.id = pending.id
      RETURNING pending.taken AS taken
    )
    SELECT cleared.taken AS taken, n.loc AS loc, m.urn AS urn
    FROM cleared
    LEFT JOIN nodes n ON n.id = cleared.taken AND n.deleted_at IS NULL AND n.memory_id = ${workerMemoryId}
    LEFT JOIN memories m ON m.id = n.memory_id`;
  const r = rows[0];
  return r ? { nodeId: r.taken, loc: r.loc, memoryUrn: r.urn } : null;
}

export const sessionRecoveryQueries = {
  /** 1a: the same resolver and refusals a bind uses, through the one seam; writes nothing. */
  sessionBootPrompt: async (_: unknown, { sessionId }: { sessionId: string }, ctx: Context) => {
    const { worker } = await ownOpenWorkerSession(ctx, sessionId);
    const agent = await ctx.db.agent.findUnique({ where: { id: worker.agentId }, select: { name: true } });
    return previewServedBootPrompt(ctx.db, workerServeTarget(worker, agent?.name ?? ''));
  },
};

export const sessionRecoveryMutations = {
  /**
   * Register the checkpoint a reset wrote (or, with null, that this reset wrote none: any earlier one that was never
   * taken is cleared, so only the most recent reset counts). The node must be a live node of the worker's own
   * working memory. Written only while the session is open.
   */
  registerSessionCheckpoint: async (
    _: unknown,
    { sessionId, checkpointNodeId }: { sessionId: string; checkpointNodeId?: string | null },
    ctx: Context,
  ) => {
    const { worker } = await ownOpenWorkerSession(ctx, sessionId);
    if (checkpointNodeId != null) {
      const node = await ctx.db.node.findFirst({ where: { id: checkpointNodeId, deletedAt: null }, select: { memoryId: true } });
      if (!node || !worker.memoryId || node.memoryId !== worker.memoryId) {
        throw new GraphQLError("The checkpoint is a live node in the worker's own working memory.", { extensions: { code: 'BAD_USER_INPUT' } });
      }
    }
    if (!(await writeSessionCheckpointRegistration(ctx.db, sessionId, checkpointNodeId ?? null))) throw sessionEndedForClaim(sessionId);
    return true;
  },

  /**
   * Hand the registered checkpoint over, once. One statement both reads the pending id and clears it (the row lock the
   * UPDATE takes serializes two takers: the second finds nothing pending). The node is only named, never read or changed.
   */
  takeSessionCheckpoint: async (_: unknown, { sessionId }: { sessionId: string }, ctx: Context): Promise<string | null> => {
    const { worker } = await ownOpenWorkerSession(ctx, sessionId);
    const taken = await takePendingSessionCheckpoint(ctx.db, sessionId, worker.memoryId ?? null);
    return taken?.loc && taken.memoryUrn ? emitNodeUrnV2(taken.memoryUrn, taken.loc) : null;
  },
};
