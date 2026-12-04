import { GraphQLError } from 'graphql';
import { isId } from '../../../../../shared/lib/entityRef/shape.js';
import { assertFullyQualifiedUrn, parseUrnInput } from '../../../../core/lib/urn.js';
import { pageTake } from '../../../../../composition/api/graphql/pageBounds.js';
/** #3350 / ruling 0112 amended: one automation's team snapshot grant, never an App-wide permission. */
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { managesApp } from '../../../../platform/lib/auth/appManagement.js';
import { requirePersonAsThemselves, requirePersonOnlyAct } from '../../../../auth/lib/auth/personAsThemselves.js';
import { resolveAppRef } from '../../../../platform/lib/entityRef/appRef.js';
import { isAppRefResolutionFailure } from '../../../../platform/lib/auth/workerRead.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import type { Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import type { ActInstruction } from '../../../../platform/lib/auth/instructedAct.js';
import { automationGrantAdmission, finalAutomationGrantAdmission, lockAutomationGrantActor, refuseAutomationGrantPrincipal } from '../../../../platform/api/graphql/schema/automationGrantInstruction.js';
import { appendCredentialInstructionEvent } from '../../../lib/agentTasks/events.js';

const denied = () => authorizationDenied();
const APP_SELECT = { id: true, organizationId: true, ownerUserId: true } as const;
type App = { id: string; organizationId: string | null; ownerUserId: string | null };
const anchors = (app: App) => [
  { kind: 'app' as const, id: app.id },
  ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
  ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
];
async function givingPerson(ctx: Context) {
  if (ctx.appKeyId) throw denied();
  return requirePersonOnlyAct(ctx, 'grant.give', denied);
}
async function appOf(ctx: Context, ref: string) {
  let id: string;
  if (!isId(ref)) {
    try { assertFullyQualifiedUrn(ref, 'app'); parseUrnInput(ref); } catch { throw denied(); }
  }
  try { id = (await resolveAppRef(ctx.db, ref)).id; } catch (e) {
    // #4893: the shared resolution list — malformed and ambiguous join the unknown App.
    if (isAppRefResolutionFailure(e)) throw denied();
    throw e; // A database or programming fault is not an authorization refusal.
  }
  const app = await ctx.db.app.findFirst({ where: { id, deletedAt: null, uninstalledAt: null }, select: APP_SELECT });
  if (!app) throw denied();
  return app;
}
async function manager(ctx: Context, observed: App) {
  const app = await ctx.db.app.findFirst({ where: { id: observed.id, deletedAt: null, uninstalledAt: null }, select: APP_SELECT });
  if (!app || app.organizationId !== observed.organizationId || app.ownerUserId !== observed.ownerUserId || !await managesApp(ctx, app)) throw denied();
}
async function triggerLive(ctx: Context, appId: string, kind: string, id: string) {
  const where = { id, appId, deletedAt: null };
  const trigger = kind === 'SCHEDULE' ? await ctx.db.agentSchedule.findFirst({ where, select: { id: true } })
    : kind === 'WEBHOOK' ? await ctx.db.agentWebhook.findFirst({ where, select: { id: true } }) : null;
  if (!trigger) throw denied();
}

export const runTeamSnapshotMutations = {
  setAutomationTeamSnapshotGrant: async (_: unknown, input: { appRef: string; triggerKind: string; triggerId: string }, ctx: Context) => {
    const actorUserId = await givingPerson(ctx);
    const app = await appOf(ctx, input.appRef);
    return withAuthorizedTx(ctx, anchors(app), async c => {
      await givingPerson(c);
      await manager(c, app);
      await triggerLive(c, app.id, input.triggerKind, input.triggerId);
    }, async tx => {
      const where = { appId: app.id, triggerKind: input.triggerKind, triggerId: input.triggerId, revokedAt: null };
      const live = await tx.appAutomationTeamSnapshotGrant.findFirst({ where });
      if (live) return live;
      const row = await tx.appAutomationTeamSnapshotGrant.create({ data: {
        appId: app.id, triggerKind: input.triggerKind, triggerId: input.triggerId, grantedBy: actorUserId,
      } });
      await tx.appAutomationTeamSnapshotGrantEvent.create({ data: {
        appId: app.id, triggerKind: row.triggerKind, triggerId: row.triggerId, grantId: row.id, action: 'GRANT', actorUserId,
      } });
      return row;
    }, { lockMode: 'exclusive' });
  },
  revokeAutomationTeamSnapshotGrant: async (_: unknown, { id, instruction }: { id: string; instruction?: ActInstruction | null }, ctx: Context) => {
    refuseAutomationGrantPrincipal(ctx);
    const row = await ctx.db.appAutomationTeamSnapshotGrant.findUnique({ where: { id }, include: { app: { select: APP_SELECT } } });
    if (!row) throw denied();
    const allows = async (c: Context) => { await manager(c, row.app); return true; };
    let admission = await automationGrantAdmission(ctx, row.app, instruction, allows);
    return withAuthorizedTx(ctx, anchors(row.app), async c => { admission = await automationGrantAdmission(c, row.app, instruction, allows, admission); }, async (tx, c) => {
      admission = await finalAutomationGrantAdmission(c, row.app, instruction, allows, admission);
      const actorUserId = admission.userId;
      const ended = await tx.appAutomationTeamSnapshotGrant.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date(), revokedBy: actorUserId } });
      if (ended.count === 1) {
        await tx.appAutomationTeamSnapshotGrantEvent.create({ data: {
        appId: row.appId, triggerKind: row.triggerKind, triggerId: row.triggerId, grantId: id, action: 'REVOKE', actorUserId,
      } });
        await appendCredentialInstructionEvent(tx, { appId: row.appId, admission, act: 'automation-team-snapshot-grant.revoke' });
      }
      return tx.appAutomationTeamSnapshotGrant.findUniqueOrThrow({ where: { id } });
    }, { lockMode: 'exclusive', afterLock: tx => lockAutomationGrantActor(tx, admission, row.app) });
  },
};
/** Validate only after admission: an invalid filter must not replace an authority refusal. */
function triggerFilter(input: { triggerKind?: string | null; triggerId?: string | null }) {
  if (input.triggerKind != null && input.triggerKind !== 'SCHEDULE' && input.triggerKind !== 'WEBHOOK') {
    throw new GraphQLError('triggerKind must be SCHEDULE or WEBHOOK.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  if (input.triggerId != null && input.triggerKind == null) {
    throw new GraphQLError('triggerKind is required with triggerId.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  // #3403: bounded NUL-only hardening, after final grant admission at the
  // caller. Other control characters keep their existing filter semantics.
  if (input.triggerId?.includes('\u0000')) {
    throw new GraphQLError('triggerId must not contain U+0000.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  return {
    ...(input.triggerKind != null ? { triggerKind: input.triggerKind } : {}),
    ...(input.triggerId != null ? { triggerId: input.triggerId } : {}),
  };
}
export const runTeamSnapshotQueries = {
  /**
   * #3381 / cor:agt:050:23: metadata visible only to a person managing the row's App.
   * Principal admission precedes even a missing-id lookup; all trusted authorization
   * refusals have the same public answer as a missing row, including revoked rows.
   * The authority transaction rechecks the live manager; database faults stay faults.
   */
  automationTeamSnapshotGrant: async (_: unknown, { id }: { id: string }, ctx: Context) => {
    const missing = () => new GraphQLError('Not found', { extensions: { code: 'NOT_FOUND' } });
    const person = async (c: Context) => {
      if (c.appKeyId) throw missing();
      await requirePersonAsThemselves(c, missing);
    };
    await person(ctx);
    const row = await ctx.db.appAutomationTeamSnapshotGrant.findUnique({ where: { id }, include: { app: { select: APP_SELECT } } });
    if (!row) throw missing();
    try {
      return await withAuthorizedTx(ctx, anchors(row.app), async c => {
        await person(c);
        await manager(c, row.app);
      }, async tx => {
        // Select exactly the public metadata, never the App relation or other columns.
        const grant = await tx.appAutomationTeamSnapshotGrant.findUnique({ where: { id }, select: {
          id: true, appId: true, triggerKind: true, triggerId: true, grantedBy: true,
          createdAt: true, revokedAt: true, revokedBy: true,
        } });
        if (!grant) throw missing();
        return grant;
      });
    } catch (error) {
      if (error instanceof GraphQLError && error.extensions.code === 'FORBIDDEN') throw missing();
      throw error;
    }
  },
  automationTeamSnapshotGrants: async (_: unknown, input: { appRef: string; triggerKind?: string | null; triggerId?: string | null; includeRevoked?: boolean | null; limit?: number | null; offset?: number | null; instruction?: ActInstruction | null }, ctx: Context) => {
    refuseAutomationGrantPrincipal(ctx);
    const app = await appOf(ctx, input.appRef);
    const allows = async (c: Context) => { await manager(c, app); return true; };
    let admission = await automationGrantAdmission(ctx, app, input.instruction, allows);
    return withAuthorizedTx(ctx, anchors(app), async c => { admission = await automationGrantAdmission(c, app, input.instruction, allows, admission); }, async (tx, c) => {
      admission = await finalAutomationGrantAdmission(c, app, input.instruction, allows, admission);
      const filter = triggerFilter(input);
      await appendCredentialInstructionEvent(tx, { appId: app.id, admission, act: 'automation-team-snapshot-grant.list' });
      const where = { appId: app.id, ...filter, ...(input.includeRevoked ? {} : { revokedAt: null }) };
      const take = pageTake(input.limit), skip = Math.max(0, input.offset ?? 0);
      const total = await tx.appAutomationTeamSnapshotGrant.count({ where });
      const items = take === 0 ? [] : await tx.appAutomationTeamSnapshotGrant.findMany({
        where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take, skip,
      });
      return { items, total, hasMore: skip + items.length < total };
    }, { afterLock: tx => lockAutomationGrantActor(tx, admission, app) });
  },
};
