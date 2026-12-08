/**
 * #1632 S2b-2 (hrn:node:hadronmemory.com:specs:cor:aut:040:06; cor:dmo:130:08) — the PASSKEY half of the
 * server-hosted signing ceremony: proving who signs.
 *
 * #6153 cut the ceremony in two. What is signed is `core`'s (a signing request on a node approval:
 * `core/lib/signing/requestCeremony.ts`, below the routes in `core/api/signingCeremonyRoutes.ts`). What stays here
 * is everything that opens, reads or spends a row of `passkey_ceremonies` or reads `passkey_credentials`, and it
 * knows nothing about a node or a request beyond the challenge bytes `core` hands it. No statement changed, and
 * none changed place in its transaction: where `core` computes the challenge inside one of these steps, it passes a
 * function that is called at the point the statement stood.
 *
 * Two passkey assertions, two single-use DB ceremonies (never a JWT):
 *
 *  1. PROOF (`SIGN_PROOF`). `openProofCeremony` mints a ceremony for this browser whose challenge is bound to the
 *     request id AND the ceremony id, so a proof opened for one request proves nothing at another. The assertion
 *     over it (`verifySigningProof`) names the viewer: the credential's OWNER, never the authenticator's userHandle.
 *  2. SIGN (`SIGN`). A proven, eligible viewer gets ONE signing ceremony (`openSigningCeremonyInTransaction`), bound
 *     once to them (the ceremony binding CHECK) and to the request by its challenge. A new proof in the same browser
 *     retires the earlier signing ceremony. `spendSigningCeremonyInTransaction` consumes it in the caller's
 *     transaction, so every refusal of the caller rolls the consume back.
 *
 * Every refusal that could tell a stranger something is the one `CeremonyRefused`.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { lockAuthorityAnchors } from '../auth/authorityAnchors.js';
import { consumeCeremony, verifyCeremonyAssertion, type VerifiedAssertion } from '../passkeys/ceremony.js';
import type { AssertionParts } from './verify.js';

export const SIGN_PROOF_TTL_SECONDS = 300;
/** Long enough to read a long node before signing; the ceremony is single-use and bound, so a longer window adds no replay. */
export const SIGN_TTL_SECONDS = 600;

/** The one answer for anything a stranger must not be able to tell apart. */
export class CeremonyRefused extends Error {}

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest();
const sha256Hex = (b: Uint8Array | string) => sha256(b).toString('hex');

/** The proof challenge: bound to the request AND the ceremony id (no cross-request or cross-ceremony proof). */
export function proofChallenge(requestId: string, ceremonyId: string): Buffer {
  return sha256(`hadron-signing-proof\nrequest ${requestId}\nceremony ${ceremonyId}\n`);
}

/** Open a proof ceremony for the browser. Reads nothing about the request: the same answer for every id. */
export async function openProofCeremony(
  db: PrismaClient,
  input: { requestId: string; browserNonceHash: string },
): Promise<{ ceremonyId: string; challenge: string }> {
  const ceremonyId = randomBytes(32).toString('base64url');
  const challenge = proofChallenge(input.requestId, ceremonyId);
  await db.$executeRaw`INSERT INTO passkey_ceremonies (id, purpose, browser_nonce_hash, challenge_hash, expires_at)
    VALUES (${ceremonyId}, 'SIGN_PROOF', ${input.browserNonceHash}, ${sha256Hex(challenge)},
            (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${SIGN_PROOF_TTL_SECONDS}))`;
  return { ceremonyId, challenge: challenge.toString('base64url') };
}

interface CredentialRow {
  id: string; owner_id: string; credential_id: Buffer; public_key: Buffer; counter: bigint;
  revoked_at: Date | null; enrollment_rp_id: string;
}

async function loadCredential(db: PrismaClient | Prisma.TransactionClient, credentialId: Buffer): Promise<CredentialRow | null> {
  const [row] = await db.$queryRaw<CredentialRow[]>`SELECT id, owner_id, credential_id, public_key, counter, revoked_at, enrollment_rp_id
    FROM passkey_credentials WHERE credential_id = ${credentialId}`;
  return row ?? null;
}

/**
 * The proof assertion, verified OUTSIDE any transaction: the credential (live, enrolled under this RP ID) and its
 * assertion over the request-bound proof challenge. Answers who the viewer is (the credential's owner) and the
 * verified snapshot the caller hands to `decideCeremonyAssertion` under its locks. Anything that fails is
 * `CeremonyRefused`.
 */
export async function verifySigningProof(db: PrismaClient, a: {
  requestId: string; ceremonyId: string; credentialId: Buffer; assertion: AssertionParts; rpId: string; origins: string[];
}): Promise<{ ownerId: string; verified: VerifiedAssertion }> {
  const cred = await loadCredential(db, a.credentialId);
  if (!cred || cred.revoked_at !== null || cred.enrollment_rp_id !== a.rpId) throw new CeremonyRefused();
  let verified;
  try {
    verified = await verifyCeremonyAssertion({
      assertion: a.assertion,
      credential: { passkeyId: cred.id, ownerId: cred.owner_id, credentialId: cred.credential_id, publicKey: cred.public_key, counter: cred.counter },
      expectedChallenge: proofChallenge(a.requestId, a.ceremonyId), rpId: a.rpId, origins: a.origins,
    });
  } catch { throw new CeremonyRefused(); }
  return { ownerId: cred.owner_id, verified: verified.snapshot };
}

/**
 * Mint the ONE signing ceremony of a proven, eligible viewer, in the proof's transaction, and return the browser
 * value it is bound to (the route sets it as the cookie).
 *
 * The signing ceremony is bound to a FRESH server-chosen browser nonce, never the pre-proof value: a cookie planted
 * before the proof (fixation) proves nothing afterwards and cannot read `/challenge` or decline. The route
 * sets the new value as the cookie. A newer proof, presenting the rotated cookie, retires the earlier ceremony
 * under it. Concurrent proofs that share one pre-proof cookie each get their own nonce, so neither can touch
 * the other's ceremony; only the cookie the browser keeps reaches one.
 *
 * `challenge` is called between the retire and the insert, where the statement stood; a throw rolls both back.
 */
export async function openSigningCeremonyInTransaction(
  tx: Prisma.TransactionClient, a: { browserNonceHash: string; userId: string; challenge: () => Buffer },
): Promise<{ sessionNonce: string }> {
  const sessionNonce = randomBytes(32).toString('base64url');
  await tx.$executeRaw`UPDATE passkey_ceremonies SET consumed_at = (clock_timestamp() AT TIME ZONE 'UTC')
    WHERE purpose = 'SIGN' AND browser_nonce_hash IN (${a.browserNonceHash}, ${sha256Hex(sessionNonce)}) AND consumed_at IS NULL`;
  const challenge = a.challenge();
  await tx.$executeRaw`INSERT INTO passkey_ceremonies (id, purpose, browser_nonce_hash, challenge_hash, expires_at, user_id, kind)
    VALUES (${randomBytes(32).toString('base64url')}, 'SIGN', ${sha256Hex(sessionNonce)}, ${sha256Hex(challenge)},
            (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${SIGN_TTL_SECONDS}), ${a.userId}, 'sign')`;
  return { sessionNonce };
}

/**
 * The ONE live signing ceremony this browser holds whose challenge is `challenge`, read back and never minted, with
 * the credentials its bound user may sign with under this RP ID. Anything else is the one refusal. Nothing here
 * proves or changes anything.
 */
export async function liveSigningCeremony(
  db: PrismaClient, a: { browserNonceHash: string; challenge: Buffer; rpId: string },
): Promise<{ ceremonyId: string; allowCredentials: string[] }> {
  const [cer] = await db.$queryRaw<Array<{ id: string; user_id: string | null }>>`
    SELECT id, user_id FROM passkey_ceremonies
     WHERE purpose = 'SIGN' AND browser_nonce_hash = ${a.browserNonceHash} AND challenge_hash = ${sha256Hex(a.challenge)}
       AND consumed_at IS NULL AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')
     ORDER BY created_at DESC LIMIT 1`;
  if (!cer?.user_id) throw new CeremonyRefused();
  const creds = await db.$queryRaw<Array<{ credential_id: Buffer }>>`SELECT credential_id FROM passkey_credentials
    WHERE owner_id = ${cer.user_id} AND revoked_at IS NULL AND enrollment_rp_id = ${a.rpId}`;
  return { ceremonyId: cer.id, allowCredentials: creds.map((c) => Buffer.from(c.credential_id).toString('base64url')) };
}

/**
 * Lock and check a SIGN ceremony for this browser and the caller's challenge, spend it, and return who it was bound
 * to. In the caller's transaction: a refusal of anything after it rolls the spend back. `challenge` is called under
 * the anchor and the ceremony's row lock, where the statement stood; a throw is the one refusal.
 */
export async function spendSigningCeremonyInTransaction(
  tx: Prisma.TransactionClient, a: { ceremonyId: string; browserNonceHash: string; challenge: () => Buffer },
): Promise<{ signerId: string }> {
  // #3737 lock order. The proof takes the signer's user anchor, then the credential, then retires this browser's SIGN
  // rows; completion used to take the SIGN row first and the credential last, a cycle PostgreSQL broke with 40P01.
  // Completion now takes the SAME user anchor first, which serializes it with that signer's proof. The signer id read
  // here (no lock) only NAMES the anchor: it authorizes nothing. The ceremony is locked and read again under the
  // anchor, and a ceremony whose bound user is not the one anchored is the one refusal.
  const [peek] = await tx.$queryRaw<Array<{ user_id: string | null }>>`
    SELECT user_id FROM passkey_ceremonies WHERE id = ${a.ceremonyId} AND purpose = 'SIGN'`;
  if (!peek?.user_id) throw new CeremonyRefused();
  await lockAuthorityAnchors(tx, [{ kind: 'user', id: peek.user_id }], 'exclusive');
  const [cer] = await tx.$queryRaw<Array<{ user_id: string | null; challenge_hash: string | null }>>`
    SELECT user_id, challenge_hash FROM passkey_ceremonies
     WHERE id = ${a.ceremonyId} AND purpose = 'SIGN' FOR UPDATE`;
  if (!cer?.user_id || cer.user_id !== peek.user_id) throw new CeremonyRefused();
  let expected: string;
  try {
    expected = sha256Hex(a.challenge());
  } catch { throw new CeremonyRefused(); }
  // Bound to THE CALLER'S request by its challenge: a signing ceremony opened for another request never matches.
  if (cer.challenge_hash !== expected) throw new CeremonyRefused();
  if (!(await consumeCeremony(tx, { id: a.ceremonyId, browserNonceHash: a.browserNonceHash, purpose: 'SIGN' }))) throw new CeremonyRefused();
  return { signerId: cer.user_id };
}
