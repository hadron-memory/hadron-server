/**
 * Re-verification of a stored GRANT signature on read (#3649 slice D, #5001).
 *
 * Moved here from `auth/lib/signing/verify.ts` by #6153: what is signed is `platform`'s (a grant's pins, or a
 * selection of grants), and only `platform` calls this. Proving the assertion over those bytes stays `auth`'s
 * (`storedAssertionVerifies`, which also keeps the one bounded cache of verdicts). No check changed: the same cache
 * key, the same payload, the same order.
 */
import { createHash } from 'node:crypto';
import { storedAssertionVerifies, type AssertionParts, type VerifierCredential } from '../../../auth/lib/signing/verify.js';
import { grantSignaturePayloadBytes, type GrantSignaturePayloadInput } from './grantPayload.js';
import { GRANT_SELECTION_PAYLOAD_V1, grantSelectionPayloadBytes } from './grantSelectionPayload.js';

/** A stored grant signature record, as re-verification needs it (#3649 slice D). */
export interface StoredGrantSignature extends AssertionParts, GrantSignaturePayloadInput {
  id: string;
  payloadVersion: string;
  /**
   * #5001: for a record signed as part of a selection, the touch record's KEPT signed item list (grant id, version, terms hash, in
   * signed order). The bytes are rebuilt from it and never from the grants as they are now; the record's own grant, version and
   * terms hash must be one of those items. Absent for a one-grant record: a selection-version record without it is invalid, and a
   * one-grant record never reaches the selection builder.
   */
  selection?: { selectionId: string; items: Array<{ grantId: string; version: number; termsHash: string }> };
}

/** The payload bytes a stored grant record signed, by its payload version; a throw (or null) means the record cannot verify. */
function storedGrantPayload(record: StoredGrantSignature): Buffer | null {
  if (record.payloadVersion === GRANT_SELECTION_PAYLOAD_V1) {
    const sel = record.selection;
    if (!sel || !sel.items.some((i) => i.grantId === record.grantId && i.version === record.recordVersion && i.termsHash === record.termsHash)) return null;
    return grantSelectionPayloadBytes(record.payloadVersion, {
      selectionId: sel.selectionId, items: sel.items.map((i) => ({ grantId: i.grantId, recordVersion: i.version, termsHash: i.termsHash })),
    });
  }
  // The one-grant builder refuses every other version, so a selection record can never be judged as v1.
  if (record.selection) return null;
  return grantSignaturePayloadBytes(record.payloadVersion, record);
}

/**
 * #3649 slice D (cor:acl:140:07; cor:dmo:130:04 "invalid" mirror): re-verification of a stored GRANT signature on read.
 * The same checks as `core`'s `signatureRecordVerifies`, with the challenge rebuilt from the record's own pins (grant,
 * version, terms hash, request) by the grant payload builder, so a node assertion never verifies here and the reverse.
 * Unlike the node cache, the key binds the rebuilt payload bytes as well as the assertion bytes: a pin altered after a
 * cached read re-verifies (and fails) instead of reusing the earlier verdict. Any failure is `false`: invalid.
 */
export async function grantSignatureRecordVerifies(record: StoredGrantSignature, credential: VerifierCredential, rpId: string): Promise<boolean> {
  let payload: Buffer;
  try {
    const built = storedGrantPayload(record);
    if (!built) return false;
    payload = built;
  } catch {
    return false;
  }
  const h = createHash('sha256');
  for (const part of [payload, record.authenticatorData, record.clientDataJson, record.signature, credential.publicKey]) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(part.length);
    h.update(len).update(part);
  }
  return storedAssertionVerifies({
    cacheKey: `grant:${record.id}:${rpId}:${h.digest('hex')}`,
    payload: () => payload,
    assertion: record,
    credential,
    rpId,
  });
}
