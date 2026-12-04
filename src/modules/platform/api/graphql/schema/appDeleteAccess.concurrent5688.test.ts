import { describe, expect, it, vi } from 'vitest';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { previewAppDeleteAuthority } from './appDeleteAccess.js';

const app = { id: 'app', organizationId: 'org', ownerUserId: null, deletedAt: null };

describe('App deletion previews under concurrent list resolution', () => {
  it('limits concurrent interactive transactions and releases capacity after failures', async () => {
    let inFlight = 0;
    let peak = 0;
    const pending: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const transaction = vi.fn(() => new Promise<void>((resolve, reject) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      pending.push({ resolve: () => { inFlight--; resolve(); }, reject: (error) => { inFlight--; reject(error); } });
    }));
    const ctx = { db: { $transaction: transaction }, userId: 'user' } as unknown as Context;
    const previews = Array.from({ length: 5 }, () => previewAppDeleteAuthority(ctx, app));
    // Attach rejection handlers before releasing a deliberately failing transaction.
    const settled = Promise.allSettled(previews);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const initialPeak = peak;
    try {
      // A failure must release a permit so later rows still complete.
      pending.shift()?.reject(new Error('database unavailable'));
      while (transaction.mock.calls.length < previews.length || pending.length) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        pending.shift()?.resolve();
      }
      const results = await settled;
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(4);
      expect(initialPeak).toBeLessThanOrEqual(1);
      expect(peak).toBeLessThanOrEqual(1);
    } finally {
      for (const waiter of pending) waiter.resolve();
    }
  });
});
