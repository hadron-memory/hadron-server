/**
 * #6153: what the test setup provides for `cleanDb`'s two steps (`src/shared/test/cleanupSteps.ts`,
 * `registerHooks.ts`), and that `cleanDb` still does for `analytics` and `billing` what its two direct calls did.
 *
 * `shared/test/helpers.ts` called `drainNodeUsage` and `clearPriceCache` itself until this cut. Held here: the
 * recorder's writes in flight are waited for before any row is removed (#1189), the price cache is empty afterwards
 * (#5021), and both act on the module instance that was current when the helper file was loaded, as a static import
 * did, also after a test reset the modules.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { testCleanupNeeds } from '../../shared/test/cleanupSteps.js';
import { trackUsageWrite } from '../../modules/analytics/lib/usageRecorder.js';
import { priceCache } from '../../modules/billing/lib/metering/priceCache.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const cached = () => ({ row: null, fetchedAt: Date.now(), nextEffectiveAt: null });

/** A usage write that is still in flight, and reports how many signing keys existed when it finished. */
function slowWrite(track: typeof trackUsageWrite): { keysWhenFinished: () => number | null } {
  let keys: number | null = null;
  track(db, sleep(300).then(async () => { keys = await db.stampSigningKey.count(); }));
  return { keysWhenFinished: () => keys };
}

beforeEach(async () => {
  await cleanDb(db);
  // `stamp_signing_keys` is in the first statement of the cleanup: a write that finishes while this row exists
  // finished before the cleanup removed anything.
  await db.$executeRaw`INSERT INTO stamp_signing_keys (key_material) VALUES ('test-cleanup-6153')`;
});
afterAll(async () => { await cleanDb(db); });

describe('what the test setup provides for cleanDb', () => {
  it('names `analytics` for the writes to finish and `billing` for the state to forget', () => {
    expect(testCleanupNeeds.providers()).toEqual({ writesToFinish: ['analytics'], stateToForget: ['billing'] });
  });

  it('waits for a usage write in flight before it removes any row', async () => {
    const write = slowWrite(trackUsageWrite);
    await cleanDb(db);
    expect(write.keysWhenFinished()).toBe(1);
    expect(await db.stampSigningKey.count()).toBe(0);
  });

  it('leaves the price cache empty', async () => {
    priceCache.set('test-cleanup-6153', cached());
    await cleanDb(db);
    expect(priceCache.size).toBe(0);
  });

  it('acts on the modules as they were when the helper file was loaded, also after a module reset', async () => {
    vi.resetModules();
    const freshRecorder = await import('../../modules/analytics/lib/usageRecorder.js');
    const freshPrices = await import('../../modules/billing/lib/metering/priceCache.js');
    expect(freshRecorder.trackUsageWrite).not.toBe(trackUsageWrite);
    expect(freshPrices.priceCache).not.toBe(priceCache);

    // The code this file imported at its top still writes through the first instances, so those are the ones a
    // cleanup has to wait for and to empty. The fresh instances belong to whatever was imported after the reset.
    const write = slowWrite(trackUsageWrite);
    priceCache.set('test-cleanup-6153', cached());
    freshPrices.priceCache.set('test-cleanup-6153', cached());

    await cleanDb(db);

    expect(write.keysWhenFinished()).toBe(1);
    expect(priceCache.size).toBe(0);
    expect(freshPrices.priceCache.size).toBe(1);
  });
});
