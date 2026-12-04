import { describe, expect, it, vi } from 'vitest';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { previewAppDeleteAuthority } from './appDeleteAccess.js';

const app = { id: 'app', organizationId: 'org', ownerUserId: null, deletedAt: null };
const ctx = (transaction: (...args: any[]) => Promise<void>, userId = 'user') => ({ db: { $transaction: transaction }, userId }) as unknown as Context;
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

describe('App preview contention across requests', () => {
  it('lets a second request progress while one request has a list queued', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const aTx = vi.fn(() => held);
    const bTx = vi.fn(async () => {});
    const a = ctx(aTx, 'tenant-a-user'), b = ctx(bTx, 'tenant-b-user');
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
    const first = previewAppDeleteAuthority(ctx(blockedTx, 'tenant-a-user'), app);
    const second = previewAppDeleteAuthority(ctx(blockedTx, 'tenant-b-user'), app);
    const third = previewAppDeleteAuthority(ctx(lateTx, 'tenant-c-user'), app);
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

  it('also expires a row waiting behind its own request and never runs it later', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const transaction = vi.fn(() => held);
    const request = ctx(transaction);
    const first = previewAppDeleteAuthority(request, app);
    const second = previewAppDeleteAuthority(request, app);
    const results = Promise.allSettled([first, second]);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    release();
    const outcomes = await results;
    await tick();
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(outcomes[1].status).toBe('rejected');
  }, 5000);
});
