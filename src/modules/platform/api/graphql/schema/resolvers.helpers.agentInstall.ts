/**
 * Resolver helpers for installing an Agent into an App and removing it again.
 *
 * Moved verbatim out of `core/api/graphql/schema/resolvers.helpers.ts` (#6153): no file of `auth`, `core` or `shared` uses
 * them, and Agents and their installations are `platform`'s.
 */
import { AGENT_INCLUDE, type Context, refArgNotFoundError, requireOwnerOrOrgRole, requireReadableAgent, resolveReadableAgentRef, resolveRequiredRefArg } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { type Agent, Prisma } from '../../../../../generated/prisma/index.js';
import { AgentNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { GraphQLError } from 'graphql';
import { type InstallGrantRequestsReport, collectInstallGrantReport, emptyInstallGrantReport, newlyDerivedImports, writeInstallGrantRequests } from '../../../lib/grants/installRequests.js';
import { currentAgentOrgMember } from '../../../lib/auth/personalOrgAgentInstall.js';
import { endGrantsOfAgentsNoLongerInstalled, importedPairsOfParent } from '../../../lib/grants/agentInstallDeparture.js';
import { ensureAgentOrgGrant } from '../../../controller/operations/ensureAgentOrgGrant.js';
import { ensureAgentSubscription } from '../../../controller/operations/ensureAgentSubscription.js';
import { ensureInstallRegisterRows, removeRegisterRowsForUninstall } from '../../../../team/lib/registerInstall.js';
import { lockAppAgentCustomization, lockAppInstallation, readInstallBootPrompt, resolveAppInstallation } from '../../../lib/appInstallations.js';
import { planOrgAgentInstallGrant } from '../../../lib/auth/orgAgentInstallLicense.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';

/** #4142 (S6 chunk F) — the collapsed single-ref agent form (revokeAgentSubscription's pair is gone). */
export const resolveRequiredAgentRef = (
  db: Context['db'],
  ref?: string | null,
): Promise<string> =>
  resolveRequiredRefArg(db, (d, r) => resolveAgentRef(d, r), { ref, label: 'agent' });

/** #1148: one widened personal-install predicate; read concealment still comes from the canonical Agent gate. */
export async function requirePersonalAppAgentInstall(
  ctx: Context,
  agent: Pick<Agent, 'visibility' | 'deletedAt' | 'organizationId' | 'ownerUserId'> | null,
  ref: string,
  ownerUserId: string | null,
): Promise<void> {
  await requireReadableAgent(ctx, agent, ref);
  if (ownerUserId && agent && (agent.visibility === 'PUBLIC'
    || (agent.ownerUserId !== null && agent.ownerUserId === ownerUserId)
    || (agent.visibility === 'ORGANIZATION' && agent.organizationId
      && await currentAgentOrgMember(ctx.db, ownerUserId, agent.organizationId)))) return;
  throw new GraphQLError('A personal App may install only an Agent its owner qualifies for.', {
    extensions: { code: 'ORGANIZATION_MISMATCH' },
  });
}

/**
 * #1944 — {@link resolveReadableAgentRef} for the `agentRef` argument: an
 * Agent the caller can't read answers with that helper's own not-found
 * envelope (`refArgNotFoundError`), exactly as an absent one does there.
 * #4142 (S6 chunk F): the deprecated `agentId` alias dropped, so this takes
 * the collapsed single-ref form (`resolveRequiredAgentRef`'s blank-ref
 * refusal included).
 */
export async function resolveReadableAgentRefArg(
  ctx: Context,
  ref?: string | null,
): Promise<Agent> {
  const chosen = ref?.trim();
  const id = await resolveRequiredAgentRef(ctx.db, chosen);
  try {
    return await resolveReadableAgentRef(ctx, id);
  } catch (e) {
    if (!(e instanceof AgentNotFoundError)) throw e;
    throw refArgNotFoundError('agent', chosen!);
  }
}

// ─── 023-app-shape US1 — install/uninstall Agent core logic ────────────
//
// Shared by both the canonical mutations (`installAgentIntoApp` /
// `uninstallAgentFromApp`, returning Payload types) and the deprecated
// pre-023 mutations (`addAgentToApp` / `removeAgentFromApp`, returning
// `App`). Keeping the logic in one place prevents drift between the two
// surfaces.

export class DuplicateAppAgentError extends GraphQLError {
  constructor(appId: string, agentId: string) {
    super(`Agent ${agentId} is already installed in App ${appId}.`, {
      extensions: { code: 'DUPLICATE_APP_AGENT', appId, agentId },
    });
  }
}

export async function installAgentIntoAppCore(
  ctx: Context,
  // #789 / cor:api:140 — these are REFS (PK or URN), resolved below. Named
  // `*Ref` so the param name stops advertising a PK it never required.
  args: { appRef: string; agentRef: string; trainingMode?: boolean },
): Promise<{
  appId: string;
  agentId: string;
  /** #4175: what the install did with the Agent's grant requests. */
  grantRequests: InstallGrantRequestsReport;
  appAgent: {
    appId: string;
    agentId: string;
    app: unknown;
    agent: unknown;
    createdAt: Date;
    createdBy: string | null;
    updatedAt: Date | null;
    updatedBy: string | null;
  };
}> {
  // 007-entity-id-or-urn: appId + agentId may each be ID, bare URN, or
  // prefixed URN.
  const { id: resolvedAppId } = await resolveAppRef(ctx.db, args.appRef);
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
  // `resolveAppRef` already filters `deletedAt`. The `uninstalledAt`
  // case (spec 021 FR-026 — soft-uninstall) is a separate lifecycle
  // phase where the App row exists but write operations are rejected.
  if (app.uninstalledAt) {
    throw new GraphQLError('Cannot install Agent into an uninstalled App.', {
      extensions: { code: 'APP_UNINSTALLED', appId: resolvedAppId },
    });
  }
  // #551: installing is a member-level write on the App's org (CONTRIBUTOR+),
  // not an ADMIN-only action — any org member who can author App config can
  // install an Agent.
  //
  //
  // #952 asked for a non-`reader` AppMember fallback here, "matching
  // the staffing gate", so a team's own members can compose the roster.
  // NOT done, deliberately — the two operations are not symmetric:
  // castWorker only CASTS an agent that is already installed (nothing
  // pre-existing is revealed), whereas this one installs an EXISTING
  // Agent, and installing is itself a read grant. An installed Agent's system
  // memory becomes READ_ONLY in every App-context access map
  // (`foldAgentIntoAccessMap`), and the mutation payload returns the Agent
  // object, whose own definition fields (systemMemoryId /
  // memoryItems) are NOT field-gated — they rely on this object-level gate
  // (#551). An AppMember who is not an org member cannot read a non-PUBLIC org
  // Agent today (`Query.agent` requires org READER), so admitting them here
  // would hand them exactly that — the
  // findings:broadening-read-gate-leaks-nested-objects class. Widening this
  // needs a deliberate call on that exposure, not an inference from the
  // roster-composition use case.
  await requireOwnerOrOrgRole(ctx, app, 'CONTRIBUTOR');
  // #1946: the Agent is resolved only AFTER the App gate, so an outsider is
  // refused on the App whatever the ref names; resolving first answered a
  // real Agent and a guessed one differently.
  const { id: resolvedAgentId } = await resolveAgentRef(ctx.db, args.agentRef);
  const agent = await ctx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId } });
  // #756: an org-owned App and a user-owned App have DIFFERENT accessibility
  // rules, and the org comparison alone cannot express the second one. Both
  // `organizationId` columns are null for a user-owned App + a user-owned
  // Agent, so a bare `agent.organizationId !== app.organizationId` reads
  // `null !== null` ⇒ false and waves through another USER's non-PUBLIC agent
  // (leaking its definition via the returned AGENT_INCLUDE). Branch on the
  // App's ownership class instead, mirroring createApp's personal path.
  if (app.organizationId === null) {
    await requirePersonalAppAgentInstall(ctx,agent,args.agentRef,app.ownerUserId);
  }
  // Best-effort pre-check for the typed `DUPLICATE_APP_AGENT` error.
  // The race-safe fallback lives inside the transaction below — under
  // concurrent installs of the same (App, Agent), one of the two will
  // hit Prisma's P2002 unique-constraint error on the AppAgent PK and
  // we translate that to DuplicateAppAgentError there.
  const existing = await ctx.db.appAgent.findUnique({
    where: { appId_agentId: { appId: resolvedAppId, agentId: resolvedAgentId } },
    select: { appId: true },
  });
  if (existing) throw new DuplicateAppAgentError(resolvedAppId, resolvedAgentId);
  // The license, install and default Channel register row all mint authority.
  // Keep them in one transaction under the App owner's anchor, so a revoker
  // cannot return while a post-check grant is still waiting to commit.
  let currentAgentOwnerUserId: string | null = agent.ownerUserId;
  let autoProvisionOrgGrant = false;
  // #4175: what the install did with the agent's grant requests, reported in its result.
  let grantRequests: InstallGrantRequestsReport = emptyInstallGrantReport();
  const created = await withAuthorizedTx(
    ctx,
    [
      { kind: 'app', id: resolvedAppId },
      { kind: 'agent', id: resolvedAgentId },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(!app.organizationId && agent.organizationId ? [{kind:'org' as const,id:agent.organizationId}] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ],
    async (txCtx) => {
      const currentApp = await txCtx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
      const currentAgent = await txCtx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId } });
      currentAgentOwnerUserId = currentAgent.ownerUserId;
      if (currentApp.organizationId !== app.organizationId || currentApp.ownerUserId !== app.ownerUserId) {
        throw new Error('App ownership changed; retry the installation');
      }
      if (currentAgent.deletedAt) throw new Error('Agent not found');
      if (currentApp.uninstalledAt) {
        throw new GraphQLError('Cannot install Agent into an uninstalled App.', {
          extensions: { code: 'APP_UNINSTALLED', appId: resolvedAppId },
        });
      }
      await requireOwnerOrOrgRole(txCtx, currentApp, 'CONTRIBUTOR');
      const ownAgent = currentAgent.ownerUserId !== null && currentAgent.ownerUserId === currentApp.ownerUserId;
      if (currentApp.organizationId === null) {
        await requirePersonalAppAgentInstall(txCtx,currentAgent,args.agentRef,currentApp.ownerUserId);
      } else {
        // Check the grant while the org/Agent anchors are held. A concurrent
        // revoke must not race a cross-org installation past this decision.
        autoProvisionOrgGrant = await planOrgAgentInstallGrant(
          txCtx.db, currentApp.organizationId, resolvedAgentId, args.agentRef,
        );
      }
    },
    async (tx, txCtx) => {
      if (app.organizationId && autoProvisionOrgGrant) {
        await ensureAgentOrgGrant(tx, app.organizationId, resolvedAgentId);
      } else if (app.ownerUserId && currentAgentOwnerUserId !== app.ownerUserId) {
        await ensureAgentSubscription(tx, app.ownerUserId, resolvedAgentId);
      }
      if (args.trainingMode !== undefined) {
        await tx.app.update({
          where: { id: resolvedAppId },
          data: { trainingMode: args.trainingMode, updatedBy: ctx.userId ?? ctx.appId ?? ctx.clientId ?? null },
        });
      }
      await lockAppAgentCustomization(tx,resolvedAppId,resolvedAgentId);
      const prior = await lockAppInstallation(tx,resolvedAppId,resolvedAgentId);
      const inheritedPointer = prior?.installationKind === 'DERIVED'
        ? await readInstallBootPrompt(tx,resolvedAppId,resolvedAgentId) : null;
      // #4175: the imports this install newly derives are judged BEFORE the write (after it they all read as installed).
      const derivedImports = await newlyDerivedImports(tx, resolvedAppId, resolvedAgentId);
      let installed;
      try {
        installed = await tx.appAgent.create({
          data: { appId: resolvedAppId, agentId: resolvedAgentId, createdBy: ctx.userId ?? ctx.appId ?? ctx.clientId ?? null,
            ...(inheritedPointer ? {bootPromptNodeId:inheritedPointer.bootPromptNodeId,bootPromptUrn:inheritedPointer.bootPromptUrn}:{}),
          },
          include: { app: true, agent: { include: AGENT_INCLUDE } },
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          throw new DuplicateAppAgentError(resolvedAppId, resolvedAgentId);
        }
        throw e;
      }
      await ensureInstallRegisterRows(tx, resolvedAppId, {
        agentId: resolvedAgentId,
        createdBy: ctx.userId ?? ctx.appId ?? ctx.clientId ?? null,
      });
      // #4175 (cor:acl:140:01): the install turns the agent's grant requests (and each newly derived import's) into new pending grants.
      grantRequests = await writeInstallGrantRequests(tx, {
        // An agent already installed here by derivation (prior) is not newly installed by its row: it writes nothing (Byron).
        appId: resolvedAppId, agentIds: [...(prior ? [] : [resolvedAgentId]), ...derivedImports], triggeredByUserId: ctx.userId ?? null,
      });
      await collectInstallGrantReport(txCtx, grantRequests);
      return installed;
    },
    { afterLock: async (tx) => {
      await tx.$queryRaw`SELECT id FROM apps WHERE id = ${resolvedAppId} FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ${resolvedAgentId} FOR SHARE`;
    } },
  );
  return {
    appId: resolvedAppId,
    agentId: resolvedAgentId,
    appAgent: created,
    grantRequests,
  };
}

export async function uninstallAgentFromAppCore(
  ctx: Context,
  // #789 / cor:api:140 — refs, not PKs (resolved below).
  args: { appRef: string; agentRef: string },
): Promise<{ appId: string; agentId: string }> {
  const { id: resolvedAppId } = await resolveAppRef(ctx.db, args.appRef);
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
  // #551: symmetric with install — a CONTRIBUTOR+ member of the App's org can
  // uninstall an Agent (was ADMIN-only).
  await requireOwnerOrOrgRole(ctx, app, 'CONTRIBUTOR');
  // #1946: the Agent only after the App gate. The delete stays idempotent for
  // an Agent the caller can read; one they can't that isn't installed here
  // answers exactly as an absent one (an installed one is on the roster the
  // caller already sees).
  const { id: resolvedAgentId } = await resolveAgentRef(ctx.db, args.agentRef);
  const installedHere = await ctx.db.appAgent.findUnique({
    where: { appId_agentId: { appId: resolvedAppId, agentId: resolvedAgentId } },
    select: { agentId: true },
  });
  if (!installedHere) {
    await requireReadableAgent(ctx, await ctx.db.agent.findUnique({ where: { id: resolvedAgentId } }), args.agentRef);
  }
  // Idempotent delete — `deleteMany` returns a count, never throws on
  // absent rows. The (App, Agent, *) memories persist as orphans per
  // spec 023 FR-005.
  await withAuthorizedTx(
    ctx,
    [
      { kind: 'app', id: resolvedAppId },
      { kind: 'agent', id: resolvedAgentId },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ],
    async (txCtx) => {
      const current = await txCtx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
      if (current.organizationId !== app.organizationId || current.ownerUserId !== app.ownerUserId) {
        throw new Error('App ownership changed; retry the uninstall');
      }
      await requireOwnerOrOrgRole(txCtx, current, 'CONTRIBUTOR');
    },
    async (tx) => {
      const removedRow = await tx.appAgent.deleteMany({ where: { appId: resolvedAppId, agentId: resolvedAgentId } });
      // #3435: the delete is row-keyed. An Agent that is STILL installed by derivation (a direct import of an installed
      // Agent, #2168) has not left the App, so the App's own register rows naming it stay.
      // Hold the raw witnesses, then judge whether the App still has a usable
      // installation. A revoked derived witness must not retain register rows.
      await lockAppInstallation(tx, resolvedAppId, resolvedAgentId);
      if (!(await resolveAppInstallation(tx, resolvedAppId, resolvedAgentId)))
        await removeRegisterRowsForUninstall(tx, resolvedAppId, resolvedAgentId, ctx.userId ?? null);
      // #4172 (Holger ruling A, epic #1975): an agent left with no effective installation in this App has left it, so its grants
      // here end (first end stands; other Apps untouched). Judged on every call, so a retry also ends a stranded row. The agent
      // this one imports may have lost its only (derived) witness too: one level, derivation never recurses (D1).
      const importedHere = removedRow.count > 0 ? await importedPairsOfParent(tx, resolvedAgentId, [resolvedAppId]) : [];
      // #4180: the uninstalled agent records AGENT_UNINSTALLED; an agent it imported, which lost its derived install here, records
      // AGENT_IMPORTER_UNINSTALLED (it was not uninstalled itself).
      await endGrantsOfAgentsNoLongerInstalled(
        tx, [{ appId: resolvedAppId, agentId: resolvedAgentId }, ...importedHere], ctx.userId ?? null,
        (p) => (p.agentId === resolvedAgentId ? 'AGENT_UNINSTALLED' : 'AGENT_IMPORTER_UNINSTALLED'));
    },
    { lockMode: 'exclusive', afterLock: async (tx) => {
      // NO KEY UPDATE, not SHARE (#4210 F1): two uninstalls of different agents in one App delete their own app_agents rows and then
      // scan each other's FOR SHARE; the fence makes the second wait before it deletes anything.
      await tx.$queryRaw`SELECT id FROM apps WHERE id = ${resolvedAppId} FOR NO KEY UPDATE`;
    } },
  );
  return { appId: resolvedAppId, agentId: resolvedAgentId };
}
