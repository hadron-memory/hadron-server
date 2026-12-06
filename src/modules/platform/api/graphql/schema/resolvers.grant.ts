/**
 * #3789 (Grants S2a-read): `grant(ref:)` and `grants`. Read only, and only by a BOUND WORKER SESSION in its own App. #3800 adds `myGrants`: a signed-in PERSON's own grants across Apps. The row
 * scope lives in src/lib/grants/read.ts (to be shared with the run tool of #3710, which does not exist yet); this file is the CALLER gate, and a failed gate is an
 * empty page / null, never an error, so it discloses nothing and answers exactly as a missing row does.
 * Read only. The writers are `createGrant` (resolvers.grantCreate.ts) and the manager's surface (resolvers.grantManage.ts: `appGrants`, `revokeGrant`, `withdrawGrant`, #3711).
 */
import { appKeyCaller } from '../../../lib/appKeyScopes/scopes.js';
import { requirePersonAsThemselves } from '../../../../auth/lib/auth/personAsThemselves.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { getGrantForWorker, isManagerAudience, isPersonAudience, listGrantsForPerson, listGrantsForWorker, type GrantReader, type GrantView } from '../../../lib/grants/read.js';
import { composeGrantUrn, resolveGrantRef } from '../../../lib/entityRef/grantRef.js';
import { refNamesNothing } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { UrnNotQualifiedError, UrnParseError } from '../../../../../shared/lib/urn.js';
import { currentActor } from '../../../../../shared/lib/requestActor.js';
import { loadGrantSignatureStatuses, type GrantSignatureStatusView, type GrantSignatureView } from '../../../lib/signing/grantStatus.js';
import { recordedKeyRead, type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { countListOrOne } from '../../../../team/lib/hostOperations/hostKey.js';
import { loadApp, resolveTaskActor } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { resolveRevisionEditor } from '../../../../../composition/api/graphql/schema/resolvers.types.js';

/**
 * The worker this request is, in the App that worker belongs to, or null. A worker session driven by a person: not an App
 * key, not a run (a run carries an App and maybe a user but is not a session), not an impersonated session, and the worker
 * is live (not retired) in a live App the person can still drive (`resolveTaskActor`, the one gate every worker read shares).
 */
export async function resolveGrantReader(ctx: Context): Promise<GrantReader | null> {
  const bound = currentActor();
  if (!bound.workerId || !ctx.userId) return null;
  if (ctx.impersonation || appKeyCaller(ctx) || isRunPrincipal(ctx)) return null;
  const worker = await ctx.db.worker.findUnique({ where: { id: bound.workerId }, select: { appId: true } });
  if (!worker) return null;
  const app = await loadApp(ctx, worker.appId);
  if (!app) return null;
  const actor = await resolveTaskActor(ctx, app);
  if (!actor || actor.kind !== 'worker' || actor.workerId !== bound.workerId) return null;
  return { appId: app.id, workerId: bound.workerId };
}

/**
 * #3800: the person this request is, for their OWN grants across Apps, or null. A signed-in person (`ctx.userId`) acting as
 * themselves: not an App key, not a run, not an impersonated session, and not a worker session (a worker reads its own App's
 * grants through `grants`; a stand-in is not the person). The caller gate only; the row scope is `listGrantsForPerson`.
 */
export async function resolveGrantPerson(ctx: Context): Promise<string | null> {
  // The shared person gate (a bespoke one drifted, #3800 §10): a worker-bound session row, an ambiguous actor and a refused
  // binding are worker shapes too. An App key carries no userId (appKeyCaller), so it is refused as having no user.
  // Only the gate's OWN refusal (the sentinel below) is the empty page; an unexpected failure (a lookup outage) propagates,
  // so it never reads as "this person has no grants".
  const refusal = new Error('not a person');
  try {
    return await requirePersonAsThemselves(ctx, () => refusal);
  } catch (e) {
    if (e === refusal) return null;
    throw e;
  }
}

export const grantQueries = {
  grant: recordedKeyRead(async (_p: unknown, { ref }: { ref: string }, ctx: Context) => {
    const reader = await resolveGrantReader(ctx);
    if (!reader) return null;
    // #3709: the ref is a bare id or an `hrn:grant:<root>:<app-slug>:<grant-id>` URN —
    // identity first ({@link resolveGrantRef}, the App by reference through the rename
    // alias map), then the row scope. A well-formed URN naming nothing — another App's
    // grant, a foreign leaf, an App that no longer resolves — is the SAME null as a
    // missing id, never an error (no existence oracle, cor:api:140:02). A malformed or
    // wrong-type URN is the one typed input refusal on this surface (cor:api:140:01):
    // it propagates, and the boundary answers URN_NOT_QUALIFIED.
    let id: string;
    try {
      ({ id } = await resolveGrantRef(ctx.db, ref));
    } catch (error) {
      if (error instanceof UrnNotQualifiedError) throw error;
      // GrantNotFoundError (and only it, or a fault propagates — #2975, cor:api:260:01)
      // reads as names-nothing here.
      if (!refNamesNothing(error)) throw error;
      return null;
    }
    return getGrantForWorker(ctx.db, reader, id);
  }, countListOrOne),
  grants: recordedKeyRead(async (_p: unknown, { limit, offset }: { limit?: number | null; offset?: number | null }, ctx: Context) => {
    const reader = await resolveGrantReader(ctx);
    if (!reader) return { items: [], total: 0 };
    return listGrantsForWorker(ctx.db, reader, { take: clampListTake(limit), skip: Math.max(0, offset ?? 0) });
  }, (page) => page.items.length),
  myGrants: recordedKeyRead(async (_p: unknown, { limit, offset }: { limit?: number | null; offset?: number | null }, ctx: Context) => {
    const userId = await resolveGrantPerson(ctx);
    if (!userId) return { items: [], total: 0 };
    return listGrantsForPerson(ctx.db, userId, { take: clampListTake(limit), skip: Math.max(0, offset ?? 0) });
  }, (page) => page.items.length),
};

type StatusBatch = { pending: Map<string, Array<(v: GrantSignatureStatusView) => void>>; failures: Array<(e: unknown) => void> };
const statusBatches = new WeakMap<Context, StatusBatch>();

/**
 * #3649 slice D — the signatureStatus of every grant resolved in one tick of a request shares ONE load (the
 * Node.signatureStatus batch pattern, #1632), so a `grants` page pays per page, not per row. The parent grant was already
 * authorized by `grant(ref:)` / `grants` (worker audience) or `myGrants` (person audience, which gets no signature list: see the
 * field resolver below); this load is audience-blind and its value is never mutated.
 */
function loadGrantSignatureStatus(ctx: Context, grantId: string): Promise<GrantSignatureStatusView> {
  let batch = statusBatches.get(ctx);
  if (!batch) {
    const fresh: StatusBatch = { pending: new Map(), failures: [] };
    batch = fresh;
    statusBatches.set(ctx, fresh);
    setImmediate(() => {
      statusBatches.delete(ctx);
      void (async () => {
        try {
          const statuses = await loadGrantSignatureStatuses(ctx.db, [...fresh.pending.keys()]);
          for (const [id, waiters] of fresh.pending) for (const resolve of waiters) resolve(statuses.get(id)!);
        } catch (error) {
          for (const reject of fresh.failures) reject(error);
        }
      })();
    });
  }
  const target = batch;
  return new Promise((resolve, reject) => {
    const waiters = target.pending.get(grantId) ?? [];
    waiters.push(resolve);
    target.pending.set(grantId, waiters);
    target.failures.push(reject);
  });
}

export const grantFieldResolvers = {
  Grant: {
    /**
     * #3709 (cor:urn:010:01's Grant row, rulings:0255 item 9): the computed
     * `hrn:grant:<root>:<app-slug>:<grant-id>` URN — never stored, composed from the
     * App's CURRENT urn plus the row id (the leaf atom is the id, so the URN is 1:1 with
     * the row). After an App rename only the NEW spelling is emitted, while both
     * spellings keep resolving (the alias map, cor:urn:030). Null only when the stored
     * App urn cannot compose — a wrong URN is worse than none.
     */
    urn: (g: Pick<GrantView, 'appUrn' | 'id'>): string | null => {
      try {
        return composeGrantUrn(g.appUrn, g.id);
      } catch (error) {
        // Only the compose refusal — the stored App urn cannot form a grant URN — is
        // null ("a wrong URN is worse than none"). A bare catch cannot tell that from
        // a fault, and a fault must propagate (#2975, cor:api:260:01).
        if (!(error instanceof UrnParseError || error instanceof UrnNotQualifiedError)) throw error;
        return null;
      }
    },
    /** #3711 (V56): the revoker and the holder's departure are the MANAGER's. Read off the parent's own mark, so a worker's or a person's read of the same grant never carries them. */
    revokedByUserId: (g: { revokedBy?: string | null }) => (isManagerAudience(g) ? g.revokedBy ?? null : null),
    holderDepartedAt: (g: { holderDepartedAt?: Date | null }) => (isManagerAudience(g) ? g.holderDepartedAt ?? null : null),
    /** #3649 slice D (cor:acl:140:07): the grant's signatures, re-verified on this read. */
    signatureStatus: async (g: { id: string }, _: unknown, ctx: Context) => {
      const status = await loadGrantSignatureStatus(ctx, g.id);
      // #3800 P2-2: a person listing their OWN grants (myGrants) may be outside the App's Org; the signer's identity and
      // device are another tenant's person. Withheld on the PARENT's mark, AFTER the shared load, into a fresh object, so the
      // cached value and a worker's read of the same grant in the same request are untouched.
      return isPersonAudience(g) ? { state: status.state, integrityProblems: status.integrityProblems, signatures: [] } : status;
    },
  },
  GrantSignature: {
    /** cor:acl:140:08: a live person as handle and URN; an erased signer reads null (a deleted user). The sealed id is never echoed. */
    signer: (s: GrantSignatureView, _: unknown, ctx: Context) => resolveRevisionEditor(ctx, [s.signerId]),
  },
};
