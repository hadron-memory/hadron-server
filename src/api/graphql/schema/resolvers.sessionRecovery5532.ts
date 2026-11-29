// #5532 (Part D of #5531) — what a worker's own open session can do after a context reset keeps it open:
//   1a  sessionBootPrompt   read the boot prompt a bind would serve now (cor:agt:040:10, "what would be served");
//       it records nothing (1b, recording the read as served, is held for a ruling and is not built here);
//   2   registerSessionCheckpoint / takeSessionCheckpoint   a checkpoint is handed over once (cor:agt:050:27 part 3).
// Every one is judged on the caller's own session first (the gate createResumeClaim uses), so another worker's session,
// an ended session and an unbound caller get today's refusals and learn nothing about the pointer or the node.
import { GraphQLError } from 'graphql';
import type { Context } from './resolvers.helpers.js';
import { ownSessionForClaim, sessionEndedForClaim } from './resolvers.mutation.session.js';
import { previewServedBootPrompt } from '../../../lib/bootPrompt/serve.js';
import { workerServeTarget } from './resolvers.worker.js';
import { emitNodeUrnV2 } from '../../../lib/urnEmit.js';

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
    const n = await ctx.db.session.updateMany({
      where: { id: sessionId, endedAt: null },
      data: { pendingCheckpointNodeId: checkpointNodeId ?? null },
    });
    if (n.count === 0) throw sessionEndedForClaim(sessionId);
    return true;
  },

  /**
   * Hand the registered checkpoint over, once. One statement both reads the pending id and clears it (the row lock the
   * UPDATE takes serializes two takers: the second finds nothing pending). The node is only named, never read or changed.
   */
  takeSessionCheckpoint: async (_: unknown, { sessionId }: { sessionId: string }, ctx: Context): Promise<string | null> => {
    await ownOpenWorkerSession(ctx, sessionId);
    const rows = await ctx.db.$queryRaw<Array<{ taken: string }>>`
      WITH pending AS (
        SELECT id, pending_checkpoint_node_id AS taken FROM sessions
        WHERE id = ${sessionId} AND ended_at IS NULL AND pending_checkpoint_node_id IS NOT NULL
        FOR UPDATE
      )
      UPDATE sessions s SET pending_checkpoint_node_id = NULL, checkpoint_taken_at = CURRENT_TIMESTAMP
      FROM pending WHERE s.id = pending.id
      RETURNING pending.taken AS taken`;
    const taken = rows[0]?.taken;
    if (!taken) return null;
    const node = await ctx.db.node.findFirst({ where: { id: taken, deletedAt: null }, select: { loc: true, memory: { select: { urn: true } } } });
    return node ? emitNodeUrnV2(node.memory.urn, node.loc) : null;
  },
};
