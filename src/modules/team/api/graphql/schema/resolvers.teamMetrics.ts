/**
 * #4447 (S1 of #3781): `teamMetrics`, the counts of a team's task and worker flow
 * (hrn:node:hadronmemory.com:specs:cor:agt:150). Computed in src/lib/agentTasks/teamMetrics.ts; this file is the gate and the projection.
 *
 * AUTHORIZATION: exactly the roster's. The read goes through `withRosterAppRead` (one RepeatableRead snapshot, the same
 * refusal for an outsider, a missing App and a caller with no standing: APP_NOT_FOUND). The counts derived from tasks
 * (reports 1, 2 and 4) follow the App's task readers (`mayReadAppTasks`, cor:agt:050:21, Proposed): a reader who may see
 * the roster but not the tasks gets those null, never zeros. The worker counts follow the roster audience.
 */
import { GraphQLError } from 'graphql';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { withRosterAppRead } from '../../../../proj/api/graphql/schema/resolvers.agentTaskMatching.js';
import { mayReadAppTasks, partyView } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { MetricsWindowError, attachMetricNames, loadFlow, loadStartedOwned, loadStartedProjects, loadWorkerCounts, resolveMetricsWindow } from '../../../lib/agentTasks/teamMetrics.js';

export interface TeamMetricsArgs { appRef: string; since?: unknown; until?: unknown }

export const teamMetricsQueries = {
  teamMetrics: async (_: unknown, args: TeamMetricsArgs, ctx: Context) => {
    // The argument checks come BEFORE admission and before any transaction (as teamUtilization's, #4497): they depend only on
    // the arguments, so they answer alike for every App, readable, concealed or missing, and disclose nothing about it.
    // #4850: ONE clock. The snapshots are read "as of" the same instant an omitted `until` resolves to, so a client that reads
    // window.until for an omitted until gets asOf (cor:agt:150, R1); the read itself still runs in one snapshot below.
    const asOf = new Date();
    let window: { since: Date; until: Date };
    try {
      window = resolveMetricsWindow(args.since, args.until, asOf);
    } catch (e) {
      if (e instanceof MetricsWindowError) throw new GraphQLError(e.message, { extensions: { code: 'BAD_USER_INPUT' } });
      throw e;
    }
    return withRosterAppRead(ctx, args.appRef, async (readCtx, app) => {
      const db = readCtx.db;
      const canReadTasks = await mayReadAppTasks(readCtx, app.id);
      const [workers, startedOwned, projects, flow] = await Promise.all([
        loadWorkerCounts(db, app.id, asOf),
        canReadTasks ? loadStartedOwned(db, app.id) : null,
        canReadTasks ? loadStartedProjects(db, app.id) : null,
        canReadTasks ? loadFlow(db, app.id, window.since, window.until) : null,
      ]);
      // #4992: the names, in one batch, for exactly the reports this reader may see (a null report is never read).
      await attachMetricNames(db, app.id, { tasks: [startedOwned, projects, flow], workers: [workers] });
      return {
        appId: app.id,
        asOf,
        window,
        workers,
        projects,
        flow,
        startedOwned: startedOwned && {
          all: startedOwned.all,
          ownersTruncated: startedOwned.ownersTruncated,
          // The sanitized party projection, batched per request: never the Worker or User object.
          byOwner: await Promise.all(startedOwned.byOwner.map(async (g) => ({
            owner: await partyView(readCtx, g.workerId, g.userId),
            tasks: g.tasks, byProject: g.byProject, projectsTruncated: g.projectsTruncated,
          }))),
        },
      };
    });
  },
};
