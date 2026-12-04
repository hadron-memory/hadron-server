// App key scopes — #1749 (Tickers S3, epic #1659), cor:aut:010:03 and :04.
//
// Granted and revoked ONLY by whoever manages the App (cor:dmo:050:05, :12): a
// holder, a plain member, an App key and an impersonating caller are all refused.
// Both writes take the App's authority anchor EXCLUSIVELY, the same anchor an App
// key's reads hold shared, so a revocation either committed before a read or
// waits for it, and the key's next call is refused. A new key holds none, and a
// rotated key (`regenerateAppKey`) is a new key, so it starts with none.
//
// #1709: `host:operate` is granted FOR ONE HOST (cor:agt:070:04): the grant names
// the host, the row keeps it, and every host surface takes the host from it. A
// key operates as one host at a time: granting it for a second host is refused
// until the first is revoked. No other scope takes a host.

import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { actorManagesApp, inTaskWriteTx, loadApp, requireWritable, resolveTaskActor, taskError } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { managesApp } from '../../../lib/auth/appManagement.js';
import { requirePersonOnlyAct, type PersonOnlyAct } from '../../../../auth/lib/auth/personAsThemselves.js';
import { APP_KEY_SCOPES, APP_KEY_SCOPE_CATALOGUE, isAppKeyScope, type AppKeyScopeName } from '../../../lib/appKeyScopes/scopes.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { HOST_ID_PATTERN } from '../../../../team/lib/agentTasks/hosts.js';
import { appKeyHostUses, appKeyHostUsesPage } from '../../../../team/api/graphql/schema/resolvers.hostOperation.js';
import { type ActAdmission, type ActInstruction } from '../../../lib/auth/instructedAct.js';
import { admitAppManagement, requireInstructedActKeepingRuns, readActInstruction, callerIsWorkerSession, lockCallerSession } from './resolvers.instruction.js';
import { appendCredentialInstructionEvent } from '../../../../proj/lib/agentTasks/events.js';
import { isLiveTeamHost } from '../../../../team/lib/hostOperations/teamHosts.js';
import { tickBatch } from '../../../../team/api/graphql/schema/tickBatch.js';
import { composeAppKeyUrn } from '../../../lib/entityRef/appKeyRef.js';

/** #5225: the code only; the caller's id is not relayed (cor:api:140:01). */
const keyNotFound = (_id: string) => taskError('APP_KEY_NOT_FOUND', 'App key not found.');
const scopeForbidden = () => taskError('FORBIDDEN', 'Only whoever manages this App can change what its keys may do.');

/** The key and its App as the caller may see them: a key of an App they do not participate in does not exist. */
async function resolveKey(ctx: Context, id: string) {
  const key = typeof id === 'string' ? await ctx.db.appKey.findUnique({ where: { id } }) : null;
  const app = key ? await loadApp(ctx, key.appId) : null;
  const actor = app ? await resolveTaskActor(ctx, app) : null;
  if (!key || !app || !actor) throw keyNotFound(id);
  return { key, app, actor };
}

async function changeScope(
  ctx: Context,
  id: string,
  scope: string,
  /** Resolves to true when the call changed a row (a revoke of a scope the key does not hold changes nothing). */
  apply: (tx: Prisma.TransactionClient, keyId: string, scope: AppKeyScopeName, userId: string) => Promise<void | boolean>,
  hostId?: string | null,
  /** #3277: `grant.give` for grantAppKeyScope (person-only, cor:dmo:050:12). */
  personOnly?: PersonOnlyAct,
  /** #3311: revoking a scope is allowed on a holder's instruction (S6); only the revoke passes this. */
  revoke?: { instruction?: ActInstruction | null },
) {
  let resolved: Awaited<ReturnType<typeof resolveKey>>;
  try {
    resolved = await resolveKey(ctx, id);
  } catch (e) {
    // A worker session never learns whether a key exists: a missing key and one it may not act on answer alike.
    // Only the not-found answer is converted; an outage stays an outage.
    if (revoke && (e as { extensions?: { code?: string } }).extensions?.code === 'APP_KEY_NOT_FOUND' && await callerIsWorkerSession(ctx)) throw scopeForbidden();
    throw e;
  }
  const { key, app, actor } = resolved;
  // A worker session is admitted (or refused) before anything else about the key is told: an unknown scope or an
  // uninstalled App answers a refused worker as a missing key does.
  if (revoke && await callerIsWorkerSession(ctx)) await admitAppManagement(ctx, app, scopeForbidden, revoke.instruction);
  requireWritable(ctx, app);
  if (!isAppKeyScope(scope)) {
    throw new GraphQLError(`Unknown scope. The scopes are: ${APP_KEY_SCOPES.join(', ')}.`, { extensions: { code: 'BAD_USER_INPUT' } });
  }
  if (hostId !== undefined) checkHostArg(scope, hostId);
  await inTaskWriteTx(ctx, app, actor, () => keyNotFound(id), async (tx, txCtx, fresh) => {
    let admission: ActAdmission | null = null;
    if (revoke) {
      // #3311: a person as themselves, or their held worker on a validated instruction; judged on the holder.
      // The session row is fenced before the judgement, so a session end cannot commit between it and the write.
      await lockCallerSession(tx, txCtx.sessionId);
      admission = await requireInstructedActKeepingRuns(txCtx, fresh.id, revoke.instruction, () => managesApp(txCtx, fresh), readActInstruction, scopeForbidden);
    } else
    // Whoever manages the App, as a person: not a worker's session, not a key, not an impersonation.
    if (!(await actorManagesApp(txCtx, fresh, actor)) || actor.kind !== 'user') throw scopeForbidden();
    // #3277: giving a scope is giving a grant, person-only (hrn:node:hadronmemory.com:specs:cor:dmo:050:12, ruling
    // 0099 A): the one person gate also refuses a worker session found on the session row, an ambiguous actor and a
    // run principal, which the actor check above does not see. Same refusal.
    if (personOnly) await requirePersonOnlyAct(txCtx, personOnly, scopeForbidden);
    const live = await tx.appKey.findFirst({ where: { id: key.id, appId: fresh.id, revokedAt: null }, select: { id: true } });
    if (!live) throw keyNotFound(id);
    const changed = await apply(tx, key.id, scope, (txCtx.userId ?? actor.userId)!);
    if (revoke && admission && changed) await appendCredentialInstructionEvent(tx, { appId: fresh.id, admission, act: 'app-key.scope-revoke' });
  }, { lockMode: 'exclusive', ...(actor.kind === 'worker' ? { lockWorkerIds: [actor.workerId] } : {}) });
  return ctx.db.appKey.findUniqueOrThrow({ where: { id: key.id } });
}

export const appKeyScopeMutations = {
  grantAppKeyScope: (_: unknown, a: { id: string; scope: string; hostId?: string | null }, ctx: Context) =>
    changeScope(ctx, a.id, a.scope, async (tx, keyId, scope, userId) => {
      const hostId = APP_KEY_SCOPE_CATALOGUE[scope].requiresHostId ? a.hostId!.trim() : null;
      // #5259: a key operates only as a host joined to its App (hrn:node:hadronmemory.com:specs:cor:agt:070:01, Proposed).
      // The App's anchor is held exclusive, as joining and removing a host hold it, so the row cannot change under this.
      if (hostId !== null) {
        const { appId } = await tx.appKey.findUniqueOrThrow({ where: { id: keyId }, select: { appId: true } });
        if (!(await isLiveTeamHost(tx, appId, hostId))) throw hostNotFound();
      }
      await grantScopeRow(tx, { keyId, scope, userId, hostId });
    }, a.hostId ?? null, 'grant.give'),
  revokeAppKeyScope: (_: unknown, a: { id: string; scope: string; instruction?: ActInstruction | null }, ctx: Context) =>
    changeScope(ctx, a.id, a.scope, async (tx, keyId, scope, userId) => {
      const ended = await tx.appKeyScope.updateMany({
        where: { appKeyId: keyId, scope, revokedAt: null },
        data: { revokedAt: new Date(), revokedByUserId: userId },
      });
      return ended.count > 0;
    }, undefined, undefined, { instruction: a.instruction }),
};

/** #5259: the host has no live record in the App. The code only; the caller's host id is not relayed (#5168). */
export const hostNotFound = () => taskError('HOST_NOT_FOUND', 'Host not found.');

/**
 * #5259: the one writer of a scope grant, shared by `grantAppKeyScope` and `joinAgentTeamHost`, run after the door's
 * gate. One live row per key and scope: granting again changes nothing, and keeps the first grant's record. A key
 * operates as one host at a time (APP_KEY_SCOPE_HOST_CONFLICT).
 */
export async function grantScopeRow(
  tx: Prisma.TransactionClient,
  a: { keyId: string; scope: AppKeyScopeName; userId: string; hostId: string | null },
): Promise<void> {
  const have = await tx.appKeyScope.findFirst({ where: { appKeyId: a.keyId, scope: a.scope, revokedAt: null }, select: { id: true, hostId: true } });
  if (have && have.hostId !== a.hostId) {
    throw taskError(
      'APP_KEY_SCOPE_HOST_CONFLICT',
      `This key already operates as host ${have.hostId}. A host key reaches one host: revoke host:operate first, or use another key.`,
    );
  }
  if (!have) await tx.appKeyScope.create({ data: { id: generateId(), appKeyId: a.keyId, scope: a.scope, grantedByUserId: a.userId, hostId: a.hostId } });
}

/**
 * #1709: host:operate names exactly one host (cor:agt:070:04); no other scope takes one. #4489: the rule is read from
 * APP_KEY_SCOPE_CATALOGUE, the same row Query.appKeyScopeCatalogue publishes, so what a client is told and what a grant
 * enforces cannot drift.
 */
export function checkHostArg(scope: AppKeyScopeName, hostId: string | null): void {
  if (APP_KEY_SCOPE_CATALOGUE[scope].requiresHostId) {
    if (!hostId || !HOST_ID_PATTERN.test(hostId.trim())) {
      throw new GraphQLError(`${scope} is granted for one host: name it with hostId (a host token).`, { extensions: { code: 'BAD_USER_INPUT' } });
    }
  } else if (hostId != null) {
    throw new GraphQLError(`${scope} is not granted for a host; send no hostId.`, { extensions: { code: 'BAD_USER_INPUT' } });
  }
}

/** #4528: the stored bare urn of each App a request's keys belong to, one query per tick. */
const appUrnOf = tickBatch<string, string | null>(async (ctx, appIds) => {
  const apps = await ctx.db.app.findMany({ where: { id: { in: appIds } }, select: { id: true, urn: true } });
  return new Map(apps.map((a) => [a.id, a.urn]));
}, null);

export const appKeyScopeFieldResolvers = {
  AppKey: {
    /**
     * #4528 (hrn:node:hadronmemory.com:specs:cor:urn:010:01, App key row): `hrn:appkey:<root>:<app-slug>:<key-id>`,
     * computed on read from the App's CURRENT urn and the key's id through urn-lib's composer (never by hand), so after an
     * App rename only the new slug is emitted while the old one keeps resolving through the alias map. No gate of its
     * own: every door that returns an `AppKey` is already the key-list gate, and the URN carries nothing the object does
     * not (the App and the id). Non-null, so an App urn that cannot compose is a loud fault, never a made-up string.
     */
    urn: async (key: { id: string; appId: string }, _a: unknown, ctx: Context): Promise<string> => {
      const appUrn = await appUrnOf(ctx, key.appId);
      if (appUrn === null) throw new Error(`AppKey.urn: App ${key.appId} of key ${key.id} not found`);
      return composeAppKeyUrn(appUrn, key.id);
    },
    /**
     * The live scopes, for whoever manages the key's App. The key list is gated on managing, but an `AppKey` also reaches
     * callers through other fields (App.keys), which do not re-check: so this field does.
     */
    scopes: async (key: { id: string; appId: string }, _a: unknown, ctx: Context) => {
      const app = await ctx.db.app.findUnique({ where: { id: key.appId }, select: { id: true, organizationId: true, ownerUserId: true } });
      if (!app || !(await managesApp(ctx, app))) {
        throw taskError('FORBIDDEN', 'Only whoever manages this App can see what its keys may do.');
      }
      return ctx.db.appKeyScope.findMany({ where: { appKeyId: key.id, revokedAt: null }, orderBy: { grantedAt: 'asc' } });
    },
    /** #1709 — what the key did as a host (cor:agt:070:07). Gated the same way, for the same reason. */
    hostUses: (key: { id: string; appId: string }, a: { first?: number | null }, ctx: Context) => appKeyHostUses(key, a, ctx),
    hostUsesPage: (key: { id: string; appId: string }, a: { limit?: number | null; offset?: number | null }, ctx: Context) => appKeyHostUsesPage(key, a, ctx),
  },
  AppKeyScope: {
    grantedBy: (s: { grantedByUserId: string }) => s.grantedByUserId,
  },
};

/**
 * #4489: the closed scope list as data (hrn:node:hadronmemory.com:specs:cor:aut:010:03). Static platform metadata, no
 * tenant data, so any signed-in caller (a person or an App key) may read it; an anonymous caller may not.
 */
export const appKeyScopeQueries = {
  appKeyScopeCatalogue: async (_: unknown, __: unknown, ctx: Context) => {
    if (!ctx.userId && !ctx.appKeyId) {
      throw new GraphQLError('Authentication required', { extensions: { code: 'UNAUTHENTICATED' } });
    }
    return APP_KEY_SCOPES.map((scope) => ({ scope, ...APP_KEY_SCOPE_CATALOGUE[scope] }));
  },
};
