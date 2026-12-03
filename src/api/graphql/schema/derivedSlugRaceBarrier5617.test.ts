import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeProbeBarrier } from './derivedSlugRaceBarrier5617.js';

afterEach(() => vi.useRealTimers());

describe('#5617 probe barrier', () => {
  it('releases all parties without timing out once the last probe arrives', async () => {
    vi.useFakeTimers();
    const barrier = makeProbeBarrier(2, 5_000);
    const first = barrier.wait();
    expect(barrier.arrived).toBe(1);
    const second = barrier.wait();
    await Promise.all([first, second]);
    expect(barrier.arrived).toBe(2);
    expect(barrier.timedOut).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('records an escape when probes serialize, even if a later probe arrives', async () => {
    vi.useFakeTimers();
    const barrier = makeProbeBarrier(2, 5_000);
    const first = barrier.wait();
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    await barrier.wait();
    expect(barrier.arrived).toBe(2);
    expect(barrier.timedOut).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
