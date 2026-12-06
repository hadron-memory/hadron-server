/**
 * #6153: `Query.effectiveAccess`, moved verbatim out of `auth`'s org and user query map. It answers what a principal
 * may do with a memory, a node, an App or an Agent, so it needs `core` and `platform`; `auth` is to import nothing
 * from above. `composition` spreads this map directly after `orgQueries`.
 */
import { type Context, canOpenMemoryRecordById, isMemoryReadableCached, requireAppRead } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { GraphQLError } from 'graphql';
import { UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { callerCanAudit, computeEffectiveAccess, resolveResource as resolveAccessResource, type ResolvedResource } from '../../../../core/lib/auth/effectiveAccess.js';
import { parseUrnInput } from '../../../../../shared/lib/urn.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { resolveMemoryRef } from '../../../../core/lib/entityRef/memoryRef.js';
import { resolveNodeRef } from '../../../../core/lib/entityRef/nodeRef.js';
import { resolveOrgRef } from '../../../../auth/lib/entityRef/orgRef.js';
import { resolveUserRef } from '../../../../auth/lib/entityRef/userRef.js';
import { thresholdRoles } from '../../../../auth/lib/auth/billingRole.js';
import { agentQueries } from './resolvers.query.agent.js';
import { isAuthorizationDenial } from '../../../../auth/lib/auth/isAuthorizationDenial.js';
import { orgQueries } from '../../../../auth/api/graphql/schema/resolvers.query.org.js';

/**
 * May this caller OPEN the resolved resource? (`cor:acl:060:01`, amended
 * 2026-09-26; #1381.) A resource the caller cannot open answers the audit's
 * `NOT_FOUND` exactly as an unresolvable reference does.
 *
 * Answered by each kind's OWN read gate, never a copy of it:
 *  - memory → the record gate (`cor:api:140:03`: a caller who can open the
 *    record already knows the memory exists);
 *  - node → the node-content gate of its memory, the line `Query.node` draws;
 *  - every other kind → that kind's find-one query (`agent(ref:)`, …), or for
 *    an App the gate `app(ref:)` applies once resolved. `null`, or an ordinary
 *    authorization denial, means "cannot open"; any other error propagates.
 *
 * Deliberately NOT the audit's own `canRead`: that reports grants, and a
 * resource can be openable without one (a PUBLIC agent, for instance).
 */
async function callerCanOpenResource(ctx: Context, resolved: ResolvedResource): Promise<boolean> {
  if (resolved.kind === 'memory') return canOpenMemoryRecordById(ctx, resolved.memory.id);
  if (resolved.kind === 'node') return isMemoryReadableCached(ctx, resolved.memory.id);
  const findOne = async (): Promise<unknown> => {
    switch (resolved.kind) {
      case 'app':
        // The App query's OWN gate, applied to the already-resolved (live) App
        // — not the query itself, whose resolution step swallows EVERY error
        // into null and would turn an outage into "not found" (@codex /
        // @copilot, PR #1383).
        await requireAppRead(ctx, resolved.app);
        return resolved.app;
      case 'agent':
        return agentQueries.agent(null as never, { ref: resolved.agent.id }, ctx);
      case 'aiServiceConfig':
        return agentQueries.aiServiceConfig(null as never, { ref: resolved.config.id }, ctx);
      case 'organization':
        return orgQueries.organization(null as never, { ref: resolved.org.id }, ctx);
      case 'user':
        return orgQueries.user(null as never, { ref: resolved.user.id }, ctx);
    }
  };
  try {
    return (await findOne()) != null;
  } catch (error) {
    if (isAuthorizationDenial(error)) return false;
    throw error;
  }
}

export const effectiveAccessQueries = {
    effectiveAccess: async (
      _: unknown,
      { user, resource }: { user: string; resource: string },
      ctx: Context,
    ) => {
      // Subject — the user whose access we are auditing. Accepts a User id OR a
      // `hrn:user:<handle>` URN (spec cor:urn:010:01), resolved via the same
      // resolveUserRef the `resource` side uses. Unknown / soft-deleted subject
      // → NOT_FOUND.
      let subjectUser: Awaited<ReturnType<typeof ctx.db.user.findUnique>> = null;
      try {
        const { id: subjectId } = await resolveUserRef(ctx.db, user);
        subjectUser = await ctx.db.user.findUnique({ where: { id: subjectId } });
      } catch (e) {
        // Only a genuine miss collapses to NOT_FOUND. A malformed URN
        // (UrnNotQualifiedError → URN_NOT_QUALIFIED) and unexpected DB/runtime
        // errors must propagate, not be masked as a misleading NOT_FOUND.
        if (!(e instanceof UserNotFoundError)) throw e;
        subjectUser = null;
      }
      if (!subjectUser) {
        throw new GraphQLError('User not found', { extensions: { code: 'NOT_FOUND' } });
      }

      // Resolve the resource ref (id or fully-qualified URN). Dispatches on
      // URN type exactly like resolveUrn; a bare id falls through to
      // AiServiceConfig (the only URN-less kind). Unresolvable → NOT_FOUND.
      const resolved = await resolveAccessResource(ctx.db, resource, {
        parseType: (ref) => parseUrnInput(ref).type,
        resolveMemoryRef,
        resolveNodeRef,
        resolveAppRef,
        resolveAgentRef,
        resolveOrgRef,
        resolveUserRef,
      });
      if (!resolved) {
        throw new GraphQLError('Resource not found', { extensions: { code: 'NOT_FOUND' } });
      }

      // Admin impersonation: the read-only session may audit ONLY resources
      // owned by its shared org — never identity-scoped resources (user-owned,
      // personal/private — even the target's own) and never other orgs'. This
      // runs before the self-audit shortcut below, which would otherwise let
      // the impersonated context (userId = target) self-audit out of scope.
      if (ctx.impersonation) {
        const impOrgId = ctx.impersonation.orgId;
        const resourceOrgId =
          resolved.kind === 'memory' || resolved.kind === 'node'
            ? resolved.memory.ownerUserId === null &&
              resolved.memory.class !== 'personal' &&
              resolved.memory.class !== 'private'
              ? resolved.memory.organizationId
              : null
            : resolved.kind === 'app'
              ? resolved.app.ownerUserId === null
                ? resolved.app.organizationId
                : null
              : resolved.kind === 'agent'
                ? resolved.agent.ownerUserId === null
                  ? resolved.agent.organizationId
                  : null
                : resolved.kind === 'organization'
                  ? resolved.org.id
                  : resolved.kind === 'aiServiceConfig'
                    ? resolved.config.organizationId
                    : null;
        if (resourceOrgId !== impOrgId) {
          throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
        }
      }

      // cor:acl:060:01 (amended 2026-09-26, #1381): a resource the caller cannot
      // open answers exactly as the unresolvable one above — for a memory or a
      // node in one, whoever the caller is (cor:api:140:03); for any other kind,
      // on a self-audit. Checked BEFORE the caller gate, so "NOT_FOUND before
      // FORBIDDEN" covers the unopenable case too. The cost, accepted by the
      // ruling: a user who knows a URN can't use the audit to learn why they
      // can't reach it — attempting the operation now says "not found" too.
      //
      // AFTER the impersonation gate above, deliberately: that gate is #875's
      // own scoped refusal for a platform admin's support session, which the
      // amendment does not address and which no outsider can reach.
      const auditsSelf = !!ctx.userId && subjectUser.id === ctx.userId;
      const memoryShaped = resolved.kind === 'memory' || resolved.kind === 'node';
      // #1946: an Agent too, whoever is audited: a cross-subject audit of an
      // Agent the caller can't open used to answer FORBIDDEN (callerCanAudit)
      // where an absent one answers NOT_FOUND, an existence oracle.
      const concealed = memoryShaped || resolved.kind === 'agent';
      if ((concealed || auditsSelf) && !(await callerCanOpenResource(ctx, resolved))) {
        throw new GraphQLError('Resource not found', { extensions: { code: 'NOT_FOUND' } });
      }
      // Who may CALL this — the same visibility bar as the underlying grant
      // tables. A non-privileged caller gets FORBIDDEN, never a silent empty
      // result, so the audit command can't probe access it isn't allowed to.
      //
      // Self-audit is always allowed (issue #364): a user auditing their OWN
      // effective access learns nothing they couldn't already infer by trying
      // the operation, so there's no info-leak. Every other (cross-subject)
      // case stays gated by callerCanAudit exactly as before.
      if (
        !auditsSelf &&
        !(await callerCanAudit(ctx.db, { userId: ctx.userId, roles: thresholdRoles(ctx.roles) }, resolved))
      ) {
        throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
      }

      const result = await computeEffectiveAccess(
        ctx.db,
        // #5012: BILLING grants no effective access; the shared Subject type names the four threshold roles.
        { id: subjectUser.id, roles: thresholdRoles(subjectUser.roles) ?? [] },
        resolved,
        ctx.impersonation ? { restrictOrgId: ctx.impersonation.orgId } : undefined,
      );
      // Attach the loaded User row so the User field resolvers work off it.
      return { ...result, user: subjectUser };
    },
};
