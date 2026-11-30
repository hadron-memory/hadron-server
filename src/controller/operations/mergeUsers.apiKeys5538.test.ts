import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../integrations/db/client.js';
import { cleanDb } from '../../test/helpers.js';
import { mergeUsers } from '../../test/mergeConsent.js';
import { mintUserApiKey } from '../../middleware/auth.js';
import { createSignIn } from '../../auth/signIn.js';

describe('mergeUsers API keys (#5538)', () => {
  beforeEach(async () => { await cleanDb(db); });

  it.each([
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
});
