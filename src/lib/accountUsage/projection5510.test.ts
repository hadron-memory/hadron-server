/**
 * #5510 — the pins the #5509 review (F6, Charles) found missing around the #5507 rules; no behaviour change. Pure module, no database.
 * Each block names the mutant it kills. Constants come from the module, never hardcoded.
 */
import { describe, expect, it } from 'vitest';
import {
  projectWindow, SEVEN_DAY_MINUTES, JUMP_MIN_RISE_PCT, JUMP_MAX_GAP_MS, MIN_RATE_SPAN_MS, LOOKBACK_MIN_RISE_PCT,
  type UsageSnapshot, type WindowKind,
} from './projection.js';

const NOW = new Date('2026-11-10T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const W: WindowKind = SEVEN_DAY_MINUTES;
const GAP_MIN = JUMP_MAX_GAP_MS / MIN;
const RESET = new Date(NOW.getTime() + 100 * HOUR);
const snap = (minutesAgo: number, pct: number): UsageSnapshot => ({
  label: 'a', family: 'glm', host: 'h', observedAt: new Date(NOW.getTime() - minutesAgo * MIN),
  windows: { [W]: { pct, resetsAt: RESET } }, workers: ['A', 'B'], workersConfigured: true,
});
const run = (h: UsageSnapshot[]) => projectWindow(h, W, NOW).projection;
/** Points `[minutesAgo, pct]`, oldest first. */
const pts = (rows: [number, number][]) => rows.map(([m, p]) => snap(m, p));
const steady = (m: number) => 10 + (0.5 * (600 - m)) / 60; // 0.5%/h over a 10-hour history, 20% now

describe('#5510 the all-jump epoch (kills: removing the burns.length === 0 guard)', () => {
  it('an epoch whose every gap is a jump passes the span rule and answers INSUFFICIENT_DATA, not a garbage range', () => {
    // five snapshots 25 minutes apart (span 100 min, 5 snapshots), each 15 points above the last: every pair is a jump, so every
    // lookback's dt is net zero and under MIN_RATE_SPAN_MS.
    const step = GAP_MIN - 5;
    const rows: [number, number][] = [];
    for (let i = 4; i >= 0; i -= 1) rows.push([i * step, 5 + (4 - i) * JUMP_MIN_RISE_PCT]);
    expect(step * 4 * MIN).toBeGreaterThanOrEqual(HOUR);
    const p = run(pts(rows));
    expect(p).toMatchObject({ status: 'INSUFFICIENT_DATA', reason: 'TOO_FEW_SNAPSHOTS', usedPct: 65, runsOutAt: null, lowPctAtReset: null, burn: null });
  });
});

describe('#5510 a jump whose gap subtraction takes a lookback under MIN_RATE_SPAN_MS (kills: dt without the jump-gap subtraction)', () => {
  /** Steady history to 90 minutes ago, then silence, then a jump over 10 minutes and a small climb. */
  const build = () => {
    const rows: [number, number][] = [];
    for (let m = 600; m >= 90; m -= 30) rows.push([m, steady(m)]);
    const x = steady(90);
    rows.push([20, x]);
    rows.push([10, x + JUMP_MIN_RISE_PCT]);
    rows.push([0, x + JUMP_MIN_RISE_PCT + LOOKBACK_MIN_RISE_PCT + 0.5]);
    return pts(rows);
  };

  it('the 1-hour lookback has 20 minutes raw but 10 net of the jump: it is skipped, so its 15 %/h cannot enter the range', () => {
    expect(20 * MIN).toBeGreaterThanOrEqual(MIN_RATE_SPAN_MS);
    expect(10 * MIN).toBeLessThan(MIN_RATE_SPAN_MS);
    const p = run(build());
    expect(p.status).toBe('PROJECTED');
    expect(p.confidence).toBe('MEDIUM'); // 6 h and 24 h only
    expect(p.burn!.highPctPerHour).toBeLessThan(3);
  });
});

describe('#5510 a jump and a fall in one cycle; stacked jumps', () => {
  /** 15-minute samples (a 30-minute pair is not under the gap bar, so it would not be a jump). */
  const grid = (from: number, f: (m: number) => number): [number, number][] => {
    const rows: [number, number][] = [];
    for (let m = from; m >= 0; m -= 15) rows.push([m, f(m)]);
    return rows;
  };

  it('a jump before a fall goes with the pre-fall history; a jump after it is used and not burned', () => {
    // 0.5%/h with +15 at 405 minutes ago, a ~20-point fall at 300, steady again from 30%, +15 at 60 minutes ago.
    const before = (m: number) => 20 + (0.5 * (600 - m)) / 60 + (m <= 405 ? JUMP_MIN_RISE_PCT : 0);
    const after = (m: number) => 30 + (0.5 * (300 - m)) / 60 + (m <= 60 ? JUMP_MIN_RISE_PCT : 0);
    const p = run(pts(grid(600, (m) => (m > 300 ? before(m) : after(m)))));
    expect(before(315)).toBeGreaterThan(after(300)); // a real fall between 315 and 300
    expect(p.status).toBe('PROJECTED');
    expect(p.usedPct).toBeCloseTo(after(0), 6);
    expect(p.burn!.lowPctPerHour).toBeCloseTo(0.5, 2);
    expect(p.burn!.highPctPerHour).toBeCloseTo(0.5, 2);
  });

  it('two stacked jumps leave the steady burn whole and count both in the used share', () => {
    const jumps = (m: number) => (m <= 60 ? 1 : 0) + (m <= 45 ? 1 : 0);
    const p = run(pts(grid(600, (m) => steady(m) + jumps(m) * JUMP_MIN_RISE_PCT)));
    expect(p.usedPct).toBeCloseTo(steady(0) + 2 * JUMP_MIN_RISE_PCT, 6);
    expect(p.burn!.lowPctPerHour).toBeCloseTo(0.5, 2);
    expect(p.burn!.highPctPerHour).toBeCloseTo(0.5, 2);
  });
});

describe('#5510 the weekly shape: the jump gap bound at exactly the bar, and a fall in the CURRENT cycle', () => {
  /**
   * 14 days of 15-minute samples ending now; the 7-day window resets at day 2, 9 and 16 (the cycle in force has 2 days left). 0.1 points
   * per active step (08:00-20:00 UTC). `jump` adds ONE +15 rise at `day`, with the pair's gap set to `gapMin` minutes by dropping samples;
   * `fall` is a 1-point fall at `day`, with the cycle's pairs before it (from `heavyFrom`) running `heavy` times faster.
   */
  function fortnight(o: { jump?: { day: number; gapMin: number }; fall?: { day: number; heavyFrom: number; heavy: number } }): UsageSnapshot[] {
    const out: UsageSnapshot[] = [];
    const start = NOW.getTime() - 14 * 24 * HOUR;
    const day = (t: number) => (t - start) / (24 * HOUR);
    let pct = 0; let reset = start + 2 * 24 * HOUR; let jumped = false; let fell = false;
    const jumpAt = o.jump ? start + o.jump.day * 24 * HOUR : Infinity;
    for (let t = start; t <= NOW.getTime(); t += 15 * MIN) {
      if (t >= reset) { pct = 0; reset += 7 * 24 * HOUR; }
      const hour = new Date(t).getUTCHours();
      const heavy = o.fall && day(t) >= o.fall.heavyFrom && day(t) < o.fall.day ? o.fall.heavy : 1;
      pct += hour >= 8 && hour < 20 ? 0.1 * heavy : 0;
      let observed = t;
      if (o.jump && !jumped && t >= jumpAt) {
        jumped = true; pct += JUMP_MIN_RISE_PCT;
        // the previous sample was emitted 15 minutes earlier; set this pair's gap to gapMin by moving this sample's time
        observed = t - 15 * MIN + o.jump.gapMin * MIN;
      }
      if (o.fall && !fell && day(t) >= o.fall.day) { pct -= 1; fell = true; }
      out.push({ label: 'a', family: 'claude', host: 'h', observedAt: new Date(observed), windows: { [W]: { pct, resetsAt: new Date(reset) } }, workers: ['A'], workersConfigured: true });
    }
    return out.sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
  }
  const spread = (p: ReturnType<typeof run>) => p.highPctAtReset! - p.usedPct!;

  it('a +15 rise over EXACTLY the gap bar is not a jump: it shapes the week; one minute under is a jump and does not', () => {
    const base = run(fortnight({}));
    const under = run(fortnight({ jump: { day: 8.4, gapMin: GAP_MIN - 1 } }));
    const exact = run(fortnight({ jump: { day: 8.4, gapMin: GAP_MIN } }));
    for (const p of [base, under, exact]) expect(p).toMatchObject({ status: 'PROJECTED', shape: 'WEEKLY' });
    expect(spread(under)).toBeCloseTo(spread(base), 0);
    expect(spread(exact)).toBeGreaterThan(spread(base) + 1);
  });

  it('a fall in the current cycle drops that cycle\'s pre-fall pairs: a burst before the fall does not shape the rest of the week', () => {
    const calm = run(fortnight({ fall: { day: 12, heavyFrom: 9, heavy: 1 } }));
    const burst = run(fortnight({ fall: { day: 12, heavyFrom: 9, heavy: 5 } }));
    expect(calm.shape).toBe('WEEKLY');
    expect(burst.shape).toBe('WEEKLY');
    expect(spread(burst)).toBeCloseTo(spread(calm), 3);
  });
});
