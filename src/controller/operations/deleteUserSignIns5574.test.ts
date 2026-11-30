/**
 * #5574 (cor:aut:020:03, immediate credential cutoff): account deletion ENDS the target's live sign-in roots
 * (endedAt + endReason, rows kept as the lineage revoked keys still point at), in the deletion's own transaction.
 * An already-ended root keeps its original reason (signin-invariants.sql: a sign-in is ended once).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../integrations/db/client.js';
import { cleanDb } from '../../test/helpers.js';
import { createSignIn } from '../../auth/signIn.js';
import { deleteUserAccount } from './deleteUser.js';

let ana: string;
let bo: string;

beforeEach(async () => {
  await cleanDb(db);
  ana = (await db.user.create({ data: { handle: 'si-ana', email: 'si-ana@example.test', roles: [] } })).id;
  bo = (await db.user.create({ data: { handle: 'si-bo', email: 'si-bo@example.test', roles: [] } })).id;
});

describe('account deletion ends the target\'s sign-in roots (#5574)', () => {
  it('a live sign-in is ended with a non-empty reason, and the row is kept', async () => {
    const s = await createSignIn(db, { userId: ana, method: 'email', passkeyId: null });
    await deleteUserAccount(db, { targetUserId: ana, actorUserId: ana });
    const after = await db.signIn.findUniqueOrThrow({ where: { id: s.id } });
    expect(after.endedAt).not.toBeNull();
    expect(after.endReason).toBe('account-deleted');
  });

  it('an already-ended root keeps its original reason and time', async () => {
    const s = await createSignIn(db, { userId: ana, method: 'email', passkeyId: null });
    const t = new Date(Date.now() - 3600_000);
    await db.signIn.update({ where: { id: s.id }, data: { endedAt: t, endReason: 'passkey-cancelled' } });
    await deleteUserAccount(db, { targetUserId: ana, actorUserId: ana });
    const after = await db.signIn.findUniqueOrThrow({ where: { id: s.id } });
    expect(after.endReason).toBe('passkey-cancelled');
    expect(after.endedAt?.getTime()).toBe(t.getTime());
  });

  it('another user\'s live sign-in is untouched', async () => {
    const s = await createSignIn(db, { userId: bo, method: 'email', passkeyId: null });
    await deleteUserAccount(db, { targetUserId: ana, actorUserId: ana });
    expect((await db.signIn.findUniqueOrThrow({ where: { id: s.id } })).endedAt).toBeNull();
  });

  it('commits with the deletion or not at all: a failing deletion leaves the sign-in live', async () => {
    const s = await createSignIn(db, { userId: ana, method: 'email', passkeyId: null });
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_fail_signin5574() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'injected deletion failure'; END IF; RETURN NEW; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER test_fail_signin5574 BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION test_fail_signin5574()`);
    try {
      await expect(deleteUserAccount(db, { targetUserId: ana, actorUserId: ana })).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS test_fail_signin5574 ON users`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS test_fail_signin5574()`);
    }
    expect((await db.signIn.findUniqueOrThrow({ where: { id: s.id } })).endedAt).toBeNull();
  });
});
