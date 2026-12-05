/**
 * The two Git-mirror mutations: `syncMemory` (pull the mirror into the memory) and `pushMemoryToGit`.
 *
 * Moved verbatim out of `core`'s `memoryMutations` (resolvers.mutation.memory.ts) (#6153): the mirror is the
 * `tools/gh` folder's, and the memory layer imports nothing from the folders above it. The composed `Mutation` map
 * spreads this map; the fields, their gates and their answers are unchanged.
 */
import { type Context, MEMORY_INCLUDE, concealUnreadableDenial, requireCallerIdentity, requireMemoryManageAccess } from '../../../../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { GraphQLError } from 'graphql';
import { SYNC_NOT_ATTEMPTED, syncNotAttemptedMessage } from '../../../integrations/github/syncNotAttempted.js';
import { ownerLimitCaller } from '../../../../../modules/auth/lib/ownerLimits/nodes.js';
import { recordNodeUsage } from '../../../../../modules/analytics/lib/usageRecorder.js';
import { resolveMemoryRef } from '../../../../../modules/core/lib/entityRef/memoryRef.js';
import { syncGraphFromGithub } from '../../../integrations/github/syncGraphFromGithub.js';

export const gitMirrorMutations = {
    syncMemory: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      requireCallerIdentity(ctx);
      // #1381: resolve (typed miss, URN accepted) and conceal as updateMemory does.
      const { id } = await resolveMemoryRef(ctx.db, ref);
      const memory = await ctx.db.memory.findUniqueOrThrow({
        where: { id },
        include: { organization: true },
      });
      await concealUnreadableDenial(ctx, id, ref, () => requireMemoryManageAccess(ctx, memory, 'CONTRIBUTOR'));

      const result = await syncGraphFromGithub(memory, { ownerLimitCaller: ownerLimitCaller(ctx) });
      if (result.notAttemptedReason) {
        throw new GraphQLError(syncNotAttemptedMessage(result.notAttemptedReason), {
          extensions: { code: SYNC_NOT_ATTEMPTED, reason: result.notAttemptedReason },
        });
      }
      // `fault` is judged on its own: an exception with an empty message must not read as success.
      if (result.fault) throw new Error(result.error ?? 'sync fault');
      if (result.error) {
        // #5015 — the owner-limit refusal in this caller's own form, extensions included (the stored record keeps the no-number form).
        if (result.ownerLimitError) throw result.ownerLimitError;
        if (result.errorCode) throw new GraphQLError(result.error, { extensions: { code: result.errorCode } });
        // #1789: the text is the stored `Memory.syncError` the caller can already read, so it keeps its text; it needs a code
        // of its own to be a typed refusal rather than a fault.
        throw new GraphQLError(result.error, { extensions: { code: 'SYNC_FAILED' } });
      }

      // #1061 — one write per node the sync actually wrote. This mutation and
      // the `hadron_sync_graph` MCP tool are the two sync entry points with a
      // principal to attribute to; the webhook and the startup batch loop
      // deliberately drop `writtenNodes`, because an unattended sync is nobody's
      // usage (PR #1062 review — Copilot).
      recordNodeUsage(ctx.db, 'write', result.writtenNodes ?? [], ctx);

      return ctx.db.memory.findUniqueOrThrow({ where: { id }, include: MEMORY_INCLUDE });
    },

    pushMemoryToGit: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      requireCallerIdentity(ctx);
      // #1381: resolve (typed miss, URN accepted) and conceal as updateMemory does.
      const { id } = await resolveMemoryRef(ctx.db, ref);
      const memory = await ctx.db.memory.findUniqueOrThrow({ where: { id } });
      await concealUnreadableDenial(ctx, id, ref, () => requireMemoryManageAccess(ctx, memory));

      const { pushMemoryToGit: push } = await import('../../../integrations/github/pushMemoryToGit.js');
      const result = await push(id);
      if (result.errorCode) throw new GraphQLError(result.error ?? result.errorCode, { extensions: { code: result.errorCode } });
      if (result.error) throw new Error(result.error);
      return true;
    },
};
