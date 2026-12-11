/**
 * The kinds of thing a URN can name that `proj` owns, registered in `core`'s slot `urnKinds` (#6153;
 * `core/needs.ts`, "What a URN can name"): a task of an App's team (`agenttask`) and an event of an App's team stream
 * (`appevent`). Each `resolveForCaller` is the arm `resolveUrn`'s switch held for the word, word for word, behind the
 * gate `Query.agentTask` and `agentTeamEvents` apply; every refusal is the one null, and a fault propagates.
 *
 * The kinds are registered through the light list `proj/lib/urnKinds.ts`, which states each word and loads this file
 * when a URN of the kind is resolved, so registering them loads none of the resolver graph below.
 */
import { GraphQLError } from 'graphql';
import type { UrnKind } from '../../../../core/needs.js';
import { parseUrnV2, composeUrnV2 } from '../../../../../shared/lib/urn.js';
import { refNamesNothing } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { parseAppEventUrn } from '../../../../platform/lib/entityRef/appEventRef.js';
import { parseTaskHandle } from '../../../lib/agentTasks/handle.js';
import { withReadableTask, withReadableApp } from './resolvers.agentTask.js';

export const agenttaskKind: UrnKind = {
  typeWord: 'agenttask',
  async resolveForCaller(ctx, { baseUrn }) {
    // #3878 (hrn:node:hadronmemory.com:specs:cor:urn:010:01; ruling 0278): hrn:agenttask:<root>:<app-slug>:<handle>,
    // the URN AgentTask.urn emits (handle in lower case); the HANDLE is read in either case, the App part as written. The leaf is the HANDLE only: the
    // task-id leaf was never built and no qualified task-id URN resolves (cor:urn:010:01), so the wider task
    // reference form (targetHasKindForm) is not inherited. The App is resolved by reference, so a renamed App's
    // old spelling still resolves; then Query.agentTask's own gate decides (withReadableTask: a participant, the
    // App's own key, or a run in its App). Every refusal is the one null (cor:api:180:01).
    let qualified: string;
    try {
      const parsed = parseUrnV2(baseUrn); // fixed 'agenttask' arity: [app-slug, leaf]
      const leaf = parseTaskHandle(parsed.segments[1]);
      // Deliberate guard: a single URN segment cannot carry the colon an App-qualified handle needs, so
      // appUrn is null here today; refuse anything else rather than trust that.
      if (!leaf || leaf.appUrn !== null) return null;
      qualified = `hrn:agenttask:${parsed.root}:${parsed.segments[0]!}:${leaf.handle}`;
    } catch (error) {
      if (!refNamesNothing(error)) throw error;
      return null;
    }
    try {
      return await withReadableTask(
        ctx,
        qualified,
        async (_c, { task, app }) => ({ kind: 'agenttask', id: task.id, organizationId: app.organizationId }),
        true, // allowRun: a run in the task's own App may read it
      );
    } catch (error) {
      // A name-resolution outcome on the App reference is the uniform refusal; a fault propagates (#2975).
      if (!refNamesNothing(error, { ambiguousNamesNothing: true })) throw error;
      return null;
    }
  },
};

export const appeventKind: UrnKind = {
  typeWord: 'appevent',
  async resolveForCaller(ctx, { baseUrn }) {
    // #3941 (hrn:node:hadronmemory.com:specs:cor:urn:010:01, App event row): hrn:appevent:<root>:<app-slug>:<event-id>,
    // the URN AgentTeamEvent.urn emits. In this order: parse; the App BY REFERENCE (its rename alias map), inside
    // the gate agentTeamEvents applies (withReadableApp: an App participant or the App's own key,
    // hrn:node:hadronmemory.com:specs:cor:agt:050:21, :23); only then the event, scoped to THAT App, so another
    // App's event id under this slug names nothing. Nothing tells events apart before the gate. Every refusal
    // is the one null (hrn:node:hadronmemory.com:specs:cor:api:180:01).
    let appRef: string;
    let eventId: string;
    try {
      const parsed = parseAppEventUrn(baseUrn);
      appRef = composeUrnV2('app', parsed.root, parsed.appSlug);
      eventId = parsed.eventId;
    } catch (error) {
      if (!refNamesNothing(error)) throw error;
      return null;
    }
    try {
      return await withReadableApp(ctx, appRef, async (c, app) => {
        const event = await c.db.agentTeamEvent.findFirst({ where: { id: eventId, appId: app.id }, select: { id: true } });
        return event ? { kind: 'appevent', id: event.id, organizationId: app.organizationId } : null;
      });
    } catch (error) {
      // The gate's refusal (an unknown, unreadable or ambiguous App reference answers APP_NOT_FOUND) is the
      // uniform null; any other error, a fault included, propagates (#2975).
      if (error instanceof GraphQLError && error.extensions?.code === 'APP_NOT_FOUND') return null;
      if (!refNamesNothing(error, { ambiguousNamesNothing: true })) throw error;
      return null;
    }
  },
};

/** `proj`'s kinds as they load, in the order of `proj/lib/urnKinds.ts`, which states their words and flags. */
export const projUrnKindArms: readonly UrnKind[] = [agenttaskKind, appeventKind];
