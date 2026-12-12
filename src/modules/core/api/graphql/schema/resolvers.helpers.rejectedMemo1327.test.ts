/**
 * #1327: a rejected gate read is not an answer. The request memos behind the
 * memory-read gate must not keep a rejection, or a one-shot fault replays
 * through every later ask in the request (a saved rule's non-null state field
 * then fails the whole mutation). Each eviction below has its own pin.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';

import { coreNeeds, type MemoryAccessRules } from '../../../needs.js';
import { type Context, getAccessibleMemoryIds, isMemoryReadableCached, isMemoryReadableFresh } from './resolvers.helpers.js';

// The App fold, as the gate asks it: the register's `appIdReach.reach` (#6153 S4), swapped for a fake in the record
// `platform` provides, and the record put back after each test.
const getPrincipalAppMemoryAccess = vi.fn<MemoryAccessRules['appIdReach']['reach']>();
let providedRules: () => MemoryAccessRules;
beforeEach(() => {
  providedRules = coreNeeds.use('memoryAccessRules');
  const real = providedRules();
  const rules: MemoryAccessRules = { ...real, appIdReach: { ...real.appIdReach, reach: getPrincipalAppMemoryAccess } };
  coreNeeds.provide('memoryAccessRules', 'platform', () => rules);
});
afterEach(() => { coreNeeds.provide('memoryAccessRules', 'platform', providedRules); });

const FAULT = new Error('one-shot fault');
let memoryId: string;
let userId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'acme', urn: 'acme.com' } });
  memoryId = (await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: 'acme.com:kb', name: 'kb', class: 'knowledge', visibility: 'ORGANIZATION' },
  })).id;
  userId = (await db.user.create({ data: { githubId: 72011, githubUsername: 'stranger1327' } })).id;
});
afterEach(() => { vi.restoreAllMocks(); vi.mocked(getPrincipalAppMemoryAccess).mockReset(); });

const ctxFor = (): Context => ({ db, roles: [], userId, appId: generateId() }) as unknown as Context;

describe('#1327 — a rejected gate read is evicted, never replayed', () => {
  it('appDerivedMemoryIdCache: a one-shot fold fault rejects once, then the same request asks again', async () => {
    vi.mocked(getPrincipalAppMemoryAccess)
      .mockRejectedValueOnce(FAULT)
      .mockResolvedValue(new Map([[memoryId, 'read']]));
    const ctx = ctxFor();
    await expect(getAccessibleMemoryIds(ctx, memoryId)).rejects.toBe(FAULT);
    expect(ctx.appDerivedMemoryIdCache).toBeUndefined();
    await expect(getAccessibleMemoryIds(ctx, memoryId)).resolves.toEqual([memoryId]);
    expect(getPrincipalAppMemoryAccess).toHaveBeenCalledTimes(2);
  });

  it('isMemoryReadableCached: a one-shot rejection is not replayed to the next ask', async () => {
    vi.mocked(getPrincipalAppMemoryAccess)
      .mockRejectedValueOnce(FAULT)
      .mockResolvedValue(new Map([[memoryId, 'read']]));
    const ctx = ctxFor();
    await expect(isMemoryReadableCached(ctx, memoryId)).rejects.toBe(FAULT);
    expect(ctx.memoryReadCache?.has(memoryId)).toBe(false);
    await expect(isMemoryReadableCached(ctx, memoryId)).resolves.toBe(true);
  });

  it('isMemoryReadableFresh: a rejected fresh answer does not replace the memo with a rejection', async () => {
    vi.mocked(getPrincipalAppMemoryAccess).mockRejectedValueOnce(FAULT).mockResolvedValue(new Map([[memoryId, 'read']]));
    const ctx = ctxFor();
    await expect(isMemoryReadableFresh(ctx, memoryId)).rejects.toBe(FAULT);
    expect(ctx.memoryReadCache?.has(memoryId)).toBe(false);
    await expect(isMemoryReadableCached(ctx, memoryId)).resolves.toBe(true);
  });

  it('control: a persistent fault still reaches the asker every time (fails closed, nothing invented)', async () => {
    vi.mocked(getPrincipalAppMemoryAccess).mockRejectedValue(FAULT);
    const ctx = ctxFor();
    await expect(isMemoryReadableCached(ctx, memoryId)).rejects.toBe(FAULT);
    await expect(isMemoryReadableCached(ctx, memoryId)).rejects.toBe(FAULT);
  });
});
