/**
 * #6153: how a run tool hands a refusal to the model. Only the run tools use it, and it knows the node-size refusal
 * of `core` as well as the owner-limit refusal of `auth`, so it lives with the run tools. Moved verbatim from
 * `auth/lib/ownerLimits/errors.ts`.
 */
import { NodeContentTooLargeError } from '../../../../core/lib/nodeContentLimit.js';
import { OwnerLimitReachedError } from '../../../../auth/lib/ownerLimits/errors.js';

/**
 * #5015 (cor:agt:010:03, issue step 12): a run tool that creates a node hands an owner-limit refusal to the model as the
 * tool's own error and the run goes on. A handler throw is terminal (`TOOL_FAILED`, D-TL-6), so the tools return this
 * result instead of throwing; #5019's node-size refusal is handed over the same way. The fields are the refusal's own, already in the form for the run's caller.
 */
export function createRefusalToolError(err: unknown): { error: Record<string, unknown> } | null {
  if (!(err instanceof OwnerLimitReachedError || err instanceof NodeContentTooLargeError)) return null;
  return { error: { ...err.extensions, message: err.message } };
}
