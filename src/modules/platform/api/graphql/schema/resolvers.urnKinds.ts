/**
 * The kinds of thing a URN can name that `platform` owns, registered in `core`'s slot `urnKinds` (#6153;
 * `core/needs.ts`, "What a URN can name"). `Query.resolveUrn` stays `core`'s; for these type words it asks the kind
 * here, which finds the thing behind its own read gate: an Agent (PUBLIC for anyone, else its owner or its
 * organization's members), an entry of an Agent's event code register, an App, a run of an App, an App key, a worker,
 * a grant, an AI service config. Each `resolveForCaller` is the arm `resolveUrn`'s switch held for the word, word for
 * word; every refusal is the one null, and a fault propagates.
 *
 * The kinds are registered through the light list `platform/lib/urnKinds.ts`, which states each word and `#data`
 * acceptance and loads this file when a URN of the kind is resolved, so registering them loads none of the resolver
 * graph below.
 */
import { GraphQLError } from 'graphql';
import type { UrnKind } from '../../../../core/needs.js';
import {
  isOwnerOrOrgMember,
  canReadApp,
  memoryAccessFilter,
  loadMemoryUrn,
} from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { resolveNodeRefForCaller } from '../../../../core/api/graphql/schema/resolvers.nodeRefAccess.js';
import { canReadMemory } from '../../../../core/mcp/access-control.js';
import { parseUrnV2, composeUrnV2 } from '../../../../../shared/lib/urn.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { AmbiguousLegacyUrnError } from '../../../../../shared/lib/entityRef/errors.js';
import { refNamesNothing } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { resolveAppRunRef } from '../../../lib/entityRef/appRunRef.js';
import { resolveWorkerRef } from '../../../lib/entityRef/workerRef.js';
import { resolveGrantRef } from '../../../lib/entityRef/grantRef.js';
import { resolveAppKeyUrn } from '../../../lib/entityRef/appKeyRef.js';
import { getGrantForWorker } from '../../../lib/grants/read.js';
import { loadAiConfigOwners, aiConfigOwnerKey } from '../../../lib/aiConfigOwner.js';
import { isAppKeyInventoryReader } from './appKeyManagement.js';
import { resolveGrantReader } from './resolvers.grant.js';
import { requireWorkerProfileAccess } from './resolvers.worker.js';
import { canReadAppRun } from './resolvers.appRun.js';
import { readAiServiceConfigByUrn, aiConfigOwnerOf } from './resolvers.helpers.aiConfig.js';

export const agentKind: UrnKind = {
  typeWord: 'agent',
  async resolveForCaller(ctx, { urn }) {
    let id: string;
    try {
      ({ id } = await resolveAgentRef(ctx.db, urn));
    } catch (error) {
      // #2975: only a name-resolution outcome is the uniform refusal; a
      // fault propagates (cor:api:260:01).
      if (!refNamesNothing(error, { ambiguousNamesNothing: true })) throw error;
      return null;
    }
    const agent = await ctx.db.agent.findUnique({
      where: { id },
      select: { organizationId: true, visibility: true, ownerUserId: true },
    });
    if (!agent) return null;
    // #551: a PUBLIC agent resolves for any caller (marketplace share
    // links), mirroring the agent(ref:) gate; otherwise fall back to the
    // owner-or-org-membership check.
    if (agent.visibility !== 'PUBLIC' && !(await isOwnerOrOrgMember(ctx, agent))) {
      return null;
    }
    return { kind: 'agent', id };
  },
};

export const eventcodeKind: UrnKind = {
  typeWord: 'eventcode',
  async resolveForCaller(ctx, { baseUrn }) {
    // #2610 — hrn:eventcode:<root>:<agent-slug>:<code> (cor:urn:010:01; the
    // type word renamed from `action` by #3669, ruling 0240 point 12). The root + slug name the ONE Agent whose system memory
    // holds the entry at `register:<code>`; the leaf is the code, 1:1
    // with that register node — a computed SECOND address, whose node URN
    // keeps resolving through the `node` arm above. The URN names the
    // entry in one Agent on purpose: no nearest-first fallthrough of the
    // Agent's extends chain here (a child Agent's override entry
    // addresses under its own slug; chain resolution stays with the
    // code-lookup surface), so `hrn:eventcode:…:child:<code>` with no entry
    // in the child's own memory names nothing.
    let agentId: string;
    let code: string;
    try {
      const parsed = parseUrnV2(baseUrn); // fixed 'eventcode' arity: [agent-slug, code]
      [code] = parsed.segments.slice(1);
      ({ id: agentId } = await resolveAgentRef(
        ctx.db,
        composeUrnV2('agent', parsed.root, parsed.segments[0]!),
      ));
    } catch (error) {
      // Malformed leaf (charset/length/arity) or an unknown/renamed-away
      // agent — both name nothing (uniform refusal). A fault is not an
      // absence and propagates (#2975, cor:api:260:01).
      if (!refNamesNothing(error, { ambiguousNamesNothing: true })) throw error;
      return null;
    }
    const agent = await ctx.db.agent.findUnique({
      where: { id: agentId },
      select: { organizationId: true, visibility: true, ownerUserId: true, systemMemoryId: true },
    });
    if (!agent?.systemMemoryId) return null;
    // The `agent` arm's gate, verbatim: PUBLIC resolves for anyone
    // (#551), otherwise owner-or-org-membership.
    if (agent.visibility !== 'PUBLIC' && !(await isOwnerOrOrgMember(ctx, agent))) {
      return null;
    }
    // The system memory's RECORD gate — a PUBLIC agent whose system
    // memory this caller cannot read still names nothing here.
    if (!(await canReadMemory(ctx.db, ctx, agent.systemMemoryId))) return null;
    // The entry itself: `register:<code>` in THAT memory, delegated to
    // the node-ref resolver so the live lookup, the rename alias heal
    // (cor:urn:030:01 — an old code never stops resolving) and ambiguity
    // concealment are the SAME implementation the `node` arm uses rather
    // than a bespoke loc query that can drift.
    const memUrn = await loadMemoryUrn(ctx, agent.systemMemoryId);
    if (!memUrn) return null;
    let entryId: string;
    try {
      ({ id: entryId } = await resolveNodeRefForCaller(
        ctx,
        emitNodeUrnV2(memUrn, `register:${code}`),
      ));
    } catch (error) {
      // A globally-ambiguous historical address stays a loud refusal,
      // exactly as the `node` arm treats it. A fault is not an absence
      // and propagates (#3130, cor:api:260:01).
      if (error instanceof AmbiguousLegacyUrnError) throw error;
      if (!refNamesNothing(error)) throw error;
      return null;
    }
    const entry = await ctx.db.node.findUnique({
      where: { id: entryId },
      select: { memoryId: true },
    });
    if (!entry) return null;
    // The `node` arm's content gate on the memory the entry actually
    // lives in (an alias heal can cross memories): allow-list when the
    // caller's access is not unrestricted.
    const access = await memoryAccessFilter(ctx);
    if (access.memoryId && typeof access.memoryId === 'object' && 'in' in access.memoryId) {
      if (!(access.memoryId.in as string[]).includes(entry.memoryId)) return null;
    }
    // The memory the ENTRY actually lives in (PR #2711 §10, P3-2): an
    // alias heal can cross memories, and the `node` arm reports
    // node.memoryId — parity here means a caller holding both addresses
    // sees one memory, not the system memory the ref STARTED from.
    return { kind: 'eventcode', id: entryId, memoryId: entry.memoryId };
  },
};

export const appKind: UrnKind = {
  typeWord: 'app',
  async resolveForCaller(ctx, { urn }) {
    let id: string;
    try {
      ({ id } = await resolveAppRef(ctx.db, urn));
    } catch (error) {
      // #2975: only a name-resolution outcome is the uniform refusal; a
      // fault propagates (cor:api:260:01).
      if (!refNamesNothing(error, { ambiguousNamesNothing: true })) throw error;
      return null;
    }
    const app = await ctx.db.app.findUnique({
      where: { id },
      select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true },
    });
    if (!app) return null;
    // The dedicated app(ref:) query admits any member of the App's org
    // (#473 relaxed it from org ADMIN); mirror that so a member's
    // /app/u/<app-urn> share link resolves to the same page they can
    // already open directly. isOwnerOrOrgMember covers the
    // global-admin bypass, the App's owner-user, and the
    // revoked-membership (deletedAt) rule.
    // #2089: plus a current owner-role member of a user-owned App.
    if (!(await canReadApp(ctx, app))) return null;
    return { kind: 'app', id, organizationId: app.organizationId };
  },
};

export const apprunKind: UrnKind = {
  typeWord: 'apprun',
  acceptsDataFragment: true,
  async resolveForCaller(ctx, { baseUrn, fragment, isOrgMember }) {
    // #696: hrn:apprun:<root>:<app>:<run-id> (+ optional #data fragment).
    let id: string;
    try {
      ({ id } = await resolveAppRunRef(ctx.db, baseUrn));
    } catch (error) {
      if (!refNamesNothing(error, { ambiguousNamesNothing: true })) throw error;
      return null;
    }
    const run = await ctx.db.appRun.findUnique({
      where: { id },
      select: { appId: true, organizationId: true, userId: true, createdBy: true, triggerKind: true },
    });
    if (!run) return null;
    // #5077 (F3a-2; cor:dmo:050:12): a run of an App a person owns resolves behind the run read gate `appRun(ref:)`
    // answers by (its manager, the App's own key, a user for their own run), with no organization to name.
    if (run.organizationId === null) {
      if (!(await canReadAppRun(ctx, run))) return null;
      return { kind: 'apprun', id, organizationId: null, ...(fragment ? { fragment } : {}) };
    }
    // Same READER-of-the-org gate the appRun(ref:) query enforces.
    if (!(await isOrgMember(run.organizationId))) return null;
    return {
      kind: 'apprun',
      id,
      organizationId: run.organizationId,
      ...(fragment ? { fragment } : {}),
    };
  },
};

export const appkeyKind: UrnKind = {
  typeWord: 'appkey',
  async resolveForCaller(ctx, { baseUrn }) {
    // #4528 (cor:urn:010:01's App key row, Holger's answer A, 2026-11-26):
    // hrn:appkey:<root>:<app-slug>:<key-id>, an identity only (it grants nothing).
    // The App resolves BY REFERENCE (its rename alias map) and the key is looked
    // up inside it, so another App's key id under this slug names nothing. Behind
    // the gate `App.keys` applies — whoever manages the App, as themselves, never
    // through a worker session (cor:dmo:050:05, cor:dmo:050:12 S6): one predicate,
    // so the URN never resolves for a caller the key list refuses. Every refusal
    // (unreadable, foreign, malformed, wrong arity, missing) is the one null, with
    // no existence oracle (cor:api:140:02): resolveUrn conceals what a ref door
    // would refuse as URN_NOT_QUALIFIED, as the grant arm does.
    let resolved: { id: string; appId: string };
    try {
      resolved = await resolveAppKeyUrn(ctx.db, baseUrn);
    } catch (error) {
      if (!refNamesNothing(error)) throw error;
      return null;
    }
    const app = await ctx.db.app.findUnique({
      where: { id: resolved.appId },
      select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true },
    });
    if (!app || app.deletedAt) return null;
    if (!(await isAppKeyInventoryReader(ctx, app))) return null;
    return { kind: 'appkey', id: resolved.id, organizationId: app.organizationId };
  },
};

export const workerKind: UrnKind = {
  typeWord: 'worker',
  async resolveForCaller(ctx, { baseUrn }) {
    // #991: hrn:worker:<root>:<app-slug>:<worker-slug>.
    let id: string;
    try {
      ({ id } = await resolveWorkerRef(ctx.db, baseUrn));
    } catch {
      return null;
    }
    const worker = await ctx.db.worker.findUnique({
      where: { id },
      select: { appId: true },
    });
    if (!worker) return null;
    const app = await ctx.db.app.findUnique({ where: { id: worker.appId } });
    if (!app || app.deletedAt) return null;
    // #1149: a worker link opens the worker's PROFILE, so this is the
    // SHARED profile gate `worker(ref)` uses, not a hand-rolled copy
    // (AGENTS.md authorization invariants): any signed-in user, the App's
    // own key, impersonation bounded to the App's org. Narrow catch: only
    // the gate's denial reads as unresolvable.
    try {
      await requireWorkerProfileAccess(ctx, app);
    } catch (e) {
      if (!(e instanceof GraphQLError && e.extensions?.code === 'FORBIDDEN')) throw e;
      return null;
    }
    // A RETIRED worker still resolves: retirement never frees the name or
    // slug (cor:agt:020:02), and history — PR trailers, chat archives —
    // must keep resolving.
    return { kind: 'worker', id, organizationId: app.organizationId };
  },
};

export const grantKind: UrnKind = {
  typeWord: 'grant',
  async resolveForCaller(ctx, { baseUrn }) {
    // #3709 (cor:urn:010:01's Grant row, rulings:0255 item 9):
    // hrn:grant:<root>:<app-slug>:<grant-id> — a computed URN (no stored column),
    // with the App resolved BY REFERENCE (the rename alias map), so an App rename
    // never breaks a published grant URN. Behind the SAME gate as `grant(ref:)`:
    // a bound worker session in its own App, under the row scope of
    // src/lib/grants/read.ts. An unreadable grant answers exactly as a missing
    // one — null, never an error, no existence oracle (cor:api:140:02).
    let resolved: { id: string; appId: string };
    try {
      resolved = await resolveGrantRef(ctx.db, baseUrn);
    } catch (error) {
      // Only a name-resolution outcome is the uniform null; a fault propagates
      // (#2975, cor:api:260:01). A malformed or wrong-type URN names nothing
      // here — resolveUrn conceals what grant(ref:) refuses.
      if (!refNamesNothing(error)) throw error;
      return null;
    }
    const reader = await resolveGrantReader(ctx);
    if (!reader) return null;
    const grant = await getGrantForWorker(ctx.db, reader, resolved.id);
    if (!grant) return null;
    const app = await ctx.db.app.findUnique({
      where: { id: resolved.appId },
      select: { organizationId: true },
    });
    return { kind: 'grant', id: resolved.id, organizationId: app?.organizationId ?? null };
  },
};

export const aiconfKind: UrnKind = {
  typeWord: 'aiconf',
  async resolveForCaller(ctx, { baseUrn }) {
    // #3857 (V63): hrn:aiconf:... behind the config's own read gate, the
    // one `aiServiceConfig(ref:)` applies; an unreadable config answers
    // exactly as a missing one. Identity only: the key never rides along.
    const config = await readAiServiceConfigByUrn(ctx, baseUrn);
    if (!config) return null;
    // #3958: an org-owned config already carries its organization; the owner is read only when it does not.
    let organizationId: string | null = config.organizationId;
    if (organizationId == null) {
      const ref = aiConfigOwnerOf(config);
      organizationId = (await loadAiConfigOwners(ctx.db, [ref])).get(aiConfigOwnerKey(ref))?.organizationId ?? null;
    }
    return { kind: 'aiconf', id: config.id, organizationId };
  },
};

/** `platform`'s kinds as they load, in the order of `platform/lib/urnKinds.ts`, which states their words and flags. */
export const platformUrnKindArms: readonly UrnKind[] = [agentKind, eventcodeKind, appKind, apprunKind, appkeyKind, workerKind, grantKind, aiconfKind];
