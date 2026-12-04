import { GraphQLError } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import type { AuthorityAnchor } from '../../../../auth/lib/auth/authorityAnchors.js';
import { assertAuthorityAnchorsLive, liveReadSnapshotContext } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { requireOwnerOrOrgRole, type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

type AppDeleteRow = { id: string; organizationId: string | null; ownerUserId: string | null; deletedAt: Date | null };

// A list may resolve many rows at once. Allow one preview per request and at
// most two per process, with a bounded wait; expired work never starts later.
const PREVIEW_WAIT_MS = 1_000;
const PREVIEW_LIMIT = 2;
let activePreviews = 0;
const previewWaiters: Array<() => void> = [];
const requestTurns = new WeakMap<Context, Promise<void>>();

export class AppDeletePreviewCapacityError extends Error {}

function previewTimeout(): Error {
  return new AppDeletePreviewCapacityError('App deletion preview timed out waiting for capacity');
}

function acquirePreview(deadline: number): Promise<() => void> {
  if (Date.now() >= deadline) return Promise.reject(previewTimeout());
  const release = () => {
    const next = previewWaiters.shift();
    if (next) next();
    else activePreviews--;
  };
  if (activePreviews < PREVIEW_LIMIT) {
    activePreviews++;
    return Promise.resolve(release);
  }
  return new Promise((resolve, reject) => {
    const grant = () => {
      clearTimeout(timer);
      if (Date.now() >= deadline) { release(); reject(previewTimeout()); }
      else resolve(release);
    };
    const timer = setTimeout(() => {
      const index = previewWaiters.indexOf(grant);
      if (index >= 0) previewWaiters.splice(index, 1);
      reject(previewTimeout());
    }, Math.max(0, deadline - Date.now()));
    previewWaiters.push(grant);
  });
}

/** #5688: deleteApp's initial authorization and deleted-state refusal, shared by the preview. */
export async function requireAppDeleteAccess(ctx: Context, app: AppDeleteRow): Promise<void> {
  await requireOwnerOrOrgRole(ctx, app, 'ADMIN');
  if (app.deletedAt) throw new GraphQLError('This App is deleted.', { extensions: { code: 'APP_DELETED', appId: app.id } });
}

/** The same owner and actor anchors used by deleteApp's authorized transaction. */
export function appDeleteAnchors(app: AppDeleteRow, userId?: string | null): AuthorityAnchor[] {
  return [
    { kind: 'app', id: app.id },
    ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
    ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ...(userId ? [{ kind: 'user' as const, id: userId }] : []),
  ];
}

/**
 * #5688: preview the transaction's live authority in a read-only snapshot. The mutation repeats it under locks; this answer
 * is advisory and does not reserve authority. A read-only snapshot uses non-locking credential checks, not liveTxContext.
 */
export async function previewAppDeleteAuthority(ctx: Context, observed: AppDeleteRow): Promise<void> {
  const deadline = Date.now() + PREVIEW_WAIT_MS;
  const previous = requestTurns.get(ctx) ?? Promise.resolve();
  let started = false;
  let timer!: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { if (!started) reject(previewTimeout()); }, PREVIEW_WAIT_MS);
  });
  const operation = previous.then(async () => {
    const release = await acquirePreview(deadline);
    if (Date.now() >= deadline) { release(); throw previewTimeout(); }
    started = true;
    clearTimeout(timer);
    try {
      await ctx.db.$transaction(async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await assertAuthorityAnchorsLive(tx, appDeleteAnchors(observed, ctx.userId), { allowUninstalledApp: true });
        const txCtx = await liveReadSnapshotContext(ctx, tx);
        const current = await tx.app.findUniqueOrThrow({ where: { id: observed.id } });
        if (current.organizationId !== observed.organizationId || current.ownerUserId !== observed.ownerUserId) {
          throw new Error('App ownership changed; retry deletion');
        }
        await requireOwnerOrOrgRole(txCtx, current, 'ADMIN');
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    } finally {
      release();
    }
  });
  const turn = operation.then(() => {}, () => {});
  requestTurns.set(ctx, turn);
  void turn.then(() => { if (requestTurns.get(ctx) === turn) requestTurns.delete(ctx); });
  try { await Promise.race([operation, expired]); }
  finally { clearTimeout(timer); }
}
