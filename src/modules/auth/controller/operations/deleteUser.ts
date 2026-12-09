import { randomBytes } from 'crypto';
import { generateId } from '../../../../shared/lib/id.js';
import { encryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { assertOwnerLimitSnapshotFresh, deleteOwnerLimits, logOwnerLimitChanges, type OwnerLimitChange } from '../../lib/ownerLimits/changes.js';
import { releasePrincipal } from '../../lib/principal/mintPrincipal.js';
import { softDeleteOrganizationCore } from './softDeleteOrganization.js';
import { authNeeds, type AfterCommit } from '../../needs.js';
import { assertIssuerInvitationSnapshotFresh, revokeOrgInvitationsByIssuer } from '../../lib/auth/revokeOrgInvitations.js';
import { AuthoritySnapshotStale, lockAuthorityAnchors } from '../../lib/auth/authorityAnchors.js';
import { retryOnDeadlock, retryOnSerializationFailure } from '../../../../shared/lib/serializableRetry.js';
import { forbiddenError } from '../../../../shared/lib/refusals.js';

/**
 * Thrown when account deletion is blocked because the target is the only
 * active OWNER of one or more organizations that still have OTHER active
 * members (issue #662). Carries the blocking orgs so the GraphQL layer can
 * surface them in `extensions` — the portal shows "transfer ownership first".
 */
export class SoleOrgOwnerError extends Error {
  constructor(public readonly organizations: ReadonlyArray<{ id: string; name: string }>) {
    super(
      'Cannot delete this account: it is the only active owner of one or more ' +
        'organizations that still have other members. Transfer ownership first.',
    );
    this.name = 'SoleOrgOwnerError';
  }
}

export interface DeleteUserAccountArgs {
  /** The account being deleted (already resolved + authorized by the caller). */
  targetUserId: string;
  /** The authenticated actor (self, or a platform admin deleting another user). */
  actorUserId: string;
  /**
   * #1647 (cor:aut:020:03): the validated reason (trimmed, 1-500 code points) for a platform admin erasing ANOTHER
   * user. When present, the audit row and the notice intent commit in the deletion's own transaction. Self-service
   * deletion passes none and writes neither.
   */
  reason?: string;
}

/**
 * A SERIALIZABLE delete can retain a pre-anchor snapshot of grants inserted
 * by a writer that committed while the delete waited. Those rows would be
 * skipped by the sweeps below. Compare the grant identities with a fresh
 * connection while the target-user anchor excludes new participating writes.
 */
async function assertUserGrantSnapshotFresh(
  tx: Prisma.TransactionClient,
  db: PrismaClient,
  userId: string,
): Promise<void> {
  const grants = Prisma.sql`
    SELECT grant_key FROM (
      SELECT 'key:' || id AS grant_key FROM user_api_keys WHERE user_id = ${userId} AND revoked_at IS NULL
      UNION ALL SELECT 'principal:' || id FROM principal_grants WHERE principal_id = ${userId}
      UNION ALL SELECT 'share:' || memory_id || ':' || grantee_id FROM memory_shares
        WHERE grantee_id = ${userId} OR grantor_id = ${userId}
      UNION ALL SELECT 'member:' || memory_id FROM memory_members WHERE user_id = ${userId}
      UNION ALL SELECT 'app-member:' || app_id FROM app_members WHERE user_id = ${userId}
      UNION ALL SELECT 'agent-sub:' || agent_id FROM agent_subscriptions WHERE user_id = ${userId}
      UNION ALL SELECT 'connection:' || id FROM exchange_connections WHERE user_id = ${userId}
      UNION ALL SELECT 'connection-grant:' || id FROM connection_grants WHERE granted_by_user_id = ${userId}
      UNION ALL SELECT 'grant:' || id FROM grants WHERE user_id = ${userId}
      UNION ALL SELECT 'code:' || id FROM auth_codes WHERE user_id = ${userId}
    ) AS user_grants ORDER BY grant_key`;
  const snapshot = await tx.$queryRaw<Array<{ grant_key: string }>>(grants);
  const fresh = await db.$queryRaw<Array<{ grant_key: string }>>(grants);
  if (snapshot.length !== fresh.length ||
      snapshot.some((row, index) => row.grant_key !== fresh[index].grant_key)) {
    throw new AuthoritySnapshotStale();
  }
}
/**
 * Self-serve account deletion (issue #662; Apple App Store 5.1.1(v) + GDPR
 * erasure posture). One SERIALIZABLE transaction (the org-owner blocking check
 * is count-then-act — conventions:count-then-act-serializable-txn) that:
 *
 * 1. **Org memberships (auto-resolve policy):**
 *    - target is the sole active OWNER of a live org with OTHER active members
 *      and no other active OWNER ⇒ that org BLOCKS deletion; ALL blockers are
 *      collected and thrown as {@link SoleOrgOwnerError} (nothing committed);
 *    - target is the ONLY active member ⇒ the org is soft-deleted via the same
 *      cascade `deleteOrganization` uses ({@link softDeleteOrganizationCore});
 *    - otherwise the membership row is soft-deleted (deletedAt/deletedBy, the
 *      platform-wide OrgMember revocation shape).
 * 2. **Hard-erases owned data** (true erasure): personal/private memories
 *    (`Memory.userId`), user-owned tenant memories/Apps/Agents (spec 047
 *    `ownerUserId`), relying on the DB-level `ON DELETE CASCADE` chains that
 *    every existing hard-delete path (URN reclaim, anonymous-memory janitor)
 *    already uses. `AgentImport.importedAgent` is `ON DELETE RESTRICT`, so
 *    import edges onto the target's agents are removed first; Apps go before
 *    Memories so app-scoped memories fall to the App cascade; Agents go before
 *    Memories so their system memories (owned rows, no FK) delete cleanly.
 *    Asset object-store keys for EVERY doomed memory (app-scoped and
 *    user-owned alike) are collected before the first of those deletes —
 *    a key exists only on its Asset row, so any cascade that fires first
 *    strands the bytes permanently.
 * 3. **Credentials + linked accounts:** UserApiKeys are REVOKED (audit rows
 *    kept, `revokedAt` — auth already rejects revoked keys and deleted users);
 *    live SignIn roots are ENDED (`endedAt` + `endReason: account-deleted`, rows
 *    kept as the lineage the revoked keys point at, #5574, cor:aut:020:03; a root
 *    ended earlier keeps its original reason);
 *    Sessions, AuthCodes, AuthHandoffCodes, ExchangeConnections (provider
 *    tokens; their ConnectionGrants cascade), grantor-side ConnectionGrants,
 *    PrincipalGrants, MemoryShares (granted and received), MemoryMembers,
 *    AppMembers, AgentSubscriptions, DashboardWidgets, DashboardWidgetPresets,
 *    user-owned MemoryConfigTemplates (with their rules), PendingSetup, and
 *    user-scoped Secrets are deleted.
 * 4. **Scrubs + soft-deletes the User row:** identity/PII fields nulled, the
 *    handle replaced with a fresh non-identifying `deleted-<12 hex>` value (so
 *    the old handle frees up under the case-insensitive unique index), the
 *    pool principal released (#692 tombstone — the old root name stays
 *    reserved, never re-mintable as someone else). The row itself is KEPT
 *    (deletedAt/deletedBy) for FK integrity of retained billing/audit rows
 *    (UsageEvents, NodeRevisions, audit actor columns).
 *
 * Deleted users can no longer authenticate: both credential paths key on
 * `User.deletedAt` (src/middleware/auth.ts) and every key is revoked anyway.
 *
 * #6153: `auth` owns this transaction and its order. The statements on the tables of the modules above (`billing`,
 * `core`, `platform`) are asked for through `auth`'s slots, each at the place the statements had before
 * (`../../needs.ts`, "Deleting an owner"); `deleteUserStatementOrder6153.test.ts` holds the whole sequence.
 */
export async function deleteUserAccount(
  db: PrismaClient,
  { targetUserId, actorUserId, reason }: DeleteUserAccountArgs,
): Promise<void> {
  // One immutable op id per call, minted OUTSIDE both retries so a serialization or deadlock retry reuses it.
  const auditId = generateId();
  // Resolve org domains before opening the SERIALIZABLE transaction so every
  // authority anchor precedes its row locks. A fresh cross-connection check
  // after the anchors retries with the complete set if membership changed.
  // The shared retry includes jitter for both P2034 and stale snapshots.
  //
  // #4690 (#3851's finding): two concurrent erasures of people whose grants are crossed deadlock in the grant writes
  // (the issuer and requester UPDATEs and endHeldGrants all lock grant rows), and Postgres aborts one with 40P01. A
  // deadlock aborts the WHOLE transaction and nothing here has an effect outside the database before commit (every
  // helper runDeletionTxn calls takes `tx`; the asset purge, tool-connection teardown and deletion notice run below,
  // after commit), so the attempt is re-run: retryOnDeadlock wraps the scope read and the transaction, so every attempt
  // re-reads the membership scope, takes its locks again and re-judges under them (a target the winner already erased
  // refuses "User not found", never erases twice). It is nested inside the serialization retry, so
  // isSerializationFailure is not widened for any other caller (#4318).
  const { afterConnections, afterOrganizations, afterOwnedData, limitChanges } = await retryOnSerializationFailure(() => retryOnDeadlock(async () => {
    const membershipScope = (await db.orgMember.findMany({
      where: { userId: targetUserId, deletedAt: null },
      select: { organizationId: true },
    })).map((m) => m.organizationId).sort();
    return runDeletionTxn(db, targetUserId, actorUserId, membershipScope, reason === undefined ? null : { auditId, reason });
  }));
  // AFTER the commit, what the fillers left to be done outside the database (external I/O must not ride a retried
  // SERIALIZABLE body). Each is fire-and-forget: the DB effect is already durable, a dead tool or object store must
  // log, not fail. In this order: the provider-sidecar teardown of the person's connections; #4828, the Telegram and
  // Slack registrations of the organizations that died with the account; the files of the deleted memories.
  afterConnections();
  for (const afterOrganization of afterOrganizations) afterOrganization();
  logOwnerLimitChanges(actorUserId, limitChanges);
  afterOwnedData();
  // #1647: hand the committed notice intent to the sender. Post-commit and best-effort; the recurring loop resumes
  // anything this misses (a restart included). Tests drive `processUserDeletionNotices` with a stub sender instead.
  if (reason !== undefined && process.env.NODE_ENV !== 'test') {
    void import('../../jobs/sendUserDeletionNotices.js').then((m) => m.processUserDeletionNotices(db)).catch((err) => {
      console.error('[user-deletion-notice] post-commit send failed:', err);
    });
  }
}

/**
 * The single SERIALIZABLE deletion transaction {@link deleteUserAccount} retries,
 * on a serialization failure (P2034 / raw 40001) and on a deadlock (raw 40P01,
 * #4690); each attempt re-runs this whole body. Locks the target's User row up
 * front (`FOR UPDATE`) so two concurrent deletions of the same account serialize
 * instead of double-firing the cascades, and re-checks liveness under the lock.
 */
async function runDeletionTxn(
  db: PrismaClient,
  targetUserId: string,
  actorUserId: string,
  membershipScope: string[],
  audit: { auditId: string; reason: string } | null,
): Promise<{
  /** The teardown of the person's tool connections at the tools (`erasePersonConnections`), started post-commit. */
  afterConnections: AfterCommit;
  /** #4828: the chat tool teardown of each sole-member organization deleted with the account, started post-commit. */
  afterOrganizations: AfterCommit[];
  /** #5009: the owner-limit rows removed with the account and its sole-member organizations, logged post-commit. */
  limitChanges: OwnerLimitChange[];
  /** The purge of the deleted memories' file bytes (`erasePersonOwnedData`), started post-commit. */
  afterOwnedData: AfterCommit;
}> {
  return db.$transaction(
    async (tx) => {
      const now = new Date();
      await lockAuthorityAnchors(tx, [
        ...membershipScope.map((id) => ({ kind: 'org' as const, id })),
        { kind: 'user', id: targetUserId },
        { kind: 'user', id: actorUserId },
      ], 'exclusive');
      const freshScope = (await db.orgMember.findMany({
        where: { userId: targetUserId, deletedAt: null },
        select: { organizationId: true },
      })).map((m) => m.organizationId).sort();
      if (freshScope.length !== membershipScope.length ||
          freshScope.some((id, i) => id !== membershipScope[i])) {
        throw new AuthoritySnapshotStale();
      }
      if (actorUserId !== targetUserId) {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${actorUserId} FOR SHARE`;
        const actor = await tx.user.findUnique({ where: { id: actorUserId }, select: { roles: true, deletedAt: true } });
        if (!actor || actor.deletedAt || !actor.roles.some((r) => r === 'ADMIN' || r === 'OWNER')) {
          throw forbiddenError();
        }
      }
      // Lock + liveness re-check under the lock (mergeUsers precedent):
      // resolution happened in the GraphQL layer, so a concurrent delete
      // could otherwise slip between resolve and act.
      const locked = await tx.$queryRaw<{ principal_id: string | null }[]>`
        SELECT principal_id FROM users
        WHERE id = ${targetUserId} AND deleted_at IS NULL FOR UPDATE
      `;
      if (locked.length === 0) throw new Error('User not found');
      // #5352 (hrn:node:hadronmemory.com:specs:cor:dmo:170:08): this SERIALIZABLE snapshot predates the lock, so a ledger append that
      // committed meanwhile would be missed by the clear below; with the row held no new entry can name the person. Stale: retried.
      await authNeeds.use('ownerLedgerSnapshotFresh')(tx, db, { userId: targetUserId });
      await assertUserGrantSnapshotFresh(tx, db, targetUserId);
      await assertOwnerLimitSnapshotFresh(tx, db, [{ userId: targetUserId }, ...membershipScope.map((organizationId) => ({ organizationId }))]);
      for (const orgId of membershipScope) {
        await tx.$queryRaw`
          SELECT id FROM org_members
          WHERE organization_id = ${orgId} AND user_id = ${targetUserId} FOR UPDATE`;
        await assertIssuerInvitationSnapshotFresh(tx, db, orgId, targetUserId);
      }

      // Question containment for every memory the cascades erase (`core`; nothing is written before this).
      await authNeeds.use('beforePersonMemoriesErased')(tx, targetUserId);

      // ── 1. Org memberships ──────────────────────────────────────────
      const memberships = await tx.orgMember.findMany({
        where: { userId: targetUserId, deletedAt: null },
        select: {
          organizationId: true,
          role: true,
          organization: { select: { id: true, name: true, deletedAt: true } },
        },
      });
      // Memberships in already-soft-deleted orgs never block and never
      // re-delete the org — they just get the membership soft-delete below.
      const liveMemberships = memberships.filter((m) => !m.organization.deletedAt);

      const blockers: { id: string; name: string }[] = [];
      const soleMemberOrgIds: string[] = [];
      for (const m of liveMemberships) {
        const otherMembers = await tx.orgMember.count({
          where: { organizationId: m.organizationId, userId: { not: targetUserId }, deletedAt: null },
        });
        if (otherMembers === 0) {
          // Only active member (any role) — the org dies with the account.
          soleMemberOrgIds.push(m.organizationId);
          continue;
        }
        if (m.role === 'OWNER') {
          const otherOwners = await tx.orgMember.count({
            where: {
              organizationId: m.organizationId,
              userId: { not: targetUserId },
              role: 'OWNER',
              deletedAt: null,
            },
          });
          if (otherOwners === 0) blockers.push({ id: m.organization.id, name: m.organization.name });
        }
      }
      // Collect ALL blockers before throwing so the portal can list every org
      // that needs an ownership transfer in one round trip. The throw rolls
      // the whole transaction back — NOTHING is deleted.
      if (blockers.length > 0) throw new SoleOrgOwnerError(blockers);

      const afterOrganizations: AfterCommit[] = [];
      const limitChanges: OwnerLimitChange[] = [];
      for (const orgId of soleMemberOrgIds) {
        // #5352: the organization row FOR UPDATE (the lock softDeleteOrganizationCore takes) BEFORE the snapshot check, for the
        // reason given at the person's check above.
        await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE`;
        await authNeeds.use('ownerLedgerSnapshotFresh')(tx, db, { organizationId: orgId });
        afterOrganizations.push(await softDeleteOrganizationCore(tx, orgId, actorUserId, undefined, limitChanges));
      }
      // Soft-delete every remaining live membership row (the platform-wide
      // OrgMember revocation shape — removeOrgMember; audit tuple persists).
      await tx.orgMember.updateMany({
        where: { userId: targetUserId, deletedAt: null },
        data: { deletedAt: now, deletedBy: actorUserId },
      });
      for (const orgId of membershipScope) {
        await revokeOrgInvitationsByIssuer(tx, orgId, targetUserId, actorUserId);
      }

      // ── 2. Hard-erase owned data (FK-safe order) ────────────────────
      // `platform` and `core`: the person's Apps, runs, counters, castings and Agents, then their memories, with the
      // file keys of every doomed memory collected first (`platform/controller/operations/erasePersonData.ts`).
      const afterOwnedData = await authNeeds.use('erasePersonOwnedData')(tx, targetUserId);

      // ── 3. Credentials + linked accounts ────────────────────────────
      // Keys are REVOKED, not deleted (issuance audit trail); revoked keys and
      // deleted users both fail auth identically (src/middleware/auth.ts).
      await tx.userApiKey.updateMany({
        where: { userId: targetUserId, revokedAt: null },
        data: { revokedAt: now },
      });
      // #5574 (cor:aut:020:03, immediate credential cutoff): END the target's live sign-in roots in this
      // transaction, so a self-contained token naming one stops authenticating with the deletion rather than at
      // its natural expiry. Ended, not deleted: revoked keys (kept for audit) still point at the root. The
      // `endedAt: null` filter leaves an earlier end (e.g. `passkey-cancelled`) as it was; the sign_ins guard
      // makes an ended row immutable.
      await tx.signIn.updateMany({
        where: { userId: targetUserId, endedAt: null },
        data: { endedAt: now, endReason: 'account-deleted' },
      });
      // #1050: the worker names this person held are released, and the person's sessions go (`platform`).
      await authNeeds.use('releasePersonHoldsAndSessions')(tx, targetUserId);
      await tx.authCode.deleteMany({ where: { userId: targetUserId } });
      await tx.authHandoffCode.deleteMany({ where: { userId: targetUserId } });
      // Provider mailbox/calendar/drive connections and the grants on them (`platform`); the tools' side goes post-commit.
      const afterConnections = await authNeeds.use('erasePersonConnections')(tx, targetUserId);
      await tx.principalGrant.deleteMany({ where: { principalId: targetUserId } });
      // Shares and memberships of memories that survive, App memberships, subscriptions, the dashboard, config
      // templates and pending setups (`platform` and `core`), then the person's own secrets.
      await authNeeds.use('erasePersonMemberships')(tx, targetUserId);
      await authNeeds.use('deleteOwnerSecrets')(tx, 'user', targetUserId);
      limitChanges.push(...(await deleteOwnerLimits(tx, { userId: targetUserId }, 'owner-deleted')));

      // ── 3b. #1647: audit + notice intent, in THIS transaction ───────
      // Read the address BEFORE the scrub nulls it. The audit and the intent commit with the erasure or not at all;
      // the address is encrypted in the intent and never copied into the audit text.
      if (audit) {
        const before = await tx.user.findUnique({ where: { id: targetUserId }, select: { email: true } });
        const email = before?.email?.trim();
        await tx.userDeletionAudit.create({
          data: { id: audit.auditId, actorUserId, targetUserId, reason: audit.reason, completedAt: now },
        });
        await tx.userDeletionNotice.create({
          data: {
            auditId: audit.auditId,
            status: email ? 'PENDING' : 'UNAVAILABLE',
            recipientCiphertext: email ? encryptToken(email) : null,
          },
        });
      }

      // ── 4. Scrub + soft-delete the User row ─────────────────────────
      // Release the #692 pool principal (tombstone — the root name stays
      // reserved so a dead account's handle can't be re-minted by a stranger;
      // same shape updateMyProfile applies on a handle change).
      if (locked[0].principal_id) await releasePrincipal(tx, locked[0].principal_id);
      // The row is KEPT (not hard-deleted) so retained billing/audit rows
      // (UsageEvents, NodeRevision approvals, audit actor columns) keep a
      // valid FK target — but every identifying field is erased. The fresh
      // random handle satisfies the NOT NULL + unique constraints while
      // freeing the old value under users_handle_lower_uniq (mergeUsers'
      // tombstone-handle precedent).
      await tx.user.update({
        where: { id: targetUserId },
        data: {
          handle: `deleted-${randomBytes(6).toString('hex')}`,
          name: null,
          email: null,
          avatarUrl: null,
          githubId: null,
          githubUsername: null,
          googleId: null,
          appleId: null,
          identityProvider: null,
          externalId: null,
          externalAppId: null,
          linkedAt: null,
          policy: Prisma.DbNull,
          // releasePrincipal tombstones the pool row but leaves detaching to
          // the caller — clear the FK so the scrubbed user no longer points
          // at a released principal.
          principalId: null,
          deletedAt: now,
          deletedBy: actorUserId,
          updatedBy: actorUserId,
        },
      });

      // #5302 (hrn:node:hadronmemory.com:specs:cor:dmo:170:08, Edge Cases: an erased person's entries are "kept without the person"),
      // AFTER the soft delete above: the append-only trigger lets the owner link go only for a person with no live row. Only the owner
      // column changes. A merge never comes here (mergeUsers re-points instead, #5014). Before the grant writes below, so the grant
      // row lock stays the last lock this transaction takes.
      await authNeeds.use('detachOwnerFromLedger')(tx, { userId: targetUserId });

      // #3690, AFTER the soft delete above (the database lets an issuer link go only for an erased person): the grants
      // this person HOLDS end, and the person goes as issuer and requester (`platform`). Last among the writes that
      // lock grant rows, so the grant row lock is the last lock this transaction takes.
      await authNeeds.use('endPersonGrants')(tx, targetUserId);

      // ── 5. #1631 PR3 / cor:aut:040:05 (#10404): passkey records ────────
      // Each record stays as a verification record (public key, credential id, times, window outcome); its
      // identifying parts are erased: the label, and the cancel record's IP address and user agent. The guard
      // admits exactly this, and only now that the user row is soft-deleted (step 4 above).
      // An erased label reads as the fixed text 'Erased passkey' (Holger, 2026-10-21, team chat #29507).
      await tx.$executeRaw`UPDATE passkey_credentials SET label = 'Erased passkey',
          cancel_ip = CASE WHEN cancelled_at IS NOT NULL THEN '' END,
          cancel_user_agent = CASE WHEN cancelled_at IS NOT NULL THEN '' END
        WHERE owner_id = ${targetUserId}`;
      // Ceremony state carries no history worth keeping: a deleted user can't confirm, register or revoke.
      await tx.freshSignIn.deleteMany({ where: { userId: targetUserId } });
      await tx.passkeyCeremony.deleteMany({ where: { userId: targetUserId } });
      // An unsent notice can no longer be delivered (the address is erased); settle it without its cancel token.
      await tx.passkeyRegistrationNotice.updateMany({
        where: { userId: targetUserId, sentAt: null, failedAt: null },
        data: { failedAt: now, cancelTokenEnc: null, leaseUntil: null, claimToken: null },
      });

      return { afterConnections, afterOrganizations, limitChanges, afterOwnedData };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 60_000,
      maxWait: 15_000,
    },
  );
}
