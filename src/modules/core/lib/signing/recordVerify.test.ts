/**
 * #6153: re-verification of a stored node-approval signature, in the module that owns what is signed. The check and
 * the bounded cache of verdicts are `auth`'s (`storedAssertionVerifies`); this file holds what `core` adds to it:
 * the cache key, which binds a verdict to the record's exact assertion bytes (SEC-3), and the payload, rebuilt from
 * the record's own pinned version and never from the current one.
 */
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { softPasskey } from '../../../auth/test/softPasskey.js';
import { clearSignatureVerifyCache } from '../../../auth/lib/signing/verify.js';
import { SIGNATURE_PAYLOAD_V3, signaturePayloadBytes } from './payload.js';
import { signatureRecordVerifies, type StoredSignature } from './recordVerify.js';

const RP = 'example.test';
const ORIGIN = 'https://sign.example.test';

beforeEach(() => clearSignatureVerifyCache());

function signed(key = softPasskey()) {
  const pins = { nodeId: 'node-6153', approvalHash: 'a'.repeat(64), requestId: randomBytes(16).toString('base64url') };
  const assertion = key.assert({ payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, pins), origin: ORIGIN, rpId: RP });
  const record: StoredSignature = { id: 'sig-1', payloadVersion: SIGNATURE_PAYLOAD_V3, ...pins, ...assertion };
  const credential = { credentialId: key.credentialId, publicKey: key.cosePublicKey, counter: 0n };
  return { key, pins, record, credential };
}

describe('re-verifying a stored node-approval signature', () => {
  it('verifies the assertion the passkey made over the record\'s own pins, and not over other pins', async () => {
    const { record, credential } = signed();
    expect(await signatureRecordVerifies(record, credential, RP)).toBe(true);
    clearSignatureVerifyCache();
    expect(await signatureRecordVerifies({ ...record, approvalHash: 'b'.repeat(64) }, credential, RP)).toBe(false);
  });

  it('a verdict is bound to the exact assertion bytes: the same record id with other bytes is judged again (SEC-3)', async () => {
    const { record, credential } = signed();
    expect(await signatureRecordVerifies(record, credential, RP)).toBe(true);
    // The same row id, its signature replaced in storage by another key's. A key that named only the record would
    // answer the cached "valid".
    const forged = softPasskey().assert({ payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, record), origin: ORIGIN, rpId: RP });
    expect(await signatureRecordVerifies({ ...record, ...forged }, credential, RP)).toBe(false);
    // And the first verdict is still the first record's.
    expect(await signatureRecordVerifies(record, credential, RP)).toBe(true);
  });

  it('rebuilds the payload from the record\'s own version: a version this server cannot build is invalid', async () => {
    const { record, credential } = signed();
    // The assertion is a good v3 one; the record claims a retired version. Judged as the current version it would verify.
    expect(await signatureRecordVerifies({ ...record, id: 'sig-v1', payloadVersion: 'hadron-signature-v1' }, credential, RP)).toBe(false);
    expect(await signatureRecordVerifies({ ...record, id: 'sig-v3' }, credential, RP)).toBe(true);
  });
});
