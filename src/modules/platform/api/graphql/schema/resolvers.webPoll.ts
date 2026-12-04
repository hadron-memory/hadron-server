/**
 * #1562 — the interactive surface for page-monitor watches (`web_poll_*`),
 * which until now existed only as run tools. Org ADMIN gated through the
 * shared `requireOrgRole`, org-scoped by the core routing binding, and held
 * to the same `tool.web_poll` policy action the run tools walk. Both the
 * GraphQL fields and the MCP tools call these resolvers, so the gate is
 * computed once.
 */
import { idListPage, idListRows, listPageArgs, validateListPageInput, type ListPageArgs } from '../../../../../shared/lib/listPage.js';
import { GraphQLError } from 'graphql';
import { resolveOrgRef } from '../../../../auth/lib/entityRef/orgRef.js';
import { cancelOrgWebPoll, listOrgWebPolls, webPollPolicyAllows } from '../../../lib/webPolls.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireOrgRole } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

/** ADMIN on the org, then the policy chain; returns the resolved org id. */
async function authorize(ctx: Context, orgRef: string): Promise<string> {
  const { id: organizationId } = await resolveOrgRef(ctx.db, orgRef);
  await requireOrgRole(ctx, organizationId, 'ADMIN');
  if (!(await webPollPolicyAllows(ctx.db, { organizationId, userId: ctx.userId, appId: ctx.appId }))) {
    throw new GraphQLError('Policy does not allow tool.web_poll for this caller.', {
      extensions: { code: 'POLICY_DENIED' },
    });
  }
  return organizationId;
}

async function loadWebPolls(args: { orgRef: string } & ListPageArgs, ctx: Context) {
  validateListPageInput(args);
  const orgId = await authorize(ctx, args.orgRef);
  const scope = `webPolls:${orgId}`;
  const window = listPageArgs(args, scope);
  const rows = await listOrgWebPolls(ctx.db, orgId);
  return { rows, window };
}
async function webPollsPage(_: unknown, args: { orgRef: string } & ListPageArgs, ctx: Context) {
  const { rows, window } = await loadWebPolls(args, ctx);
  return idListPage(rows, window, row => row.jobId);
}
export const webPollQueries = {
  webPollsPage,
  /** Compatibility list: one bounded page with the same authorization. */
  webPolls: async (_: unknown, { orgRef, first }: { orgRef: string; first?: number | null }, ctx: Context) => {
    const { rows, window } = await loadWebPolls({ orgRef, first }, ctx);
    return idListRows(rows, window, row => row.jobId).rows.slice(0, window.take);
  },
};

export const webPollMutations = {
  /** Stop one watch. Another org's job id reads as NOT_FOUND, like a missing one. */
  cancelWebPoll: async (_: unknown, { orgRef, jobId }: { orgRef: string; jobId: string }, ctx: Context) => {
    const result = await cancelOrgWebPoll(ctx.db, await authorize(ctx, orgRef), jobId);
    if (!result) throw new GraphQLError('Web poll not found in this organization.', { extensions: { code: 'NOT_FOUND' } });
    return result;
  },
};
