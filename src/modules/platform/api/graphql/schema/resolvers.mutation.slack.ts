/**
 * Slack-connection write surface (spec 043 Phase 2). Registration is the
 * whole "OAuth" story for a Socket Mode install: the org admin holds the
 * bot (xoxb-) + app-level (xapp-) tokens from the manifest-created Slack
 * app; core authorizes, the TOOL validates both live and stores them
 * encrypted, core stores identity only.
 */
import { GraphQLError } from 'graphql';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { resolveOrgRef } from '../../../../auth/lib/entityRef/orgRef.js';
import { createSlackToolConnection, type SlackToolConnectionIdentity } from '../../../lib/slackClient.js';
import { dispatchChatToolTeardown, recordChatToolTeardown, rejudgeAuthorityAfterToolCall, teardownRefusedCreate } from '../../../lib/chatToolTeardown.js';
import { invalidIdentityToolConnectionId } from '../../../lib/chatToolInvalidIdentity.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { isOrgMemberOrAdmin, requireOrgRole } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

export const slackMutations = {
  /**
   * Register a workspace install: org ADMIN/OWNER, App must belong to the
   * org, one live connection per (org, workspace).
   */
  createSlackConnection: async (
    _: unknown,
    { orgRef, appRef, botToken, appToken }: { orgRef: string; appRef: string; botToken: string; appToken: string },
    ctx: Context,
  ) => {
    // cor:api:140 — orgRef/appRef accept ID, bare URN, or prefixed URN.
    const { id: organizationId } = await resolveOrgRef(ctx.db, orgRef);
    await requireOrgRole(ctx, organizationId, 'ADMIN');
    const { id: defaultAppId } = await resolveAppRef(ctx.db, appRef);
    const app = await ctx.db.app.findUniqueOrThrow({ where: { id: defaultAppId }, select: { organizationId: true } });
    if (app.organizationId !== organizationId) {
      throw new GraphQLError('The App must belong to the organization.', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }

    // The tool validates both tokens live and derives the workspace + BOTH
    // bot ids; the tokens go no further than this call. An unusable identity
    // (#5618) still leaves a registration at the tool holding the tokens —
    // before #5618 this arm tore NOTHING down: the typed error names the tool
    // connection id when one is usable, and this door records the guaranteed
    // teardown intent for it before the refusal propagates unchanged (the
    // client itself never deletes — the doors own the guaranteed path).
    let identity: SlackToolConnectionIdentity;
    try {
      identity = await createSlackToolConnection('slack', { botToken, appToken, appId: defaultAppId }); // appId: the App the connection serves; it is part of the registrationKey
    } catch (err) {
      await teardownRefusedCreate(ctx.db, { kind: 'slack', provider: 'slack', toolConnectionId: invalidIdentityToolConnectionId(err) });
      throw err;
    }

    // #5610: that call was a WAIT — authority is judged again at the write, on the live database state (the same
    // requireOrgRole, so an admin whose membership or org ended during the call gets the same refusal a non-admin gets
    // upfront). A refusal tears the fresh registration down through the guaranteed path (an intent, then the at-once
    // delete) — kept OUTSIDE the try below, whose write-failure teardown records the same guaranteed intent (#5618).
    await rejudgeAuthorityAfterToolCall(ctx, organizationId, { kind: 'slack', provider: identity.provider, toolConnectionId: identity.id });

    // EVERY failure past this point tears the tool row down — otherwise the
    // tool would hold encrypted tokens + a socket with no core row and no
    // GraphQL handle to delete them (PR #600 review, Codex P2: the
    // duplicate LOOKUP can fail too, not just the create).
    try {
      const existing = await ctx.db.slackConnection.findFirst({
        where: { organizationId, teamId: identity.teamId, deletedAt: null },
        select: { id: true },
      });
      if (existing) {
        throw new GraphQLError(`This workspace is already connected (${existing.id}).`, {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      return await ctx.db.slackConnection.create({
        data: {
          organizationId,
          defaultAppId,
          toolConnectionId: identity.id,
          teamId: identity.teamId,
          teamName: identity.teamName,
          botUserId: identity.botUserId,
          botId: identity.botId,
          createdBy: ctx.userId ?? null,
        },
      });
    } catch (err) {
      // #5618: the write-failure teardown is the GUARANTEED path, not a bare fire-and-forget delete: ONE intent
      // (connection_id NULL — no row was written), recorded ATOMICALLY with the liveness judgment, the delete attempted
      // at once, the sweep retrying a lost or unconfirmed one. #4829: with an idempotent registration the tool can hand
      // back an id a LIVE core row already holds (a repeat or concurrent registration of the same install by the same
      // App) — the judgment protects it, so the winner's connection never points at a deleted tool row. The old
      // separate liveness lookup is gone: it failed OPEN (a fault read as "held" and skipped the teardown entirely),
      // while a fault recording here alarms (chat_tool_teardown.refused_create_unrecorded) and never masks this refusal.
      await teardownRefusedCreate(ctx.db, { kind: 'slack', provider: identity.provider, toolConnectionId: identity.id });
      // A concurrent duplicate hits the PARTIAL unique
      // (slack_connections_org_team_active_uniq) — same answer as the
      // pre-check, which only exists for the friendly common case.
      if ((err as { code?: string } | null)?.code === 'P2002') {
        throw new GraphQLError('This workspace is already connected.', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      throw err;
    }
  },

  /** Soft-delete + best-effort tool teardown (fire-and-forget by contract). */
  deleteSlackConnection: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
    const connection = await ctx.db.slackConnection.findFirst({ where: { id: ref, deletedAt: null } });
    // Missing and not-my-org answer identically (NOT_FOUND) so an outsider
    // can't probe ids for existence — the same no-disclosure posture as the
    // slackConnection query. A MEMBER without ADMIN still gets Forbidden
    // below (they can already see the row).
    if (!connection || !(await isOrgMemberOrAdmin(ctx, connection.organizationId))) {
      throw new GraphQLError('Slack connection not found.', { extensions: { code: 'NOT_FOUND' } });
    }
    await requireOrgRole(ctx, connection.organizationId, 'ADMIN');
    // The guarded soft delete and the teardown INTENT are one transaction (#4847): a concurrent double delete records and asks the tool
    // once (before, both passed the lookup and both asked), and a call that fails or is lost is retried by the sweep.
    const torn = await ctx.db.$transaction(async (tx) => {
      const { count } = await tx.slackConnection.updateMany({
        where: { id: connection.id, deletedAt: null },
        data: { deletedAt: new Date(), deletedBy: ctx.userId ?? ctx.clientId ?? null },
      });
      if (count !== 1) return null;
      return recordChatToolTeardown(tx, { kind: 'slack', id: connection.id, provider: connection.provider, toolConnectionId: connection.toolConnectionId });
    });
    if (torn) dispatchChatToolTeardown([torn]);
    return true;
  },
};
