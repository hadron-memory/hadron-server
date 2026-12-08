/**
 * Re-verification of a stored NODE-APPROVAL signature on read (#1632, cor:dmo:130:04 "invalid").
 *
 * Moved here from `auth/lib/signing/verify.ts` by #6153: what is signed is `core`'s (the payload of a node
 * approval), and only `core` calls this. Proving the assertion over those bytes stays `auth`'s
 * (`storedAssertionVerifies`, which also keeps the one bounded cache of verdicts). No check changed: the same cache
 * key, the same payload, the same order.
 */
import { createHash } from 'node:crypto';
import { storedAssertionVerifies, type AssertionParts, type VerifierCredential } from '../../../auth/lib/signing/verify.js';
import { signaturePayloadBytes, type SignaturePayloadInput } from './payload.js';

/** A stored signature record, as re-verification needs it. */
export interface StoredSignature extends AssertionParts, SignaturePayloadInput {
  id: string;
  payloadVersion: string;
}

/** The cache key binds the record to its exact assertion bytes (SEC-3). */
function cacheKey(record: StoredSignature, rpId: string): string {
  const h = createHash('sha256');
  for (const part of [record.authenticatorData, record.clientDataJson, record.signature]) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(part.length);
    h.update(len).update(part);
  }
  return `${record.id}:${rpId}:${h.digest('hex')}`;
}

/**
 * Re-verification on read (cor:dmo:130:04 "invalid"): the stored assertion
 * against the stored public key, the challenge rebuilt from the record's own
 * pinned payload, the RP ID hash, UV and `webauthn.get`. The origin was
 * enforced at completion and is not re-checked, so an allowlist change never
 * turns historical signatures invalid (#1632 contract note, gap 6). Any
 * failure, including an unbuildable payload version, is `false`: invalid.
 */
export async function signatureRecordVerifies(record: StoredSignature, credential: VerifierCredential, rpId: string): Promise<boolean> {
  return storedAssertionVerifies({
    cacheKey: cacheKey(record, rpId),
    payload: () => signaturePayloadBytes(record.payloadVersion, record),
    assertion: record,
    credential,
    rpId,
  });
}
