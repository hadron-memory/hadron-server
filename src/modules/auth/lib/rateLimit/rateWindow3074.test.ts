import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { RATE_WINDOW_MARGIN_MS, RATE_WINDOW_MAX_SLEEP_MS, rateBoundaryLeadWaitMs, rateWindowWaitMs, untilBeforeRateBoundary, withinOneRateWindow } from '../../../../shared/test/rateWindow.js';
import { DEFAULTS } from './config.js';
import { admitRate, assertRateReadiness } from './index.js';

const ring = { current:'old',keys:{old:'1'.repeat(64)} };
const id = { principal:'USER:w',key:'USER_KEY:w',ip:'192.0.2.9',internal:false };
beforeEach(async () => { vi.stubEnv('RATE_LIMIT_KEYRING',JSON.stringify(ring)); await cleanDb(db); await assertRateReadiness(db); });
afterEach(() => vi.unstubAllEnvs());

describe('#3074 withinOneRateWindow', () => {
  it('waits only when less than the margin remains, per the class window length', () => {
    expect(rateWindowWaitMs(0, 60)).toBe(0);
    expect(rateWindowWaitMs(54_999, 60)).toBe(0);
    expect(rateWindowWaitMs(55_000, 60)).toBe(0);
    expect(rateWindowWaitMs(55_001, 60)).toBe(5_029);
    expect(rateWindowWaitMs(59_990, 60)).toBe(40);
    // 15 min and 1 h classes: 55 s into a 60 s minute is nowhere near their boundary.
    expect(rateWindowWaitMs(55_000, 900)).toBe(0);
    expect(rateWindowWaitMs(900_000 - 1_000, 900)).toBe(1_030);
    expect(rateWindowWaitMs(3_600_000 - 1_000, 3600)).toBe(1_030);
  });

  it('#3480 never sleeps longer than RATE_WINDOW_MAX_SLEEP_MS, for every class window length', () => {
    const windows = [...new Set(Object.values(DEFAULTS).map(d => d.windowSeconds))];
    expect(windows).toEqual(expect.arrayContaining([60, 900, 3600]));
    for (const w of windows) {
      const windowMs = w * 1000;
      // Every millisecond of the sleep zone, plus points across the rest of the window.
      for (let r = 1; r <= RATE_WINDOW_MARGIN_MS + 1; r++) expect(rateWindowWaitMs(windowMs - r, w)).toBeLessThanOrEqual(RATE_WINDOW_MAX_SLEEP_MS);
      for (let t = 0; t < windowMs; t += 997) expect(rateWindowWaitMs(t, w)).toBeLessThanOrEqual(RATE_WINDOW_MAX_SLEEP_MS);
    }
    expect(rateWindowWaitMs(60_000 - 1, 60)).toBe(RATE_WINDOW_MAX_SLEEP_MS - (RATE_WINDOW_MARGIN_MS - 1));
    expect(rateWindowWaitMs(60_000 - (RATE_WINDOW_MARGIN_MS - 1), 60)).toBe(RATE_WINDOW_MAX_SLEEP_MS - 1);
  });

  it('#3099 rateBoundaryLeadWaitMs lands msBefore before the NEXT boundary when less than msBefore remains', () => {
    // Plenty left: unchanged, sleep down to the lead.
    expect(rateBoundaryLeadWaitMs(0, 60, 1_000)).toBe(59_000);
    expect(rateBoundaryLeadWaitMs(58_000, 60, 1_000)).toBe(1_000);
    // Exactly the lead left: already there.
    expect(rateBoundaryLeadWaitMs(59_000, 60, 1_000)).toBe(0);
    // Less than the lead left (the late start): target the FOLLOWING boundary.
    expect(rateBoundaryLeadWaitMs(59_001, 60, 1_000)).toBe(59_999);
    expect(rateBoundaryLeadWaitMs(59_999, 60, 1_000)).toBe(59_001);
    // Every late start waits into the next window and wakes with exactly the lead left.
    for (const w of [60, 900, 3600]) {
      const windowMs = w * 1000;
      for (let r = 1; r < 1_000; r++) {
        const now = windowMs * 7 - r;
        const wait = rateBoundaryLeadWaitMs(now, w, 1_000);
        expect(windowMs - ((now + wait) % windowMs)).toBe(1_000);
        expect(wait).toBeGreaterThan(0);
      }
    }
  });

  it('a sequence forced across the boundary escapes the limit; the helper keeps it in one window', async () => {
    await db.rateLimitPolicy.update({ where:{fieldClass:'FAN_OUT_READS'},data:{principalLimit:1,keyLimit:100,ipLimit:100,enforcementMode:'ENFORCING'} });
    // Without the helper: first admission 1 s before a boundary, second just past it.
    await untilBeforeRateBoundary(db,60,1_000);
    await admitRate(db,'FAN_OUT_READS',id);
    await new Promise(r => setTimeout(r,1_100));
    await expect(admitRate(db,'FAN_OUT_READS',id)).resolves.toMatchObject({admitted:true});
    expect(await db.rateLimitBucket.count({where:{dimension:'principal'}})).toBe(2);
    // With the helper, from the same just-past-boundary position the sequence stays in one window.
    await cleanDb(db); await assertRateReadiness(db);
    await db.rateLimitPolicy.update({ where:{fieldClass:'FAN_OUT_READS'},data:{principalLimit:1,keyLimit:100,ipLimit:100,enforcementMode:'ENFORCING'} });
    await untilBeforeRateBoundary(db,60,1_000);
    await withinOneRateWindow(db,'FAN_OUT_READS');
    await admitRate(db,'FAN_OUT_READS',id);
    await new Promise(r => setTimeout(r,1_100)); // the same gap that crossed the boundary above
    await expect(admitRate(db,'FAN_OUT_READS',id)).rejects.toMatchObject({extensions:{code:'RATE_LIMITED'}});
    expect(await db.rateLimitBucket.count({where:{dimension:'principal'}})).toBe(1);
  }, 150_000);
});
