/**
 * #5507 — the three projection rules of cor:agt:140:02 rev 7 (Holger, 2026-11-28, hadron-cli#3274 item 3):
 * a jump is used, not a rate; a fall restarts the series; whole steps. Pure module, no database.
 *
 * Cases A to H below are the evaluation's pin script from hadron-cli#3274 (the "Evaluation, AT0.11039.1" comment, section 3,
 * run there against main 886e232a), copied here because an external comment can change. Each asserts what the NEW rules
 * answer. The boundary cases beneath them are this PR's own.
 */
import { describe, expect, it } from 'vitest';
import {
  projectWindow, FIVE_HOUR_MINUTES, SEVEN_DAY_MINUTES, JUMP_MIN_RISE_PCT, JUMP_MAX_GAP_MS, LOOKBACK_MIN_RISE_PCT,   type UsageSnapshot, type WindowKind,
} from './projection.js';

/** The just-under values are derived from the imported bars, never hardcoded (#5510 F3). */
const JUMP_GAP_MIN = JUMP_MAX_GAP_MS / 60_000;
const JUST_UNDER_RISE = JUMP_MIN_RISE_PCT - 0.1;
const JUST_UNDER_LOOKBACK_RISE = LOOKBACK_MIN_RISE_PCT - 0.1;

const NOW = new Date('2026-11-10T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * MIN);

function snap(window: WindowKind, minutesAgo: number, pct: number, resetsInHours: number): UsageSnapshot {
  return {
    label: 'a', family: 'glm', host: 'h', observedAt: at(minutesAgo),
    windows: { [window]: { pct, resetsAt: new Date(NOW.getTime() + resetsInHours * HOUR) } },
    workers: ['A', 'B'], workersConfigured: true,
  };
}
function series(window: WindowKind, fromMin: number, stepMin: number, pctAt: (m: number) => number, resetsInHours: number): UsageSnapshot[] {
  const out: UsageSnapshot[] = [];
  for (let m = fromMin; m >= 0; m -= stepMin) out.push(snap(window, m, pctAt(m), resetsInHours));
  return out;
}
const run = (h: UsageSnapshot[], w: WindowKind) => projectWindow(h, w, NOW).projection;

const W = SEVEN_DAY_MINUTES;
const steady = (m: number) => 10 + (0.5 * (30 * 60 - m)) / 60; // 7-day window: 0.5%/h, 25% used now, 100 h to the reset
const s5 = (m: number) => 10 + (5 * (120 - m)) / 60; // 5-hour window: 5%/h, 20% used now, 2.5 h to the reset

describe('#5507 pin cases A to H (hadron-cli#3274), under the new rules', () => {
  it('A baseline: steady 0.5%/h projects 75%', () => {
    const p = run(series(W, 30 * 60, 15, steady, 100), W);
    // The 1-hour lookback rises 0.5 points, under 2: it does not count (whole steps), so 6 h and 24 h give MEDIUM.
    expect(p).toMatchObject({ status: 'PROJECTED', usedPct: 25, lowPctAtReset: 75, highPctAtReset: 75, runsOutAt: null, confidence: 'MEDIUM' });
  });

  it('B +15 points 10 minutes ago is used, not burn: used 40, burn 0.5, about 90%, no run-out time (was 100% with a run-out at HIGH)', () => {
    const p = run(series(W, 30 * 60, 5, (m) => steady(m) + (m <= 10 ? 15 : 0), 100), W);
    expect(p.usedPct).toBe(40);
    expect(p.burn).toEqual({ lowPctPerHour: 0.5, highPctPerHour: 0.5 });
    expect(p).toMatchObject({ lowPctAtReset: 90, highPctAtReset: 90, runsOutAt: null });
    // The 1-hour lookback rose 0.5 points once the jump is out: under 2, so it does not count; 6 h and 24 h do.
    expect(p.confidence).toBe('MEDIUM');
  });

  it('C +15 points 3 hours ago: the same, the jump stays out of the 6 h and 24 h burns too', () => {
    const p = run(series(W, 30 * 60, 5, (m) => steady(m) + (m <= 180 ? 15 : 0), 100), W);
    expect(p.usedPct).toBe(40);
    expect(p.burn).toEqual({ lowPctPerHour: 0.5, highPctPerHour: 0.5 });
    expect(p).toMatchObject({ lowPctAtReset: 90, highPctAtReset: 90, runsOutAt: null });
  });

  it('D +15 points 20 hours ago: out of the 24 h burn as well', () => {
    const p = run(series(W, 30 * 60, 5, (m) => steady(m) + (m <= 20 * 60 ? 15 : 0), 100), W);
    expect(p.burn).toEqual({ lowPctPerHour: 0.5, highPctPerHour: 0.5 });
    expect(p).toMatchObject({ lowPctAtReset: 90, highPctAtReset: 90, runsOutAt: null });
  });

  it('E a 10-point fall 10 minutes ago restarts the series: three snapshots over 10 minutes are INSUFFICIENT_DATA', () => {
    const p = run(series(W, 30 * 60, 5, (m) => steady(m) - (m <= 10 ? 10 : 0), 100), W);
    expect(p).toMatchObject({ status: 'INSUFFICIENT_DATA', reason: 'TOO_FEW_SNAPSHOTS', usedPct: 15, runsOutAt: null, lowPctAtReset: null });
  });

  it('F 5-hour baseline: steady 5%/h from 20% used with 2.5 h left projects 32.5%', () => {
    const p = run(series(FIVE_HOUR_MINUTES, 120, 5, s5, 2.5), FIVE_HOUR_MINUTES);
    expect(p).toMatchObject({ status: 'PROJECTED', usedPct: 20, lowPctAtReset: 32.5, highPctAtReset: 32.5 });
  });

  it('G 5-hour window, +20 points 10 minutes ago: used 40, burn stays 5%/h (was 15 to 25), 52.5%', () => {
    const p = run(series(FIVE_HOUR_MINUTES, 120, 5, (m) => s5(m) + (m <= 10 ? 20 : 0), 2.5), FIVE_HOUR_MINUTES);
    expect(p.usedPct).toBe(40);
    expect(p.burn).toEqual({ lowPctPerHour: 5, highPctPerHour: 5 });
    expect(p).toMatchObject({ lowPctAtReset: 52.5, highPctAtReset: 52.5 });
  });

  it('H whole percents at a steady 0.5%/h: the 1-hour lookback (0 or 1 point) never counts, at any sampling phase', () => {
    for (const phase of [0, 10, 25, 40]) {
      const p = run(series(W, 30 * 60, 15, (m) => Math.floor(steady(m + phase)), 100), W);
      expect(p.status, `phase ${phase}`).toBe('PROJECTED');
      expect(p.confidence, `phase ${phase}`).toBe('MEDIUM');
      // 6 h (about 3 points) and 24 h (about 12) count: the burn sits near 0.5, not the 0-or-1 swing of the 1 h lookback (0 to 1 %/h).
      expect(p.burn!.lowPctPerHour, `phase ${phase}`).toBeGreaterThanOrEqual(0.25);
      expect(p.burn!.highPctPerHour, `phase ${phase}`).toBeLessThanOrEqual(0.75);
    }
  });
});

describe('#5507 the worked case of cor:agt:140:02', () => {
  it('25% used, steady 0.5%/h, 100 h left: 75%; with +15 points between snapshots 15 minutes apart: used 40, burn 0.5, 90%, no run-out', () => {
    const base = series(W, 30 * 60, 15, steady, 100);
    expect(run(base, W)).toMatchObject({ lowPctAtReset: 75, highPctAtReset: 75 });
    const jumped = series(W, 30 * 60, 15, (m) => steady(m) + (m === 0 ? 15 : 0), 100);
    const p = run(jumped, W);
    expect(p).toMatchObject({ usedPct: 40, lowPctAtReset: 90, highPctAtReset: 90, runsOutAt: null });
    expect(p.burn).toEqual({ lowPctPerHour: 0.5, highPctPerHour: 0.5 });
  });
});

describe('#5507 boundary: a jump is a rise of 15 points in under 30 minutes', () => {
  /** Steady 0.5%/h with 30-minute samples, then a last pair `gap` minutes apart whose newest reading is EXACTLY `rise` above the one before. */
  const withStep = (rise: number, gap: number): UsageSnapshot[] => {
    const trend = (m: number) => 10 + (0.5 * (600 - m)) / 60;
    const out: UsageSnapshot[] = [];
    for (let m = gap + 240; m > gap; m -= 30) out.push(snap(W, m, trend(m), 100));
    out.push(snap(W, gap, trend(gap), 100));
    out.push(snap(W, 0, trend(gap) + rise, 100));
    return out;
  };

  it('15 points over 29 minutes is a jump; 14.9 points is not; 30 minutes apart is not', () => {
    const jump = run(withStep(JUMP_MIN_RISE_PCT, JUMP_GAP_MIN - 1), W);
    expect(jump.burn!.highPctPerHour).toBeLessThan(1);
    const under = run(withStep(JUST_UNDER_RISE, JUMP_GAP_MIN - 1), W);
    expect(under.burn!.highPctPerHour).toBeGreaterThan(10);
    const slow = run(withStep(JUMP_MIN_RISE_PCT, JUMP_GAP_MIN), W);
    expect(slow.burn!.highPctPerHour).toBeGreaterThan(10);
  });

  it('the jump counts in the used share, with history on both sides kept', () => {
    const p = run(withStep(JUMP_MIN_RISE_PCT, JUMP_GAP_MIN - 1), W);
    expect(p.usedPct).toBeCloseTo(10 + (0.5 * (600 - (JUMP_GAP_MIN - 1))) / 60 + JUMP_MIN_RISE_PCT, 6);
  });
});

describe('#5507 boundary: whole steps, a lookback counts only after a rise of 2 points', () => {
  /** Flat at 30, then rises over the last hour to `30 + total` (15-minute samples, three hours of history). */
  const climb = (total: number): UsageSnapshot[] =>
    series(W, 180, 15, (m) => 30 + (m >= 60 ? 0 : total * ((60 - m) / 60)), 100);

  it('a rise of exactly 2 over each lookback counts all three (HIGH); 1.9 counts only the longest (LOW)', () => {
    expect(run(climb(LOOKBACK_MIN_RISE_PCT), W).confidence).toBe('HIGH');
    const p = run(climb(JUST_UNDER_LOOKBACK_RISE), W);
    expect(p.confidence).toBe('LOW');
    expect(p.status).toBe('PROJECTED');
  });

  it('an idle account still projects a burn of 0: the longest lookback always counts', () => {
    const p = run(series(W, 180, 15, () => 40, 100), W);
    expect(p).toMatchObject({ status: 'PROJECTED', lowPctAtReset: 40, highPctAtReset: 40, runsOutAt: null, confidence: 'LOW' });
    expect(p.burn).toEqual({ lowPctPerHour: 0, highPctPerHour: 0 });
  });
});

describe('#5507 a fall restarts the series', () => {
  it('earlier snapshots give no burns: only the history after the fall is used', () => {
    // 1%/h up to 50% at 150 minutes ago, a 10-point fall at 120, then 0.5%/h from 40%.
    const pct = (m: number) => (m >= 150 ? 50 - ((m - 150) / 60) * 1 : 40 + ((120 - m) / 60) * 0.5);
    const p = run(series(W, 600, 30, pct, 100), W);
    expect(p.status).toBe('PROJECTED');
    expect(p.burn).toEqual({ lowPctPerHour: 0.5, highPctPerHour: 0.5 });
    expect(p.confidence).toBe('LOW');
  });

  it('the INSUFFICIENT_DATA thresholds apply to what is left', () => {
    // A fall 20 minutes ago leaves 2 snapshots over 20 minutes of a long, healthy history.
    const pct = (m: number) => (m > 20 ? 40 + (600 - m) / 60 : 35 + (20 - m) / 60);
    const p = run(series(W, 600, 10, pct, 100), W);
    expect(p).toMatchObject({ status: 'INSUFFICIENT_DATA', reason: 'TOO_FEW_SNAPSHOTS' });
  });

  it('a fall of any size restarts; an equal reading does not', () => {
    const flat = series(W, 180, 30, (m) => (m === 0 ? 40 : 40), 100);
    expect(run(flat, W).status).toBe('PROJECTED');
    const tiny = series(W, 180, 30, (m) => (m === 90 ? 39.9 : 40), 100);
    expect(run(tiny, W)).toMatchObject({ status: 'PROJECTED' });
    expect(run(tiny, W).confidence).toBe('LOW');
  });
});

describe('#5507 the weekly shape (cor:agt:140:02 rev 9): a jump and the pre-fall pairs of a cycle are left out of its hour-of-week rates', () => {
  /**
   * 14 days of 15-minute samples ending now; the 7-day window resets at day 2, 9 and 16 (so the cycle in force has 2 days left).
   * 0.1 points per active step (08:00-20:00 UTC). Options add ONE +15 jump at `jumpDay`, and a 1-point fall at `fallDay` with the
   * cycle's pairs before it (from day 7) running `heavy` times faster.
   */
  function fortnight(o: { jumpDay?: number; fallDay?: number; heavy?: number }): UsageSnapshot[] {
    const out: UsageSnapshot[] = [];
    const start = NOW.getTime() - 14 * 24 * HOUR;
    const day = (t: number) => (t - start) / (24 * HOUR);
    let pct = 0;
    let reset = start + 2 * 24 * HOUR;
    let jumped = false; let fell = false;
    for (let t = start; t <= NOW.getTime(); t += 15 * MIN) {
      if (t >= reset) { pct = 0; reset += 7 * 24 * HOUR; }
      const hour = new Date(t).getUTCHours();
      const heavy = o.heavy !== undefined && o.fallDay !== undefined && day(t) >= 7 && day(t) < o.fallDay ? o.heavy : 1;
      pct += hour >= 8 && hour < 20 ? 0.1 * heavy : 0;
      if (o.jumpDay !== undefined && !jumped && day(t) >= o.jumpDay) { pct += 15; jumped = true; }
      if (o.fallDay !== undefined && !fell && day(t) >= o.fallDay) { pct -= 1; fell = true; }
      out.push({ label: 'a', family: 'claude', host: 'h', observedAt: new Date(t), windows: { [W]: { pct, resetsAt: new Date(reset) } }, workers: ['A'], workersConfigured: true });
    }
    return out;
  }
  const spread = (p: ReturnType<typeof run>) => p.highPctAtReset! - p.usedPct!;

  it('a 15-point jump in an earlier cycle does not inflate the hour bucket it fell in', () => {
    const base = run(fortnight({}), W);
    expect(base).toMatchObject({ status: 'PROJECTED', shape: 'WEEKLY' });
    const jumped = run(fortnight({ jumpDay: 8.4 }), W);
    expect(jumped.shape).toBe('WEEKLY');
    expect(spread(jumped)).toBeCloseTo(spread(base), 0);
    expect(jumped.runsOutAt).toBeNull();
  });

  it('a fall drops the pre-fall pairs of its cycle: a burst before the fall does not shape the week', () => {
    const calm = run(fortnight({ fallDay: 8.5 }), W);
    const burst = run(fortnight({ fallDay: 8.5, heavy: 5 }), W);
    expect(calm.shape).toBe('WEEKLY');
    expect(burst.shape).toBe('WEEKLY');
    expect(spread(burst)).toBeCloseTo(spread(calm), 3);
  });
});
