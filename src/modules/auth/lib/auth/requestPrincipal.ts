import { currentActorAmbiguity } from '../../../../shared/lib/requestActor.js';
import { isRunPrincipal } from './runPrincipal.js';
import type { AuthRequest } from './authRequest.js';

/** Principal refusals shared by direct-user reads and instructed acts (#2448, #3307). */
export function isRefusedPrincipal(ctx: AuthRequest): boolean {
  return !ctx.userId || !!ctx.impersonation || isRunPrincipal(ctx)
    || currentActorAmbiguity() !== null || !!ctx.sessionBindingRefused;
}
