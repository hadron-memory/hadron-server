/**
 * #6153: the passkey half of the signing ceremony, on its own. `core` calls these four operations
 * (`core/lib/signing/requestCeremony.ts`); the tests of the whole ceremony are there. These hold what each operation
 * promises its caller, with no node and no signing request: who a proof names, what a signing ceremony is bound to,
 * which one a browser may read back, and what a spend checks and takes.
 */
import { createHash, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { insertSoftPasskey, softPasskey } from '../../test/softPasskey.js';
import {
  CeremonyRefused, liveSigningCeremony, openProofCeremony, openSigningCeremonyInTransaction, proofChallenge,
  SIGN_TTL_SECONDS, spendSigningCeremonyInTransaction, verifySigningProof,
} from './signingCeremony.js';

const RP = 'example.test';
const ORIGIN = 'https://sign.example.test';
const REQUEST = 'AAAAAAAAAAAAAAAAAAAAAA';
const sha256Hex = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const browser = () => sha256Hex(randomBytes(32).toString('base64url'));
/** A challenge as `core` hands one over: 32 bytes that name one request. */
const challengeOf = (request: string) => createHash('sha256').update(`request ${request}`).digest();

let signer: { id: string };
let other: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  signer = await db.user.create({ data: { handle: 'signer-6153', roles: [] } });
  other = await db.user.create({ data: { handle: 'other-6153', roles: [] } });
});

const open = (browserNonceHash: string, challenge: () => Buffer, userId = signer.id) =>
  db.$transaction((tx) => openSigningCeremonyInTransaction(tx, { browserNonceHash, userId, challenge }));
const spend = (a: { ceremonyId: string; browserNonceHash: string; challenge: () => Buffer }) =>
  db.$transaction((tx) => spendSigningCeremonyInTransaction(tx, a));
const signRows = () => db.passkeyCeremony.findMany({ where: { purpose: 'SIGN' }, orderBy: { createdAt: 'asc' } });
const refusedBy = async (p: Promise<unknown>) => {
  try { await p; return 'NOT REFUSED'; } catch (e) { return e instanceof CeremonyRefused ? 'CeremonyRefused' : `threw ${(e as Error).message}`; }
};

describe('the proof: who is viewing', () => {
  const prove = (key: ReturnType<typeof softPasskey>, opts: { request?: string; ceremonyId: string; rpId?: string }) => verifySigningProof(db, {
    requestId: REQUEST, ceremonyId: opts.ceremonyId, credentialId: key.credentialId, rpId: opts.rpId ?? RP, origins: [ORIGIN],
    assertion: key.assert({
      payload: Buffer.alloc(0), rawChallenge: proofChallenge(opts.request ?? REQUEST, opts.ceremonyId), origin: ORIGIN, rpId: opts.rpId ?? RP,
    }),
  });

  it('names the credential\'s owner and hands back the verified snapshot', async () => {
    const key = softPasskey();
    const passkeyId = await insertSoftPasskey(db, signer.id, key, { rpId: RP });
    const { ceremonyId } = await openProofCeremony(db, { requestId: REQUEST, browserNonceHash: browser() });
    const proof = await prove(key, { ceremonyId });
    expect(proof.ownerId).toBe(signer.id);
    expect(proof.verified).toMatchObject({ passkeyId, ownerId: signer.id, challengeHash: sha256Hex(proofChallenge(REQUEST, ceremonyId)) });
  });

  it('refuses an assertion over another request\'s proof challenge, or another ceremony\'s', async () => {
    const key = softPasskey();
    await insertSoftPasskey(db, signer.id, key, { rpId: RP });
    const { ceremonyId } = await openProofCeremony(db, { requestId: REQUEST, browserNonceHash: browser() });
    expect(await refusedBy(prove(key, { ceremonyId, request: 'BBBBBBBBBBBBBBBBBBBBBB' }))).toBe('CeremonyRefused');
    const elsewhere = await openProofCeremony(db, { requestId: REQUEST, browserNonceHash: browser() });
    const assertion = key.assert({ payload: Buffer.alloc(0), rawChallenge: proofChallenge(REQUEST, elsewhere.ceremonyId), origin: ORIGIN, rpId: RP });
    expect(await refusedBy(verifySigningProof(db, { requestId: REQUEST, ceremonyId, credentialId: key.credentialId, rpId: RP, origins: [ORIGIN], assertion }))).toBe('CeremonyRefused');
  });

  it('refuses an unknown credential, a revoked one, and one enrolled under another RP ID', async () => {
    const { ceremonyId } = await openProofCeremony(db, { requestId: REQUEST, browserNonceHash: browser() });
    expect(await refusedBy(prove(softPasskey(), { ceremonyId }))).toBe('CeremonyRefused');

    const revoked = softPasskey();
    const revokedId = await insertSoftPasskey(db, signer.id, revoked, { rpId: RP });
    expect((await prove(revoked, { ceremonyId })).ownerId).toBe(signer.id);
    await db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) WHERE id = ${revokedId}`;
    expect(await refusedBy(prove(revoked, { ceremonyId }))).toBe('CeremonyRefused');

    const foreign = softPasskey();
    await insertSoftPasskey(db, signer.id, foreign, { rpId: 'other.test' });
    expect(await refusedBy(prove(foreign, { ceremonyId }))).toBe('CeremonyRefused');
  });
});

describe('minting the one signing ceremony', () => {
  it('binds it to the user, the challenge and a fresh browser value, for the signing TTL', async () => {
    const presented = browser();
    const challenge = challengeOf(REQUEST);
    const { sessionNonce } = await open(presented, () => challenge);
    const [row, ...rest] = await signRows();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ userId: signer.id, kind: 'sign', challengeHash: sha256Hex(challenge), consumedAt: null });
    // Bound to the server-chosen value, never the one the browser presented before the proof.
    expect(row.browserNonceHash).toBe(sha256Hex(sessionNonce));
    expect(row.browserNonceHash).not.toBe(presented);
    const seconds = (row.expiresAt.getTime() - row.createdAt.getTime()) / 1000;
    expect(Math.abs(seconds - SIGN_TTL_SECONDS)).toBeLessThan(5);
  });

  it('retires the earlier ceremony of the browser value presented, and no other browser\'s', async () => {
    const first = await open(browser(), () => challengeOf(REQUEST));
    const bystander = await open(browser(), () => challengeOf(REQUEST), other.id);
    // The browser now holds the rotated value; a newer proof presents it.
    const second = await open(sha256Hex(first.sessionNonce), () => challengeOf(REQUEST));
    const byNonce = new Map((await signRows()).map((r) => [r.browserNonceHash, r]));
    expect(byNonce.get(sha256Hex(first.sessionNonce))?.consumedAt).not.toBeNull();
    expect(byNonce.get(sha256Hex(second.sessionNonce))?.consumedAt).toBeNull();
    expect(byNonce.get(sha256Hex(bystander.sessionNonce))?.consumedAt).toBeNull();
  });

  it('a challenge that cannot be built rolls the retire back and mints nothing', async () => {
    const first = await open(browser(), () => challengeOf(REQUEST));
    await expect(open(sha256Hex(first.sessionNonce), () => { throw new Error('payload version not supported'); }))
      .rejects.toThrow('payload version not supported');
    const rows = await signRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].consumedAt).toBeNull();
  });
});

describe('reading the live signing ceremony back', () => {
  it('answers it for the browser that holds it and the challenge it was minted for, with the user\'s credentials under this RP ID', async () => {
    const mine = softPasskey();
    const elsewhere = softPasskey();
    const revoked = softPasskey();
    const theirs = softPasskey();
    await insertSoftPasskey(db, signer.id, mine, { rpId: RP });
    await insertSoftPasskey(db, signer.id, elsewhere, { rpId: 'other.test' });
    const revokedId = await insertSoftPasskey(db, signer.id, revoked, { rpId: RP });
    await db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) WHERE id = ${revokedId}`;
    await insertSoftPasskey(db, other.id, theirs, { rpId: RP });

    const challenge = challengeOf(REQUEST);
    const { sessionNonce } = await open(browser(), () => challenge);
    const [row] = await signRows();
    const live = await liveSigningCeremony(db, { browserNonceHash: sha256Hex(sessionNonce), challenge, rpId: RP });
    expect(live).toEqual({ ceremonyId: row.id, allowCredentials: [mine.credentialId.toString('base64url')] });
  });

  it('refuses another request\'s challenge, another browser, a spent ceremony and an expired one', async () => {
    const challenge = challengeOf(REQUEST);
    const { sessionNonce } = await open(browser(), () => challenge);
    const held = sha256Hex(sessionNonce);
    const read = (a: { browserNonceHash?: string; challenge?: Buffer }) =>
      refusedBy(liveSigningCeremony(db, { browserNonceHash: a.browserNonceHash ?? held, challenge: a.challenge ?? challenge, rpId: RP }));
    expect(await read({ challenge: challengeOf('BBBBBBBBBBBBBBBBBBBBBB') })).toBe('CeremonyRefused');
    expect(await read({ browserNonceHash: browser() })).toBe('CeremonyRefused');
    expect(await read({})).toBe('NOT REFUSED');

    const [row] = await signRows();
    await db.$executeRaw`UPDATE passkey_ceremonies SET expires_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second' WHERE id = ${row.id}`;
    expect(await read({})).toBe('CeremonyRefused');
    await db.$executeRaw`UPDATE passkey_ceremonies SET expires_at = (clock_timestamp() AT TIME ZONE 'UTC') + interval '5 minutes' WHERE id = ${row.id}`;
    expect(await read({})).toBe('NOT REFUSED');
    await spend({ ceremonyId: row.id, browserNonceHash: held, challenge: () => challenge });
    expect(await read({})).toBe('CeremonyRefused');
  });
});

describe('spending the signing ceremony', () => {
  const minted = async () => {
    const challenge = challengeOf(REQUEST);
    const { sessionNonce } = await open(browser(), () => challenge);
    const [row] = await signRows();
    return { ceremonyId: row.id, browserNonceHash: sha256Hex(sessionNonce), challenge };
  };
  const consumedAt = async (id: string) => (await db.passkeyCeremony.findUniqueOrThrow({ where: { id } })).consumedAt;

  it('names the user it was bound to and spends it once', async () => {
    const m = await minted();
    expect(await spend({ ...m, challenge: () => m.challenge })).toEqual({ signerId: signer.id });
    expect(await consumedAt(m.ceremonyId)).not.toBeNull();
    expect(await refusedBy(spend({ ...m, challenge: () => m.challenge }))).toBe('CeremonyRefused');
  });

  it('refuses another request\'s challenge and another browser, and spends nothing', async () => {
    const m = await minted();
    expect(await refusedBy(spend({ ...m, challenge: () => challengeOf('BBBBBBBBBBBBBBBBBBBBBB') }))).toBe('CeremonyRefused');
    expect(await refusedBy(spend({ ...m, browserNonceHash: browser(), challenge: () => m.challenge }))).toBe('CeremonyRefused');
    expect(await consumedAt(m.ceremonyId)).toBeNull();
  });

  it('a challenge that cannot be built is the one refusal, never the builder\'s own error', async () => {
    const m = await minted();
    expect(await refusedBy(spend({ ...m, challenge: () => { throw new Error('payload version not supported'); } }))).toBe('CeremonyRefused');
    expect(await consumedAt(m.ceremonyId)).toBeNull();
  });

  it('refuses an unknown ceremony and a proof ceremony\'s id before any challenge is built', async () => {
    let built = 0;
    const challenge = () => { built += 1; return challengeOf(REQUEST); };
    const held = browser();
    const proof = await openProofCeremony(db, { requestId: REQUEST, browserNonceHash: held });
    expect(await refusedBy(spend({ ceremonyId: randomBytes(32).toString('base64url'), browserNonceHash: held, challenge }))).toBe('CeremonyRefused');
    expect(await refusedBy(spend({ ceremonyId: proof.ceremonyId, browserNonceHash: held, challenge }))).toBe('CeremonyRefused');
    expect(built).toBe(0);
  });
});
