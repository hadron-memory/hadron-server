import { GraphQLError } from 'graphql';
import type { Context } from '../../core/api/graphql/schema/resolvers.helpers.js';

/** #3818 V24/V25: use the session read predicate, never possession of an old session id, for successor disclosure. */
async function readableSession(ctx: Context, id: string) {
  // Lazy import keeps auth's shared binding gate independent of resolver-module initialization.
  const { sessionScopeFilter } = await import('../api/graphql/schema/resolvers.helpers.session.js');
  return ctx.db.session.findFirst({
    where: { AND: [{ id }, await sessionScopeFilter(ctx)] },
    select: { id: true, startedAt: true },
  });
}

/** #3818 V25 (hrn:node:hadronmemory.com:specs:cor:dmo:070:05): the immediate successor is read-gated historical evidence. */
export async function readableSupersedingSessionId(
  parent: { id: string }, _: unknown, ctx: Context,
): Promise<string | null> {
  const old = await ctx.db.session.findUnique({ where: { id: parent.id }, select: { supersededBySessionId: true } });
  if (!old?.supersededBySessionId) return null;
  return (await readableSession(ctx, old.supersededBySessionId))?.id ?? null;
}

/**
 * #3818 V24 (hrn:node:hadronmemory.com:specs:cor:agt:020:03): the typed refusal an eligible execution principal owes for a
 * superseded session, BUILT but not thrown (null when none is owed), so a caller that must decide first can capture it.
 * Current-open details have their own read gate.
 */
export async function supersededRefusalOf(
  ctx: Context, sessionId: string,
  owns?: (row: { appId: string | null; userId: string | null; launchOperationId: string | null }) => boolean,
): Promise<GraphQLError | null> {
  // #3818 review P2: classify an execution binding only for its accepted principal shapes, never a credential failure.
  if (!(ctx.appId && !ctx.userId) && !(ctx.userId && !ctx.impersonation)) return null;
  // V66: V24 names the worker's current open session, independently of V25's immediate successor.
  const old = await ctx.db.session.findUnique({
    where: { id: sessionId },
    select: { endedAt: true, endReason: true, workerId: true, appId: true, userId: true, launchOperationId: true },
  });
  if (!old?.endedAt || old.endReason !== 'superseded') return null;
  // `owns`: ownership judged on the SAME row read as the lifecycle state, so a session that changed hands and ended
  // between two reads cannot be classified from a stale owner. A session the caller does not own owes it nothing.
  if (owns && !owns(old)) return null;
  const current = old.workerId ? await ctx.db.session.findFirst({
    where: { workerId: old.workerId, endedAt: null, deletedAt: null },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], select: { id: true },
  }) : null;
  const readable = current ? await readableSession(ctx, current.id) : null;
  return new GraphQLError('Session superseded.', { extensions: {
    code: 'SESSION_SUPERSEDED',
    ...(readable ? { sessionId: readable.id, startedAt: readable.startedAt.toISOString() } : {}),
  } });
}

/** #3818 V24: refuse an eligible execution principal whose session was superseded (see {@link supersededRefusalOf}). */
export async function refuseSupersededSession(
  ctx: Context, sessionId: string, owns?: Parameters<typeof supersededRefusalOf>[2],
): Promise<void> {
  const refusal = await supersededRefusalOf(ctx, sessionId, owns);
  if (refusal) throw refusal;
}

/** Only this typed refusal may bypass generic transport-fault handling. */
export function isSessionSupersededError(error: unknown): error is GraphQLError {
  return error instanceof GraphQLError && error.extensions?.code === 'SESSION_SUPERSEDED';
}

export function sessionSupersededEnvelope(error: GraphQLError) {
  const { sessionId, startedAt } = error.extensions;
  return { code: 'SESSION_SUPERSEDED' as const, message: 'Session superseded.',
    ...(typeof sessionId === 'string' && typeof startedAt === 'string' ? { sessionId, startedAt } : {}) };
}

export function respondSessionSuperseded(res: import('express').Response, error: unknown): boolean {
  if (!isSessionSupersededError(error)) return false;
  if (res.headersSent) return false; // Let Express's final handler delegate/close a response already started.
  const { message, ...details } = sessionSupersededEnvelope(error);
  res.status(409).json({ error: message, ...details });
  return true;
}
