import { GraphQLError } from 'graphql';
import { Prisma } from '../../../generated/prisma/index.js';
import type { AuthorityAnchor } from '../../../lib/auth/authorityAnchors.js';
import { assertAuthorityAnchorsLive, liveReadSnapshotContext } from './authorizedTx.js';
import { requireOwnerOrOrgRole, type Context } from './resolvers.helpers.js';

type AppDeleteRow = { id: string; organizationId: string | null; ownerUserId: string | null; deletedAt: Date | null };

// GraphQL resolves list rows concurrently. Reserve at most one connection per
// server process for these advisory snapshots instead of one per result row.
let previewTurn: Promise<void> = Promise.resolve();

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
  const previous = previewTurn;
  let release!: () => void;
  previewTurn = new Promise<void>((resolve) => { release = resolve; });
  await previous;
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
}
