import { beforeEach, describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { db } from '../../integrations/db/client.js';
import { cleanDb } from '../../test/helpers.js';
import { approvedMergeProof, mergeUsers } from '../../test/mergeConsent.js';
import { mintUserApiKey, mintUserApiKeyInTx, resolveCredentialContextWithStatus } from '../../middleware/auth.js';
import { createSignIn } from '../../auth/signIn.js';
import { lockAuthorityAnchors } from '../../lib/auth/authorityAnchors.js';
import { waitForLockWaitersOfType } from '../../test/lockWait.js';
import type { Prisma, Role } from '../../generated/prisma/index.js';

/**
 * #5725 F1: a race in which a holder transaction takes a lock, then `stage` starts the competing operations (each through
 * `track`) and waits until they block on it. The two cleanup rules this file's race pins depend on:
 *  - a fault in the holder before it is ready rejects at once with the holder's own error, instead of waiting forever on a
 *    `ready()` that never comes;
 *  - whatever `stage` does, the holder is released and the holder and every tracked operation have settled before this returns
 *    or throws, so no transaction outlives its test and races the next test's `cleanDb`.
 * The caller awaits the tracked promises for their results.
 */
async function heldRace(
  holderBody: (tx: Prisma.TransactionClient) => Promise<void>,
  stage: (track: <T>(op: Promise<T>) => Promise<T>) => Promise<void>,
): Promise<void> {
  let release!: () => void;
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const locked = new Promise<void>(resolve => { ready = resolve; });
  const holder = db.$transaction(async tx => {
    await holderBody(tx);
    ready();
    await gate;
  }, { timeout: 30_000 });
  const tracked: Array<Promise<unknown>> = [];
  try {
    await Promise.race([locked, holder.then(() => { throw new Error('heldRace: the holder ended before it was ready'); })]);
    await stage(op => { tracked.push(op); return op; });
  } finally {
    release();
    await Promise.allSettled([holder, ...tracked]);
  }
  await holder;
}

/** Reject with `timed out` if `op` has not settled within `ms`: the bound a hang is judged by. */
function within<T>(op: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); });
  return Promise.race([op, timeout]).finally(() => clearTimeout(timer));
}

/** The real credential path every transport shares (cor:aut:010:01), with a bearer header and nothing else. */
async function authenticate(rawKey: string) {
  const req = { headers: { authorization: `Bearer ${rawKey}` }, ip: '127.0.0.1' } as unknown as Request;
  return resolveCredentialContextWithStatus(req, db);
}

const mintFor = (userId: string, originSignInId?: string) => mintUserApiKey(db, {
  userId, createdBy: userId, label: 'merge test', issuedVia: 'test', originSignInId,
});

const liveKeysOf = (userId: string) => db.userApiKey.count({ where: { userId, revokedAt: null } });

describe('mergeUsers API keys (#5538)', () => {
  beforeEach(async () => { await cleanDb(db); });

  it.each<{ sourceRoles: Role[]; targetRoles: Role[] }>([
    { sourceRoles: ['BILLING'], targetRoles: ['ADMIN'] },
    { sourceRoles: ['ADMIN'], targetRoles: ['BILLING'] },
    { sourceRoles: ['READER'], targetRoles: ['READER'] },
  ])('revokes source keys and leaves the target keys alone: $sourceRoles to $targetRoles', async ({ sourceRoles, targetRoles }) => {
    const source = await db.user.create({ data: { roles: sourceRoles } });
    const target = await db.user.create({ data: { roles: targetRoles } });
    const signIn = await db.$transaction(tx => createSignIn(tx, { userId: source.id, method: 'email', passkeyId: null }));
    const direct = await mintFor(source.id);
    const lineage = await mintFor(source.id, signIn.id);
    const previouslyRevoked = await mintFor(source.id);
    const priorTime = new Date('2020-01-01T00:00:00Z');
    await db.userApiKey.update({ where: { id: previouslyRevoked.userApiKey.id }, data: { revokedAt: priorTime } });
    const targetKey = await mintFor(target.id);

    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });

    for (const key of [direct, lineage]) {
      const row = await db.userApiKey.findUniqueOrThrow({ where: { id: key.userApiKey.id } });
      expect(row.userId).toBe(source.id);
      expect(row.revokedAt).not.toBeNull();
    }
    const old = await db.userApiKey.findUniqueOrThrow({ where: { id: previouslyRevoked.userApiKey.id } });
    expect(old.userId).toBe(source.id);
    expect(old.revokedAt).toEqual(priorTime);
    const survivor = await db.userApiKey.findUniqueOrThrow({ where: { id: targetKey.userApiKey.id } });
    expect(survivor.userId).toBe(target.id);
    expect(survivor.revokedAt).toBeNull();
  });

  // #5725 item 2, issuance first: the issuer holds the source anchor and commits a key while the merge waits for it. The
  // merge's snapshot predates that key; the source-key freshness arm (the `key:` UNION ALL arm) is what makes it re-run.
  it('revokes a key committed while the merge waits for the source anchor (issuance first)', async () => {
    const source = await db.user.create({ data: {} });
    const target = await db.user.create({ data: {} });
    let keyId = '';
    let merging!: Promise<unknown>;
    await heldRace(async tx => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: source.id }], 'shared');
      keyId = (await mintUserApiKeyInTx(tx, { userId: source.id, createdBy: source.id, label: 'race', issuedVia: 'test' })).userApiKey.id;
    }, async track => {
      merging = track(mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id }));
      await waitForLockWaitersOfType(db, 'advisory', 1);
    });
    await merging;
    expect(await db.userApiKey.findUniqueOrThrow({ where: { id: keyId } })).toMatchObject({
      userId: source.id, revokedAt: expect.any(Date),
    });
    expect(await liveKeysOf(source.id)).toBe(0);
  });

  // #5725 item 2, merge first: the merge holds the source anchor (it is stopped on a row lock taken right after it), and the
  // real `mintUserApiKey` waits on that anchor until the merge commits. The issuer's post-lock live-user re-read is what refuses.
  it('refuses a key the issuer asks for while the merge holds the source anchor (merge first)', async () => {
    const source = await db.user.create({ data: {} });
    const target = await db.user.create({ data: {} });
    const actor = await db.user.create({ data: { roles: ['ADMIN'] } });
    const consentProof = await approvedMergeProof(db, source.id, target.id, actor.id);
    let merging!: Promise<unknown>;
    let minting!: Promise<unknown>;
    await heldRace(async tx => {
      // NO KEY UPDATE conflicts with the merge's FOR UPDATE of the users it locks after the anchor, and with nothing else.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${target.id} FOR NO KEY UPDATE`;
    }, async track => {
      merging = track(mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id, actorUserId: actor.id, consentProof }));
      await waitForLockWaitersOfType(db, 'transactionid', 1);
      minting = track(mintFor(source.id));
      await waitForLockWaitersOfType(db, 'advisory', 1);
    });
    await merging;
    await expect(minting).rejects.toThrow();
    expect(await db.user.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ deletedAt: expect.any(Date) });
    expect(await liveKeysOf(source.id)).toBe(0);
    expect(await db.userApiKey.count({ where: { userId: source.id } })).toBe(0);
  });

  // #5725 item 1: the fixture's two cleanup rules, each judged under a bound so a regression fails instead of hanging.
  describe('race fixture cleanup (#5725 F1)', () => {
    it('a fault in the holder before ready() fails promptly with the holder\'s own error', async () => {
      let staged = false;
      await expect(within(heldRace(async () => { throw new Error('injected holder fault'); }, async () => { staged = true; }), 5_000))
        .rejects.toThrow('injected holder fault');
      expect(staged).toBe(false);
    });

    it('a failed lock wait releases the holder and settles every operation before the test goes on', async () => {
      const source = await db.user.create({ data: {} });
      const target = await db.user.create({ data: {} });
      const settled = { merge: false };
      const failed = within(heldRace(async tx => {
        await lockAuthorityAnchors(tx, [{ kind: 'user', id: source.id }], 'shared');
      }, async track => {
        track(mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id }).finally(() => { settled.merge = true; }));
        await waitForLockWaitersOfType(db, 'advisory', 1);
        throw new Error('injected lock-wait fault');
      }), 20_000);
      await expect(failed).rejects.toThrow('injected lock-wait fault');
      // Settled by the time the fault reached the test: the merge needed the holder's anchor, so it settling means the holder
      // was released too, and its success shows it was released rather than abandoned mid-wait.
      expect(settled.merge).toBe(true);
      expect(await db.user.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ deletedAt: expect.any(Date) });
    });
  });

  // #5725 item 4 (LOCAL P3 on #5715): the freshness arm's `revoked_at`. A live source key that a concurrent writer revokes
  // while the merge waits for the source anchor keeps its id, so only `revoked_at` tells the merge's row key from the fresh
  // one. These two probes are the evidence for the arm's equivalence (see the PR body): the end-to-end case passes with the
  // arm and without it, and the second shows why, on the merge's own isolation level.
  describe('a source key revoked while the merge waits (#5725 item 4)', () => {
    it('keeps the concurrent revoker\'s timestamp and merges', async () => {
      const source = await db.user.create({ data: {} });
      const target = await db.user.create({ data: {} });
      const key = await mintFor(source.id);
      const revokedAt = new Date('2021-06-01T00:00:00Z');
      let merging!: Promise<unknown>;
      await heldRace(async tx => {
        await lockAuthorityAnchors(tx, [{ kind: 'user', id: source.id }], 'shared');
        await tx.userApiKey.update({ where: { id: key.userApiKey.id }, data: { revokedAt } });
      }, async track => {
        merging = track(mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id }));
        await waitForLockWaitersOfType(db, 'advisory', 1);
      });
      await merging;
      expect(await db.userApiKey.findUniqueOrThrow({ where: { id: key.userApiKey.id } })).toMatchObject({
        userId: source.id, revokedAt,
      });
      expect(await db.user.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ deletedAt: expect.any(Date) });
      expect(await liveKeysOf(source.id)).toBe(0);
    });

    it('a serializable revoke over a stale snapshot of that key fails with a serialization error, never overwrites it', async () => {
      const user = await db.user.create({ data: {} });
      const key = await mintFor(user.id);
      const revokedAt = new Date('2021-06-01T00:00:00Z');
      let release!: () => void;
      let ready!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const snapshotTaken = new Promise<void>(resolve => { ready = resolve; });
      const stale = db.$transaction(async tx => {
        const seen = await tx.userApiKey.findUniqueOrThrow({ where: { id: key.userApiKey.id } });
        expect(seen.revokedAt).toBeNull();
        ready();
        await gate;
        // The merge's own statement (mergeUsers.ts), over a snapshot in which the key is still live.
        await tx.$executeRaw`UPDATE user_api_keys SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
          WHERE user_id = ${user.id} AND revoked_at IS NULL`;
      }, { isolationLevel: 'Serializable' });
      try {
        await within(Promise.race([snapshotTaken, stale.then(() => { throw new Error('ended before its snapshot'); })]), 10_000);
        await db.userApiKey.update({ where: { id: key.userApiKey.id }, data: { revokedAt } });
      } finally {
        release();
        await Promise.allSettled([stale]);
      }
      await expect(stale).rejects.toThrow(/could not serialize|40001|write conflict/i);
      expect(await db.userApiKey.findUniqueOrThrow({ where: { id: key.userApiKey.id } })).toMatchObject({ revokedAt });
    });
  });

  // #5725 item 3: the shared credential path (`resolveCredentialContextWithStatus`, which reaches `resolveUserApiKey`).
  describe('authentication after a merge (#5725 F3)', () => {
    it('refuses the source key and still authenticates the unchanged target key', async () => {
      const source = await db.user.create({ data: {} });
      const target = await db.user.create({ data: {} });
      const sourceKey = await mintFor(source.id);
      const targetKey = await mintFor(target.id);
      // Positive control: before the merge both keys authenticate, each as its own user.
      expect(await authenticate(sourceKey.rawKey)).toMatchObject({ credentialStatus: 'authenticated', auth: { userId: source.id } });
      expect(await authenticate(targetKey.rawKey)).toMatchObject({ credentialStatus: 'authenticated', auth: { userId: target.id } });

      await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });

      const refused = await authenticate(sourceKey.rawKey);
      expect(refused.credentialStatus).toBe('refused');
      expect(refused.auth.userId).toBeUndefined();
      expect(await authenticate(targetKey.rawKey)).toMatchObject({ credentialStatus: 'authenticated', auth: { userId: target.id } });
      const unchanged = await db.userApiKey.findUniqueOrThrow({ where: { id: targetKey.userApiKey.id } });
      expect(unchanged).toMatchObject({ userId: target.id, revokedAt: null });
    });

    // The revocation check on its own: a live user, so the deleted-user check cannot be what refuses.
    it('refuses a live user\'s revoked key', async () => {
      const user = await db.user.create({ data: {} });
      const key = await mintFor(user.id);
      expect(await authenticate(key.rawKey)).toMatchObject({ credentialStatus: 'authenticated', auth: { userId: user.id } });
      await db.userApiKey.update({ where: { id: key.userApiKey.id }, data: { revokedAt: new Date() } });
      expect(await db.user.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({ deletedAt: null });
      const refused = await authenticate(key.rawKey);
      expect(refused.credentialStatus).toBe('refused');
      expect(refused.auth.userId).toBeUndefined();
    });
  });
});
