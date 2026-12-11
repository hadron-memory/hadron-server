/**
 * `Query.installMemory` (#6153: moved up from core's `resolvers.query.memory.ts`, text unchanged). It resolves an
 * (App, Agent) pair, which is `platform`'s, to the App's install memory; the record gate it applies is `core`'s
 * `canReadMemoryRecord`.
 */
import { type Context, canReadMemoryRecord, MEMORY_INCLUDE } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { findInstallMemory, resolveInstallTarget } from './installMemory.js';
import { refNamesNothing } from '../../../../../shared/lib/entityRef/refNamesNothing.js';

export const installMemoryQueries = {
    // #2044 (cor:agt:040:06): the App's install memory for an Agent. Creates nothing; a
    // customisation that does not exist and one the record gate does not open are the same null.
    installMemory: async (_: unknown, args: { appRef: string; agentRef: string }, ctx: Context) => {
      let target: { appId: string; agentId: string };
      try {
        target = await resolveInstallTarget(ctx.db, { appRef: args.appRef, agentRef: args.agentRef });
      } catch (e) {
        // #2044/#4893: a name-resolution failure on either arm — typed miss, malformed or
        // ambiguous ref — is the same null; a database fault propagates.
        if (refNamesNothing(e, { ambiguousNamesNothing: true })) return null;
        throw e;
      }
      const row = await findInstallMemory(ctx.db, target.appId, target.agentId);
      if (!row) return null;
      const memory = await ctx.db.memory.findUnique({ where: { id: row.id }, include: MEMORY_INCLUDE });
      if (!memory || memory.deletedAt) return null;
      return (await canReadMemoryRecord(ctx, memory)) ? memory : null;
    },
};
