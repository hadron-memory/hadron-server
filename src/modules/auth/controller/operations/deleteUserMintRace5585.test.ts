/**
 * #5585 (SEC10 P2-1 on PR #6111, cor:aut:020:03 "pending auth codes of a deleted account are destroyed"): the consent mint holds
 * the user's authority anchor SHARED while it writes the code; the deletion takes it EXCLUSIVE, but its SERIALIZABLE snapshot
 * predates that wait. A code committed while the deletion waits is therefore invisible to the deletion's own
 * `authCode.deleteMany`, unless the freshness check (`assertUserGrantSnapshotFresh`) sees it and the transaction retries.
 * The same class #5712 closed in `mergeUsers`. Staged with a deterministic barrier (the holder's pid, `pg_blocking_pids`), no sleeps.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { lockAuthorityAnchors } from '../../lib/auth/authorityAnchors.js';
import { waitForLockWaitersBlockedBy } from '../../../../shared/test/lockWait.js';
import { deleteUserAccount } from './deleteUser.js';

const CLIENT_ID = `dcr_${'d'.repeat(32)}`;
const REDIRECT = 'https://client.example.com/callback';
let userId: string;

beforeEach(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { handle: 'mint-race-5585', email: 'mint-race-5585@example.test', roles: [] } })).id;
  await db.oAuthClient.create({ data: { clientId: CLIENT_ID, clientName: 'Mint race', redirectUris: [REDIRECT] } });
});

describe('a code minted while the deletion waits on the user anchor does not survive the deletion (#5585 P2-1)', () => {
  it('the mint holds the anchor SHARED and writes a code; the deletion waits, then leaves no auth_codes row', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let holderPid = 0;
    let inserted!: () => void;
    const mintWritten = new Promise<void>((r) => { inserted = r; });
    // The mint: anchor SHARED, then the code row, held open until the deletion is provably waiting.
    const mint = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: userId }], 'shared');
      holderPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      await tx.authCode.create({ data: {
        codeHash: createHash('sha256').update(randomBytes(16)).digest('hex'), clientId: CLIENT_ID, userId, redirectUri: REDIRECT,
        codeChallenge: 'c'.repeat(43), resource: ['https://hadron.example/mcp'], oauthScopes: ['mcp'],
        expiresAt: new Date(Date.now() + 600_000), createdBy: userId,
      } });
      inserted();
      await gate;
    }, { timeout: 30_000 });
    await mintWritten;

    const deletion = deleteUserAccount(db, { targetUserId: userId, actorUserId: userId });
    await waitForLockWaitersBlockedBy(db, holderPid);
    release();
    await mint;
    await deletion;

    expect(await db.user.findUnique({ where: { id: userId }, select: { deletedAt: true } })).toMatchObject({ deletedAt: expect.any(Date) });
    expect(await db.authCode.count({ where: { userId } })).toBe(0);
  });
});
