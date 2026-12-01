import { describe, expect, it, vi } from 'vitest';
import type { Context } from './resolvers.helpers.js';
import { previewAppDeleteAuthority } from './appDeleteAccess.js';

const app = { id: 'app', organizationId: 'org', ownerUserId: null, deletedAt: null };
const ctx = (transaction: (...args: any[]) => Promise<void>) => ({ db: { $transaction: transaction }, userId: 'user' }) as unknown as Context;
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

describe('App preview contention across requests', () => {
  it('lets a second request progress while one request has a list queued', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const aTx = vi.fn(() => held);
    const bTx = vi.fn(async () => {});
    const a = ctx(aTx), b = ctx(bTx);
    const list = Array.from({ length: 5 }, () => previewAppDeleteAuthority(a, app));
    const settled = Promise.allSettled(list);
    const other = previewAppDeleteAuthority(b, app);
    await tick();
    const aStarted = aTx.mock.calls.length;
    const bStarted = bTx.mock.calls.length;
    release();
    await Promise.allSettled([other, settled]);
    expect(aStarted).toBe(1);
    expect(bStarted).toBe(1);
  });

  it('times out a queued request and never starts its transaction later', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const blockedTx = vi.fn(() => held);
    const lateTx = vi.fn(async () => {});
    const first = previewAppDeleteAuthority(ctx(blockedTx), app);
    const second = previewAppDeleteAuthority(ctx(blockedTx), app);
    const third = previewAppDeleteAuthority(ctx(lateTx), app);
    const results = Promise.allSettled([first, second, third]);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const lateBefore = lateTx.mock.calls.length;
    release();
    const outcomes = await results;
    await tick();
    expect(blockedTx).toHaveBeenCalledTimes(2);
    expect(lateBefore).toBe(0);
    expect(lateTx).not.toHaveBeenCalled();
    expect(outcomes[2].status).toBe('rejected');
  }, 5000);
});
