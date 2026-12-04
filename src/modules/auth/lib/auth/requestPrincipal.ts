import { currentActorAmbiguity } from '../../../platform/lib/requestActor.js';
import { isRunPrincipal } from '../../../platform/lib/auth/runPrincipal.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';

/** Principal refusals shared by direct-user reads and instructed acts (#2448, #3307). */
export function isRefusedPrincipal(ctx: Context): boolean {
  return !ctx.userId || !!ctx.impersonation || isRunPrincipal(ctx)
    || currentActorAmbiguity() !== null || !!ctx.sessionBindingRefused;
}
