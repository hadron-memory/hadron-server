// #3030 (cor:agt:080:35, V19): a worker session never carries its holder's right to manage an Agent.
//
// The doors that manage an Agent judge the PERSON behind the call (`requireAgentAccess(..., 'ADMIN')`). Under a bound
// worker session that person is the worker's holder, so without this guard a worker whose holder manages the Agent
// could edit the Agent's definition. The rule judges the worker instead, and no grant path is specified, so the
// refusal is unconditional. (The boot-prompt write guard this was modelled on is gone: since #5453 Ask 5 a worker
// session writes a boot prompt source and a rule wherever the memory's write gate admits its holder. That ruling is
// about those nodes; the doors here are unchanged.) The worker is read from the request's published actor
// (`boundWorkerId`), which the HTTP session binding, the MCP connection binding and `runAsActor` all fill.
//
// Callers decide it inside the deciding transaction, right after the person gate's re-check, before any row lock or
// existence, revision or name check. It is not a pre-check outside the transaction: a holder demoted while the write
// waits on the authority anchors must still get the person gate's FORBIDDEN, which is how the decision is judged
// against the state it commits on (Beckett, LOCAL P2-2 on #3044).
//
// The one thing decided before the transaction is a target that does not resolve. Under a worker session a missing,
// deleted, malformed or unreadable target answers with this same refusal (`absentAsWorkerRefusal`, BLIND P2 on #3044).
// What the answer reveals is therefore bounded by the holder's READ access: a target on an Agent the holder cannot read
// answers like an absent one, and FORBIDDEN (holder reads but does not manage the Agent) is only seen on a target the
// same worker can already read. Outside a worker session the not-found answer is unchanged.
//
// #6053: a request that NAMED a session whose binding was refused (`ctx.sessionBindingRefused`: ended, hard-expired,
// dormant, someone else's or unknown; `bindSession` publishes no actor for it) is judged as a worker too, never served
// as the holder. Without this, a stale bound worktree whose session had ended still wrote Agent definitions with its
// holder's right. Read from the request context, which both the HTTP header binding and the MCP request projection
// (`mcpRequestSessionContext`) fill; the deciding transaction's context carries it unchanged.

import { GraphQLError } from 'graphql';
import { boundWorkerId } from '../../../../shared/lib/boundWorker.js';

export const AGENT_MANAGEMENT_WORKER_SESSION_REFUSED = 'AGENT_MANAGEMENT_WORKER_SESSION_REFUSED';

export type AgentManagementOp =
  | 'addAgentTickerSubscription'
  | 'removeAgentTickerSubscription'
  | 'createAgentTickerTemplate'
  | 'updateAgentTickerTemplate'
  | 'deleteAgentTickerTemplate'
  | 'setAgentModelGroup'
  | 'deleteAgentModelGroup';

export function agentManagementWorkerSessionError(op: AgentManagementOp): GraphQLError {
  return new GraphQLError(
    `${AGENT_MANAGEMENT_WORKER_SESSION_REFUSED}: a worker session never manages an Agent (${op}); its manager does it as themselves.`,
    { extensions: { code: AGENT_MANAGEMENT_WORKER_SESSION_REFUSED, op } },
  );
}

/** The slice of the request context the guard reads. */
export interface WorkerSessionContext {
  sessionBindingRefused?: unknown;
}

/** Whether this request runs under a bound worker session, or named one whose binding was refused (#6053). */
export function underWorkerSession(ctx: WorkerSessionContext): boolean {
  return boundWorkerId() !== null || ctx.sessionBindingRefused === true;
}

/**
 * #6053 (BLIND F1/F2 on #6071): a request that named a refused session binding is refused FIRST, at the door's entry,
 * before the target lookup, the ADMIN check and any input validation, so every input and every target gets the one
 * answer. Safe outside the deciding transaction: the refusal is unconditional and the flag cannot change during the
 * request. The live-session guard stays inside the transaction (`assertNoWorkerSessionAgentManagement`).
 */
export function refuseRefusedSessionBinding(ctx: WorkerSessionContext, op: AgentManagementOp): void {
  if (ctx.sessionBindingRefused === true) throw agentManagementWorkerSessionError(op);
}

/** Refuse an Agent-management write under a bound worker session or a refused session binding, whatever its holder may do. */
export function assertNoWorkerSessionAgentManagement(ctx: WorkerSessionContext, op: AgentManagementOp): void {
  if (underWorkerSession(ctx)) throw agentManagementWorkerSessionError(op);
}

/**
 * Load a write's target; under a worker session, a target that does not resolve answers with the worker refusal
 * instead of its not-found, so the answer does not depend on whether the row exists. Anything else is rethrown.
 */
export async function absentAsWorkerRefusal<T>(
  ctx: WorkerSessionContext,
  op: AgentManagementOp,
  load: () => Promise<T>,
  isAbsent: (e: unknown) => boolean,
): Promise<T> {
  try {
    return await load();
  } catch (e) {
    if (underWorkerSession(ctx) && isAbsent(e)) throw agentManagementWorkerSessionError(op);
    throw e;
  }
}
