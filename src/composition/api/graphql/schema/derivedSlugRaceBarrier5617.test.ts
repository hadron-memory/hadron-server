import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeProbeBarrier, racePoolParties } from '../../../../shared/test/derivedSlugRaceBarrier5617.js';

afterEach(() => vi.useRealTimers());

describe('#5617 probe barrier', () => {
  it('refuses an invalid or vacuous party count', () => {
    for (const n of [0, 1, -1, 1.5]) expect(() => makeProbeBarrier(n, 5_000)).toThrow(/at least two/);
  });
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


describe('#5617 fan-out pool budget', () => {
  it('keeps at least the original four-party barrier and one spare connection', () => {
    expect(racePoolParties('postgresql://test@localhost/test?connection_limit=5', {}, 12)).toBe(4);
    expect(racePoolParties('postgresql://test@localhost/test?connection_limit=20', {}, 12)).toBe(12);
  });

  it('honors the datasource pool override only when the URL has no limit', () => {
    expect(racePoolParties('postgresql://test@localhost/test', { DB_POOL_CONNECTION_LIMIT: '6' }, 12)).toBe(5);
    expect(racePoolParties('postgresql://test@localhost/test?connection_limit=5', { DB_POOL_CONNECTION_LIMIT: '9' }, 12)).toBe(4);
  });

  it('refuses unknown or too-small pools rather than weakening the race pin', () => {
    expect(() => racePoolParties('postgresql://test@localhost/test', {}, 12)).toThrow(/connection_limit/);
    expect(() => racePoolParties('postgresql://test@localhost/test?connection_limit=3', {}, 12)).toThrow(/at least 5/);
  });
});
