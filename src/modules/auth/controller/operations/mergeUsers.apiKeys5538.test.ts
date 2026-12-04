import { beforeEach, describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { approvedMergeProof, mergeUsers } from '../../../../shared/test/mergeConsent.js';
import { mintUserApiKey, mintUserApiKeyInTx, resolveCredentialContextWithStatus } from '../../middleware/auth.js';
import { createSignIn } from '../../auth/signIn.js';
import { lockAuthorityAnchors } from '../../lib/auth/authorityAnchors.js';
import { waitForLockWaitersOfType } from '../../../../shared/test/lockWait.js';
import type { Prisma, Role } from '../../../../generated/prisma/index.js';

type Track = <T>(op: Promise<T>) => Promise<T>;

/** Mark `p` handled now (its rejection is read later, by an await or `allSettled`) and hand back `p` itself. */
function handled<T>(p: Promise<T>): Promise<T> {
  p.catch(() => {});
  return p;
}

/**
 * #5725 F1: a race in which a holder transaction takes a lock, then `stage` starts the competing operations (each through
 * `track`) and waits until they block on it. The cleanup rules this file's race pins depend on:
 *  - a fault in the holder before it is ready rejects at once with the holder's own error, instead of waiting forever on a
 *    `ready()` that never comes;
 *  - the holder and every tracked operation are marked handled as they are created, so one that rejects while `stage` is still
 *    waiting is never an unhandled rejection; the caller still awaits the tracked promise for its result;
 *  - staging (the wait for `ready()` and `stage` itself) has a deadline inside the fixture. Past it the fixture ends the wait
 *    for `ready()`, aborts `signal` (pass it to the lock waits, so the poll stops) and rejects with `heldRace: staging timed out`;
 *  - whatever happens, the holder is released and the holder, the staging and every tracked operation (including one staging
 *    tracks after the deadline) have settled before this returns or throws, so no transaction outlives its test and races the
 *    next test's `cleanDb`.
 */
async function heldRace(
  holderBody: (tx: Prisma.TransactionClient) => Promise<void>,
  stage: (track: Track, signal: AbortSignal) => Promise<void>,
  deadlineMs = 15_000,
): Promise<void> {
  let release!: () => void;
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const locked = new Promise<void>(resolve => { ready = resolve; });
  const holder = handled(db.$transaction(async tx => {
    await holderBody(tx);
    ready();
    await gate;
  }, { timeout: 30_000 }));
  const tracked: Array<Promise<unknown>> = [];
  const abort = new AbortController();
  // The deadline also ends the wait for `ready()`, so the drain below never waits on a holder that is not coming.
  const aborted = handled(new Promise<never>((_, reject) => {
    abort.signal.addEventListener('abort', () => reject(new Error('heldRace: aborted before the holder was ready')));
  }));
  const staging = handled((async () => {
    await Promise.race([locked, aborted, holder.then(() => { throw new Error('heldRace: the holder ended before it was ready'); })]);
    await stage(op => { tracked.push(handled(op)); return op; }, abort.signal);
  })());
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error(`heldRace: staging timed out after ${deadlineMs}ms`));
    }, deadlineMs);
  });
  try {
    await Promise.race([staging, deadline]);
  } finally {
    clearTimeout(timer);
    release();
    // Staging first: until it settles it can still `track` an operation (a lock poll that returns after the abort, then the
    // next step), so the tracked set is final only once staging has settled.
    await Promise.allSettled([holder, staging]);
    await Promise.allSettled(tracked);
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
    }, async (track, signal) => {
      merging = track(mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id }));
      await waitForLockWaitersOfType(db, 'advisory', 1, 10_000, signal);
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
    }, async (track, signal) => {
      merging = track(mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id, actorUserId: actor.id, consentProof }));
      await waitForLockWaitersOfType(db, 'transactionid', 1, 10_000, signal);
      minting = track(mintFor(source.id));
      await waitForLockWaitersOfType(db, 'advisory', 1, 10_000, signal);
    });
    await merging;
    // The issuer's post-lock live-user re-read (`mintUserApiKey`) and nothing else: a lock timeout or another error fails here.
    await expect(minting).rejects.toThrowError(/^User not found$/);
    expect(await db.user.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ deletedAt: expect.any(Date) });
    expect(await liveKeysOf(source.id)).toBe(0);
    expect(await db.userApiKey.count({ where: { userId: source.id } })).toBe(0);
  });

  // #5725 item 1: the fixture's cleanup rules. Each case gives the fixture a short deadline and Vitest a much longer one, so a
  // regression fails on the case's own assertion (`heldRace: staging timed out`, a missing settlement, a caught rejection)
  // rather than on Vitest's timeout.
  describe('race fixture cleanup (#5725 F1)', () => {
    it('a fault in the holder before ready() fails promptly with the holder\'s own error', async () => {
      let staged = false;
      await expect(heldRace(async () => { throw new Error('injected holder fault'); }, async () => { staged = true; }, 2_000))
        .rejects.toThrow('injected holder fault');
      expect(staged).toBe(false);
    }, 20_000);

    it('a failed lock wait releases the holder and settles every operation before the test goes on', async () => {
      const source = await db.user.create({ data: {} });
      const target = await db.user.create({ data: {} });
      const settled = { merge: false };
      const failed = heldRace(async tx => {
        await lockAuthorityAnchors(tx, [{ kind: 'user', id: source.id }], 'shared');
      }, async (track, signal) => {
        track(mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id }).finally(() => { settled.merge = true; }));
        await waitForLockWaitersOfType(db, 'advisory', 1, 10_000, signal);
        throw new Error('injected lock-wait fault');
      });
      await expect(failed).rejects.toThrow('injected lock-wait fault');
      // Settled by the time the fault reached the test: the merge needed the holder's anchor, so it settling means the holder
      // was released too, and its success shows it was released rather than abandoned mid-wait.
      expect(settled.merge).toBe(true);
      expect(await db.user.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ deletedAt: expect.any(Date) });
    }, 30_000);

    it('staging past its deadline stops the lock wait, releases the holder and settles every operation', async () => {
      const source = await db.user.create({ data: {} });
      const target = await db.user.create({ data: {} });
      const settled = { merge: false, wait: false };
      const started = Date.now();
      const late = heldRace(async tx => {
        await lockAuthorityAnchors(tx, [{ kind: 'user', id: source.id }], 'shared');
      }, async (track, signal) => {
        track(mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id }).finally(() => { settled.merge = true; }));
        // Two waiters never come (only the merge waits), so only the fixture's deadline ends this. The poll's own bound (15s) is
        // past the elapsed-time assertion below and inside the case's Vitest timeout, so an abort that does not stop the poll
        // fails that assertion.
        await waitForLockWaitersOfType(db, 'advisory', 2, 15_000, signal).finally(() => { settled.wait = true; });
      }, 1_000);
      await expect(late).rejects.toThrow('heldRace: staging timed out after 1000ms');
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(settled).toEqual({ merge: true, wait: true });
      expect(await db.user.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ deletedAt: expect.any(Date) });
    }, 30_000);

    it('an operation staging tracks after the deadline is drained before the fixture rejects', async () => {
      const settled = { late: false };
      const late = heldRace(async () => {}, async track => {
        // Ignores the abort, as a lock poll whose last query returns after it would, then starts its next step.
        await new Promise(resolve => setTimeout(resolve, 600));
        track(new Promise(resolve => setTimeout(resolve, 300)).finally(() => { settled.late = true; }));
      }, 200);
      await expect(late).rejects.toThrow('heldRace: staging timed out after 200ms');
      expect(settled.late).toBe(true);
    }, 20_000);

    it('a tracked operation that rejects while staging still waits is handled, and its caller still sees the rejection', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        let failing!: Promise<unknown>;
        await heldRace(async () => {}, async track => {
          failing = track(Promise.reject(new Error('injected tracked fault')));
          // Staging keeps waiting across macrotasks, long enough for Node to report an unhandled rejection.
          await new Promise(resolve => setTimeout(resolve, 100));
        }, 5_000);
        await expect(failing).rejects.toThrow('injected tracked fault');
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    }, 20_000);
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
      }, async (track, signal) => {
        merging = track(mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id }));
        await waitForLockWaitersOfType(db, 'advisory', 1, 10_000, signal);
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
