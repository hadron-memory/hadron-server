import { describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { waitForLockWaitersOfType } from '../../../../shared/test/lockWait.js';
import { retryOnSerializationFailure, TransactionRetrySignal } from '../../../../shared/lib/serializableRetry.js';
import { AuthoritySnapshotStale, lockAuthorityAnchors } from './authorityAnchors.js';

describe('authorization anchor locks', () => {
  it.each(['org', 'memory', 'app', 'user', 'connection', 'agent', 'invitation'] as const)(
    'makes a %s revoker wait for an in-flight grant transaction', async (kind) => {
    const anchor = { kind, id: `anchor-${Date.now()}-${Math.random()}` };
    let held!: () => void;
    let release!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const grant = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [anchor], 'shared');
      held();
      await gate;
    }, { timeout: 15_000 });
    await holding;

    let revoked = false;
    const revoke = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [anchor], 'exclusive');
      revoked = true;
    }, { timeout: 15_000 });
    try {
      await waitForLockWaitersOfType(db, 'advisory', 1, 2_000);
      expect(revoked).toBe(false);
    } finally {
      release();
      await Promise.allSettled([grant, revoke]);
    }
    expect(revoked).toBe(true);
  });
});

describe('AuthoritySnapshotStale', () => {
  // #6153: the shared retry no longer names this class; it re-runs on the general signal this class extends.
  it('is the retry signal of `shared`, with its own name and message, and the shared retry re-runs the transaction on it', async () => {
    const stale = new AuthoritySnapshotStale();
    expect(stale).toBeInstanceOf(TransactionRetrySignal);
    expect(stale).toBeInstanceOf(Error);
    expect(stale.name).toBe('AuthoritySnapshotStale');
    expect(stale.message).toBe('Authority snapshot is stale; retry the transaction');

    let calls = 0;
    const out = await retryOnSerializationFailure(async () => {
      calls++;
      if (calls === 1) throw new AuthoritySnapshotStale();
      return 'decided again';
    });
    expect(out).toBe('decided again');
    expect(calls).toBe(2);
  });
});
