import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../integrations/db/client.js';
import { cleanDb } from '../../test/helpers.js';
import { mergeUsers } from '../../test/mergeConsent.js';
import { mintUserApiKey, mintUserApiKeyInTx } from '../../middleware/auth.js';
import { createSignIn } from '../../auth/signIn.js';
import { lockAuthorityAnchors } from '../../lib/auth/authorityAnchors.js';
import { waitForLockWaitersOfType } from '../../test/lockWait.js';
import type { Role } from '../../generated/prisma/index.js';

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
    const mint = (userId: string, originSignInId?: string) => mintUserApiKey(db, {
      userId, createdBy: userId, label: 'merge test', issuedVia: 'test', originSignInId,
    });
    const direct = await mint(source.id);
    const lineage = await mint(source.id, signIn.id);
    const previouslyRevoked = await mint(source.id);
    const priorTime = new Date('2020-01-01T00:00:00Z');
    await db.userApiKey.update({ where: { id: previouslyRevoked.userApiKey.id }, data: { revokedAt: priorTime } });
    const targetKey = await mint(target.id);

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

  it('revokes a key committed while the merge waits for the source anchor', async () => {
    const source = await db.user.create({ data: {} });
    const target = await db.user.create({ data: {} });
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { ready = resolve; });
    let keyId = '';
    const issuing = db.$transaction(async tx => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: source.id }], 'shared');
      const key = await mintUserApiKeyInTx(tx, { userId: source.id, createdBy: source.id, label: 'race', issuedVia: 'test' });
      keyId = key.userApiKey.id;
      ready();
      await gate;
    });
    await locked;
    const merging = mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    try { await waitForLockWaitersOfType(db, 'advisory', 1); } finally { release(); await issuing; }
    await merging;
    expect(await db.userApiKey.findUniqueOrThrow({ where: { id: keyId } })).toMatchObject({
      userId: source.id, revokedAt: expect.any(Date),
    });
  });
});
