/**
 * #5712 (cor:api:010:02, Holger's ruling A on #5538 extended): a merge deletes every UNSPENT `auth_codes` and
 * `auth_handoff_codes` row of the source, lineaged or not. None moves to the target, so redeeming one after the merge never
 * mints a key (or a login) on the target from a consent the source gave. Real HTTP for /oauth/token, real Postgres.
 *
 * Lock order (cor:api:010:02, mergeUsers.ts): the source's authority anchor EXCLUSIVE, then the users rows FOR UPDATE, then the
 * code rows (the DELETE). A redeemer takes the anchor SHARED, then the code row FOR UPDATE. The anchor is what orders the two:
 * they never interleave, so a redemption either finishes before the merge (its key is revoked by #5538) or finds no code.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { mergeUsers } from '../../../../shared/test/mergeConsent.js';
import { issueExchangeStartNonce, redeemExchangeStartNonce, redeemLoginCode } from '../../auth/authHandoff.js';
import { createSignIn } from '../../auth/signIn.js';
import { lockAuthorityAnchors } from '../../lib/auth/authorityAnchors.js';
import { waitForLockWaitersOfType } from '../../../../shared/test/lockWait.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../shared/test/startServerFixture.js';

let server: Server;
let baseUrl: string;
const REDIRECT = 'https://client.example.com/callback';
const RESOURCE = 'https://hadron.example/mcp';
const CLIENT_ID = `dcr_${'c'.repeat(32)}`;
let sourceId: string;
let targetId: string;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function seedAuthCode(userId: string, extra: { signInId?: string | null; redeemedAt?: Date | null; expiresAt?: Date } = {}) {
  const rawCode = randomBytes(32).toString('hex');
  const verifier = randomBytes(32).toString('base64url');
  const row = await db.authCode.create({ data: {
    codeHash: sha(rawCode), clientId: CLIENT_ID, userId, redirectUri: REDIRECT,
    codeChallenge: createHash('sha256').update(verifier).digest('base64url'), resource: [RESOURCE], oauthScopes: ['mcp'],
    expiresAt: extra.expiresAt ?? new Date(Date.now() + 600_000), createdBy: userId,
    signInId: extra.signInId ?? null, redeemedAt: extra.redeemedAt ?? null,
  } });
  return { id: row.id, rawCode, verifier };
}

async function seedHandoff(userId: string, extra: { signInId?: string | null; redeemedAt?: Date | null; expiresAt?: Date } = {}) {
  const rawCode = randomBytes(32).toString('hex');
  const row = await db.authHandoffCode.create({ data: {
    codeHash: sha(rawCode), kind: 'login', userId, signInId: extra.signInId ?? null, redeemedAt: extra.redeemedAt ?? null,
    expiresAt: extra.expiresAt ?? new Date(Date.now() + 600_000),
  } });
  return { id: row.id, rawCode };
}

function redeem(s: { rawCode: string; verifier: string }) {
  return fetch(`${baseUrl}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: s.rawCode, client_id: CLIENT_ID, redirect_uri: REDIRECT,
      code_verifier: s.verifier, resource: RESOURCE }).toString() });
}

const liveKeys = (userId: string) => db.userApiKey.count({ where: { userId, revokedAt: null } });

beforeEach(async () => {
  await cleanDb(db);
  sourceId = (await db.user.create({ data: { githubUsername: 'merge-src-5712', githubId: 5712001, roles: ['CONTRIBUTOR'] } })).id;
  targetId = (await db.user.create({ data: { githubUsername: 'merge-tgt-5712', githubId: 5712002, roles: ['CONTRIBUTOR'] } })).id;
  await db.oAuthClient.create({ data: { clientId: CLIENT_ID, clientName: 'Merge codes', redirectUris: [REDIRECT] } });
});

describe('mergeUsers deletes the source\'s unspent codes (#5712)', () => {
  it('pin 1: an unlineaged unspent code and handoff code of the source are gone, moved nowhere, and refused on redemption', async () => {
    const code = await seedAuthCode(sourceId);
    const handoff = await seedHandoff(sourceId);
    // Positive control: before the merge the code is real, so the refusal below is the merge's doing.
    const control = await seedAuthCode(sourceId);
    expect((await redeem(control)).status).toBe(200);

    await mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });

    expect(await db.authCode.findUnique({ where: { id: code.id } })).toBeNull();
    expect(await db.authHandoffCode.findUnique({ where: { id: handoff.id } })).toBeNull();
    expect(await db.authCode.count({ where: { userId: targetId, redeemedAt: null } })).toBe(0);
    expect(await db.authHandoffCode.count({ where: { userId: targetId, redeemedAt: null } })).toBe(0);

    const res = await redeem(code);
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe('invalid_grant');
    expect(await redeemLoginCode(handoff.rawCode)).toBeNull();
    expect(await liveKeys(targetId)).toBe(0);
  });

  it('pin 1b: each table alone (the handoff delete and the code delete are separate guards)', async () => {
    const code = await seedAuthCode(sourceId);
    await mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
    expect(await db.authCode.findUnique({ where: { id: code.id } })).toBeNull();

    const other = await db.user.create({ data: { githubUsername: 'merge-src-5712b', githubId: 5712003, roles: ['CONTRIBUTOR'] } });
    const handoff = await seedHandoff(other.id);
    await mergeUsers(db, { sourceUserId: other.id, targetUserId: targetId });
    expect(await db.authHandoffCode.findUnique({ where: { id: handoff.id } })).toBeNull();
  });

  it('lineaged unspent codes are deleted as before', async () => {
    const si = await db.$transaction((tx) => createSignIn(tx, { userId: sourceId, method: 'email', passkeyId: null }));
    const code = await seedAuthCode(sourceId, { signInId: si.id });
    const handoff = await seedHandoff(sourceId, { signInId: si.id });
    await mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
    expect(await db.authCode.findUnique({ where: { id: code.id } })).toBeNull();
    expect(await db.authHandoffCode.findUnique({ where: { id: handoff.id } })).toBeNull();
  });

  it('pin 3: the target\'s own codes are untouched; a SPENT unlineaged source code still moves to the target as before', async () => {
    const own = await seedAuthCode(targetId);
    const ownHandoff = await seedHandoff(targetId);
    const spent = await seedAuthCode(sourceId, { redeemedAt: new Date('2020-01-01T00:00:00Z') });
    const spentHandoff = await seedHandoff(sourceId, { redeemedAt: new Date('2020-01-01T00:00:00Z') });

    await mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });

    expect(await db.authCode.findUniqueOrThrow({ where: { id: own.id } })).toMatchObject({ userId: targetId, redeemedAt: null });
    expect(await db.authHandoffCode.findUniqueOrThrow({ where: { id: ownHandoff.id } })).toMatchObject({ userId: targetId, redeemedAt: null });
    expect((await db.authCode.findUniqueOrThrow({ where: { id: spent.id } })).userId).toBe(targetId);
    expect((await db.authHandoffCode.findUniqueOrThrow({ where: { id: spentHandoff.id } })).userId).toBe(targetId);
    // And the target's own code still redeems.
    expect((await redeem(own)).status).toBe(200);
  });
});

describe('redemption concurrent with the merge (#5712 pin 2, both orderings)', () => {
  it('merge first: a redeem parked on the source anchor finds no code, and no key lands anywhere', async () => {
    const code = await seedAuthCode(sourceId);
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const held = new Promise<void>((r) => { ready = r; });
    // NO KEY UPDATE on the target conflicts with the merge's FOR UPDATE of the users rows it takes AFTER the anchor.
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${targetId} FOR NO KEY UPDATE`;
      ready();
      await gate;
    }, { timeout: 30_000 });
    holder.catch(() => {});
    let merging: Promise<unknown> | undefined;
    let redeeming: Promise<Response> | undefined;
    try {
      await held;
      merging = mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
      merging.catch(() => {});
      await waitForLockWaitersOfType(db, 'transactionid', 1, 10_000);
      redeeming = redeem(code);
      redeeming.catch(() => {});
      await waitForLockWaitersOfType(db, 'advisory', 1, 10_000);
    } finally {
      release();
      await Promise.allSettled([holder, merging, redeeming]);
    }
    await merging;
    const res = await redeeming!;
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe('invalid_grant');
    expect(await db.authCode.findUnique({ where: { id: code.id } })).toBeNull();
    expect(await db.userApiKey.count({ where: { userId: { in: [sourceId, targetId] } } })).toBe(0);
  });

  // #6005 item 1: one case per freshness arm. The other table stays empty for the source, so a merge that drops only the
  // `code:` arm (or only the `handoff:` arm) of the freshness set cannot be rescued by the other table's row.
  it.each([
    ['code', { code: true, handoff: false }],
    ['handoff', { code: false, handoff: true }],
  ] as const)('issuance first (%s only): a row committed while the merge waits for the source anchor is deleted too', async (_arm, which) => {
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const held = new Promise<void>((r) => { ready = r; });
    let codeId = '';
    let handoffId = '';
    const holder = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: sourceId }], 'shared');
      if (which.code) {
        codeId = (await tx.authCode.create({ data: {
          codeHash: sha(randomBytes(8).toString('hex')), clientId: CLIENT_ID, userId: sourceId, redirectUri: REDIRECT,
          codeChallenge: 'x', resource: [RESOURCE], oauthScopes: ['mcp'], expiresAt: new Date(Date.now() + 600_000), createdBy: sourceId,
        } })).id;
      }
      if (which.handoff) {
        handoffId = (await tx.authHandoffCode.create({ data: {
          codeHash: sha(randomBytes(8).toString('hex')), kind: 'login', userId: sourceId, expiresAt: new Date(Date.now() + 600_000),
        } })).id;
      }
      ready();
      await gate;
    }, { timeout: 30_000 });
    holder.catch(() => {});
    let merging: Promise<unknown> | undefined;
    try {
      await held;
      merging = mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
      merging.catch(() => {});
      await waitForLockWaitersOfType(db, 'advisory', 1, 10_000);
    } finally {
      release();
      await Promise.allSettled([holder, merging]);
    }
    await merging;
    if (which.code) expect(await db.authCode.findUnique({ where: { id: codeId } })).toBeNull();
    if (which.handoff) expect(await db.authHandoffCode.findUnique({ where: { id: handoffId } })).toBeNull();
    expect(await db.authCode.count({ where: { userId: targetId } })).toBe(0);
    expect(await db.authHandoffCode.count({ where: { userId: targetId } })).toBe(0);
  });

  it('redeem first, merge after: the key it minted is revoked and the code is gone', async () => {
    const code = await seedAuthCode(sourceId);
    expect((await redeem(code)).status).toBe(200);
    expect(await liveKeys(sourceId)).toBe(1);
    await mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
    expect(await liveKeys(sourceId)).toBe(0);
    expect(await liveKeys(targetId)).toBe(0);
  });

  it('a redemption and the merge racing freely never leave a live key on either account', async () => {
    for (let i = 0; i < 10; i++) {
      const src = await db.user.create({ data: { githubUsername: `race-src-${i}`, githubId: 5712100 + i, roles: ['CONTRIBUTOR'] } });
      const code = await seedAuthCode(src.id);
      const handoff = await seedHandoff(src.id);
      const [res, , login] = await Promise.all([
        redeem(code), mergeUsers(db, { sourceUserId: src.id, targetUserId: targetId }), redeemLoginCode(handoff.rawCode),
      ]);
      // #6005 item 3a: the redeem either won (200) or found no code (400 invalid_grant); nothing else.
      if (res.status === 400) expect((await res.json() as { error: string }).error).toBe('invalid_grant');
      else expect(res.status).toBe(200);
      expect(await liveKeys(src.id)).toBe(0);
      expect(await liveKeys(targetId)).toBe(0);
      // A login redeemed before the merge named the source (a session, not a key); one after it is refused.
      if (login) expect(login.userId).toBe(src.id);
      expect(await db.authCode.count({ where: { userId: src.id, redeemedAt: null } })).toBe(0);
      expect(await db.authHandoffCode.count({ where: { userId: src.id, redeemedAt: null } })).toBe(0);
    }
  }, 60_000);
});

describe('the merge\'s DELETE predicate, one arm each (#6005 item 3c)', () => {
  it('an EXPIRED unredeemed unlineaged code and handoff code are deleted (the redeemed_at IS NULL arm)', async () => {
    const past = new Date(Date.now() - 3_600_000);
    const code = await seedAuthCode(sourceId, { expiresAt: past });
    const handoff = await seedHandoff(sourceId, { expiresAt: past });
    await mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
    expect(await db.authCode.findUnique({ where: { id: code.id } })).toBeNull();
    expect(await db.authHandoffCode.findUnique({ where: { id: handoff.id } })).toBeNull();
  });

  it('a SPENT lineaged code and handoff code are deleted (the sign_in_id IS NOT NULL arm)', async () => {
    const si = await db.$transaction((tx) => createSignIn(tx, { userId: sourceId, method: 'email', passkeyId: null }));
    const spentAt = new Date('2020-01-01T00:00:00Z');
    const code = await seedAuthCode(sourceId, { signInId: si.id, redeemedAt: spentAt });
    const handoff = await seedHandoff(sourceId, { signInId: si.id, redeemedAt: spentAt });
    await mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
    expect(await db.authCode.findUnique({ where: { id: code.id } })).toBeNull();
    expect(await db.authHandoffCode.findUnique({ where: { id: handoff.id } })).toBeNull();
  });
});

// #6005 item 2 (cor:api:010:02, Victor's fit: refuse, never carry). redeemExchangeStartNonce takes the minting user's
// anchor SHARED (as redeemLoginCode does) and claims and reads in one statement, so the user it returns is the one that
// minted the nonce as of the claim, or null; a merge that commits afterwards cannot make it return the target.
describe('redeemExchangeStartNonce against a merge (#6005 item 2)', () => {
  const ORG = 'org-6005';
  const start = (userId: string, provider = 'gmail') => issueExchangeStartNonce({ userId, orgId: ORG, redirect: '/x', provider });

  it('control: before any merge the nonce redeems to the minting user, once, and only at its provider', async () => {
    const nonce = await start(sourceId);
    expect(await redeemExchangeStartNonce(nonce, 'ms-exchange')).toBeNull(); // wrong provider: refused, not spent
    const [a, b] = await Promise.all([redeemExchangeStartNonce(nonce, 'gmail'), redeemExchangeStartNonce(nonce, 'gmail')]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect((a ?? b)).toMatchObject({ userId: sourceId, orgId: ORG, origin: 'portal' });
    expect(await db.authHandoffCode.count({ where: { userId: sourceId, redeemedAt: { not: null } } })).toBe(1);
    expect(await redeemExchangeStartNonce(nonce, 'gmail')).toBeNull();
  });

  it('merge first: a redeem parked on the source anchor finds the nonce deleted and answers null', async () => {
    const nonce = await start(sourceId);
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const held = new Promise<void>((r) => { ready = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${targetId} FOR NO KEY UPDATE`;
      ready();
      await gate;
    }, { timeout: 30_000 });
    holder.catch(() => {});
    let merging: Promise<unknown> | undefined;
    let redeeming: Promise<unknown> | undefined;
    try {
      await held;
      merging = mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
      merging.catch(() => {});
      await waitForLockWaitersOfType(db, 'transactionid', 1, 10_000);
      redeeming = redeemExchangeStartNonce(nonce, 'gmail');
      redeeming.catch(() => {});
      await waitForLockWaitersOfType(db, 'advisory', 1, 10_000);
    } finally {
      release();
      await Promise.allSettled([holder, merging, redeeming]);
    }
    await merging;
    expect(await redeeming).toBeNull();
    expect(await db.authHandoffCode.count({ where: { userId: { in: [sourceId, targetId] } } })).toBe(0);
  }, 30_000);

  it('redeem first, merge after: the redeemer got the minting user, never the target; the spent row moves as a record', async () => {
    const nonce = await start(sourceId);
    const got = await redeemExchangeStartNonce(nonce, 'gmail');
    expect(got?.userId).toBe(sourceId);
    await mergeUsers(db, { sourceUserId: sourceId, targetUserId: targetId });
    expect(await redeemExchangeStartNonce(nonce, 'gmail')).toBeNull();
    const row = await db.authHandoffCode.findFirstOrThrow({ where: { kind: 'exchange_start:gmail' } });
    expect(row.redeemedAt).not.toBeNull();
  });

  it('a redeem and the merge racing freely never return the target and never double-spend', async () => {
    for (let i = 0; i < 10; i++) {
      const src = await db.user.create({ data: { githubUsername: `xrace-src-${i}`, githubId: 6005100 + i, roles: ['CONTRIBUTOR'] } });
      const nonce = await start(src.id);
      const [got] = await Promise.all([redeemExchangeStartNonce(nonce, 'gmail'), mergeUsers(db, { sourceUserId: src.id, targetUserId: targetId })]);
      if (got) expect(got.userId).toBe(src.id);
      expect(await db.authHandoffCode.count({ where: { userId: targetId, kind: 'exchange_start:gmail', redeemedAt: null } })).toBe(0);
    }
  }, 60_000);
});
