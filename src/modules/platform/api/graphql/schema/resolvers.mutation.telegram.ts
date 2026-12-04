/**
 * Telegram-connection write surface (#597). The bot is APP-owned (decision 2 of the Telegram decision record): the
 * org comes from the App, never from the caller. Registration forwards the bot token ONCE to the tool, which validates
 * it live and stores it encrypted; core keeps the identity only. The token is never stored, returned or logged here.
 */
import { GraphQLError } from 'graphql';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { isAppRefResolutionFailure } from '../../../lib/auth/workerRead.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { createTelegramToolConnection, type TelegramToolConnectionIdentity } from '../../../lib/telegramClient.js';
import { dispatchChatToolTeardown, recordChatToolTeardown, rejudgeAuthorityAfterToolCall, teardownRefusedCreate } from '../../../lib/chatToolTeardown.js';
import { invalidIdentityToolConnectionId } from '../../../lib/chatToolInvalidIdentity.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { isOrgMemberOrAdmin, requireOrgRole } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

const ALREADY_CONNECTED = 'This App already has a Telegram connection.';
const BOT_ALREADY_CONNECTED = 'This bot is already connected.';

export const telegramMutations = {
  /**
   * Register a bot for an App: ADMIN/OWNER of the App's org. A caller who may not (a member, a revoked member, another
   * org's admin) and an App that does not exist, is in no org, or is not found all get the ONE refusal, so the
   * mutation is no existence oracle for Apps. One active connection per App, judged before the tool is called (the
   * token goes nowhere for a request that was going to be refused) and again by the partial unique under a race.
   */
  createTelegramConnection: async (
    _: unknown,
    { appRef, botToken }: { appRef: string; botToken: string },
    ctx: Context,
  ) => {
    let appId: string;
    try {
      appId = (await resolveAppRef(ctx.db, appRef)).id;
    } catch (err) {
      // An ambiguous legacy URN names two Apps: another org's admin must not tell it apart from an unknown App.
      // #4893: the whole shared resolution list folds — a malformed ref is the same non-existence.
      if (isAppRefResolutionFailure(err)) throw authorizationDenied();
      throw err;
    }
    const app = await ctx.db.app.findUnique({ where: { id: appId }, select: { organizationId: true } });
    if (!app?.organizationId) throw authorizationDenied(); // a user-owned App has no org to hold the role
    const organizationId = app.organizationId;
    await requireOrgRole(ctx, organizationId, 'ADMIN');

    const existing = await ctx.db.telegramConnection.findFirst({ where: { appId, deletedAt: null }, select: { id: true } });
    if (existing) throw new GraphQLError(ALREADY_CONNECTED, { extensions: { code: 'BAD_USER_INPUT' } });

    // The tool validates the token live and derives the bot identity; the token goes no further than this call.
    // An unusable identity (#5618) still leaves a registration at the tool: the typed error names the tool connection
    // id when one is usable, and this door records the guaranteed teardown intent for it before the refusal propagates
    // unchanged (the client itself never deletes — the doors own the guaranteed path).
    let identity: TelegramToolConnectionIdentity;
    try {
      identity = await createTelegramToolConnection('telegram', { botToken, appId });
    } catch (err) {
      await teardownRefusedCreate(ctx.db, { kind: 'telegram', provider: 'telegram', toolConnectionId: invalidIdentityToolConnectionId(err) });
      throw err;
    }

    // #5610: that call was a WAIT — authority is judged again at the write, on the live database state (the same
    // requireOrgRole, so an admin whose membership or org ended during the call gets the same refusal a non-admin gets
    // upfront). A refusal tears the fresh registration down through the guaranteed path (an intent, then the at-once
    // delete) — kept OUTSIDE the try below, whose write-failure teardown records the same guaranteed intent (#5618).
    await rejudgeAuthorityAfterToolCall(ctx, organizationId, { kind: 'telegram', provider: identity.provider, toolConnectionId: identity.id });

    // App and org deletion DO tear the tool row down (#4828, src/lib/chatToolTeardown.ts, shared with Slack). A lost
    // registration response (#4829) is covered by the registrationKey sent above: the retry re-derives it and a tool
    // that supports it returns the same connection.
    // EVERY failure past this point tears the tool row down, or the tool would hold an encrypted token and a poll
    // loop with no core row and no GraphQL handle to delete them.
    try {
      return await ctx.db.telegramConnection.create({
        data: {
          organizationId,
          appId,
          toolConnectionId: identity.id,
          botId: identity.botId,
          botUsername: identity.botUsername,
          displayName: identity.displayName,
          createdBy: ctx.userId ?? ctx.clientId ?? null,
        },
      });
    } catch (err) {
      // #5618: the write-failure teardown is the GUARANTEED path, not a bare fire-and-forget delete: ONE intent
      // (connection_id NULL — no row was written), recorded ATOMICALLY with the liveness judgment, the delete attempted
      // at once, the sweep retrying a lost or unconfirmed one. The judgment protects a registration whose tool id a
      // LIVE core row already holds — the race's winner, or a #4829 idempotent re-issue — so the winner's bot is never
      // killed (the tool today refuses a duplicate bot with a 400 and never returns an existing id; the guard does not
      // depend on that). The old separate liveness lookup is gone: it failed OPEN (a fault read as "held" and skipped
      // the teardown entirely), while a fault recording here alarms (chat_tool_teardown.refused_create_unrecorded) and
      // never masks this refusal.
      await teardownRefusedCreate(ctx.db, { kind: 'telegram', provider: identity.provider, toolConnectionId: identity.id });
      // A concurrent duplicate meets the PARTIAL unique (telegram_connections_app_active_uniq): same answer as the pre-check.
      // Two partial uniques can refuse the write: one ACTIVE connection per App and one per bot. Do not read the driver's
      // target spelling; ask the database which one holds: the App has a live row, or the bot is taken elsewhere.
      if ((err as { code?: string } | null)?.code === 'P2002') {
        const appTaken = await ctx.db.telegramConnection.findFirst({ where: { appId, deletedAt: null }, select: { id: true } });
        throw new GraphQLError(appTaken ? ALREADY_CONNECTED : BOT_ALREADY_CONNECTED, { extensions: { code: 'BAD_USER_INPUT' } });
      }
      throw err;
    }
  },

  /** Soft-delete + best-effort tool teardown. Missing, other-org and revoked-member answer identically (NOT_FOUND). */
  deleteTelegramConnection: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
    const connection = await ctx.db.telegramConnection.findFirst({ where: { id: ref, deletedAt: null } });
    if (!connection || !(await isOrgMemberOrAdmin(ctx, connection.organizationId))) {
      throw new GraphQLError('Telegram connection not found.', { extensions: { code: 'NOT_FOUND' } });
    }
    await requireOrgRole(ctx, connection.organizationId, 'ADMIN');
    // App and org deletion tear their connections down through the shared path in src/lib/chatToolTeardown.ts (#4828); this is the single-connection door.
    // The guarded soft delete and the teardown INTENT are one transaction (#4847): a concurrent double delete records and asks the tool once,
    // and a call that fails or is lost is retried by the sweep. A deleted row stays NOT_FOUND to an admin: no door reaches it (cor:dmo:080:04).
    const torn = await ctx.db.$transaction(async (tx) => {
      const { count } = await tx.telegramConnection.updateMany({
        where: { id: connection.id, deletedAt: null },
        data: { deletedAt: new Date(), deletedBy: ctx.userId ?? ctx.clientId ?? null },
      });
      if (count !== 1) return null;
      return recordChatToolTeardown(tx, { kind: 'telegram', id: connection.id, provider: connection.provider, toolConnectionId: connection.toolConnectionId });
    });
    if (torn) dispatchChatToolTeardown([torn]);
    return true;
  },
};
