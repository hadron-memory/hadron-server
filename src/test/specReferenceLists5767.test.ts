/**
 * #5767 item 3 — the test helper `drain` (src/test/specReferenceLists.ts) follows a reference list to its end, so it
 * must refuse a page that cannot end the walk and a walk whose rows disagree with the list's own `total`
 * (hrn:node:hadronmemory.com:specs:cor:api:120:04: `total` counts the whole list, `hasMore` says whether rows remain).
 *
 * RED on the old helper:
 *   - an empty page with `hasMore: true` made it ask for the same offset forever. The fake page rejects with its own
 *     sentinel after a few calls, so the red run is a failed assertion (the sentinel, not the helper's error) and
 *     never a hang;
 *   - it returned whatever rows it collected, never checking them against `total`.
 */
import { describe, expect, it } from 'vitest';
import { drain } from './specReferenceLists.js';

const SENTINEL = 'fake page called too often';

describe('drain (#5767 item 3)', () => {
  it('throws on an empty page that says more rows remain', async () => {
    let calls = 0;
    const page = async (offset: number) => {
      calls += 1;
      if (calls > 3) throw new Error(SENTINEL);
      return { items: [] as number[], hasMore: true, total: offset + 1 };
    };
    await expect(drain(page)).rejects.toThrow(/empty page.*hasMore/i);
    expect(calls).toBe(1);
  });

  it('throws when the rows drained differ from total', async () => {
    const pages = [
      { items: [1, 2], hasMore: true, total: 5 },
      { items: [3], hasMore: false, total: 5 },
    ];
    let calls = 0;
    const page = async () => {
      calls += 1;
      if (calls > pages.length) throw new Error(SENTINEL);
      return pages[calls - 1];
    };
    await expect(drain(page)).rejects.toThrow(/drained 3 rows.*total.*5/i);
  });

  it('returns every row when the pages are consistent', async () => {
    const pages = [
      { items: [1, 2], hasMore: true, total: 3 },
      { items: [3], hasMore: false, total: 3 },
    ];
    let calls = 0;
    expect(await drain(async () => pages[calls++])).toEqual([1, 2, 3]);
  });
});
