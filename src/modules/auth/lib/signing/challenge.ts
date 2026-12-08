/**
 * The WebAuthn challenge of a signature: the signing primitive every signed thing shares (#1632, cor:dmo:130:01).
 *
 * Moved down from `core/lib/signing/payload.ts` by #6153, unchanged. WHAT is signed (the payload bytes of a node
 * approval, of a grant, of a selection of grants) stays with the module that signs it; turning those bytes into the
 * challenge a passkey signs over is `auth`'s.
 */
import { createHash } from 'node:crypto';

/** The WebAuthn challenge: the 32 raw bytes of SHA-256 over the payload bytes. */
export function signatureChallenge(payload: Buffer): Buffer {
  return createHash('sha256').update(payload).digest();
}
