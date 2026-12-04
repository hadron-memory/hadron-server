/** #5525: successors keep the original door's write and authorization behavior. */
import { emptyInstallGrantReport } from '../../../lib/grants/installRequests.js';
import { appMutations } from './resolvers.mutation.app.js';
import { agentMutations } from './resolvers.mutation.agent.js';
import { agentCloneMutations } from './resolvers.mutation.agentClone.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

async function run(
  parent: unknown,
  args: any,
  ctx: Context,
  door: (parent: unknown, args: any, ctx: Context) => Promise<any>,
  entity: string,
) {
  const grantRequests = emptyInstallGrantReport();
  const value = await door(parent, args, { ...ctx, installGrantReportCollector: grantRequests });
  return { [entity]: value, grantRequests };
}

export const installGrantReportMutations = {
  createAppWithGrantReport: (parent: unknown, args: any, ctx: Context) => run(parent, args, ctx, appMutations.createApp, 'app'),
  addAgentToAppWithGrantReport: (parent: unknown, args: any, ctx: Context) => run(parent, args, ctx, appMutations.addAgentToApp, 'app'),
  publishAgentImportWithGrantReport: (parent: unknown, args: any, ctx: Context) => run(parent, args, ctx, agentMutations.publishAgentImport, 'agentImport'),
  createAgentOrgGrantWithGrantReport: (parent: unknown, args: any, ctx: Context) => run(parent, args, ctx, agentMutations.createAgentOrgGrant, 'agentOrgGrant'),
  cloneAgentWithGrantReport: (parent: unknown, args: any, ctx: Context) => run(parent, args, ctx, agentCloneMutations.cloneAgent, 'agent'),
};
