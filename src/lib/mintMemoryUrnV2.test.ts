/**
 * mintMemoryUrnV2 (#697 Stage 3) — collision-free single-atom v2 memory URN
 * minting. Pure w.r.t. the DB via a stubbed `memory.count` probe.
 */
import { describe, it, expect, vi } from 'vitest';
import { mintMemoryUrnV2 } from './mintMemoryUrnV2.js';

/** A fake db whose memory.count returns >0 for any urn in `taken`. */
function fakeDb(taken: Set<string>) {
  return {
    memory: {
      count: vi.fn(async ({ where }: { where: { OR: Array<{ urn?: string; legacyUrn?: string }> } }) => {
        const urns = where.OR.map((c) => c.urn ?? c.legacyUrn);
        return urns.some((u) => u && taken.has(u)) ? 1 : 0;
      }),
    },
  } as never;
}

describe('mintMemoryUrnV2', () => {
  it.each(['mentor-co', 'client-co'])('keeps a %s personal-slug collision alias flat (independent of the seed writer)', async root => {
    const urn = await mintMemoryUrnV2(fakeDb(new Set([`${root}:juno-mike-personal`])), {
      root, desiredSlug: 'juno-mike-personal',
      // An Agent-shaped author root must be sanitized into the same single slug atom.
      authorRoot: 'platform-co:juno',
    });
    expect(urn.split(':')).toHaveLength(2);
    expect(urn.split(':')[1]).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/);
    expect(urn).not.toBe(`${root}:juno-mike-personal`);
  });
  it('keeps the desired slug when free — the opaque-id (app-user/anon) path', async () => {
    const urn = await mintMemoryUrnV2(fakeDb(new Set()), {
      root: 'acme.com',
      desiredSlug: 'c0abc123',
      authorRoot: 'coder',
    });
    expect(urn).toBe('acme.com:c0abc123');
  });

  it('deterministically aliases a named slug on a live collision (app-mem)', async () => {
    const urn = await mintMemoryUrnV2(fakeDb(new Set(['acme.com:recipes'])), {
      root: 'acme.com',
      desiredSlug: 'recipes',
      authorRoot: 'coder',
    });
    // Author-derived alias (never random, never the foreign slug verbatim).
    expect(urn).toBe('acme.com:recipes-coder');
  });

  it('advances the numeric tail on a repeat collision', async () => {
    const urn = await mintMemoryUrnV2(
      fakeDb(new Set(['acme.com:recipes', 'acme.com:recipes-coder'])),
      { root: 'acme.com', desiredSlug: 'recipes', authorRoot: 'coder' },
    );
    expect(urn).toBe('acme.com:recipes-coder-2');
  });

  it('treats a legacyUrn hit as taken (must not shadow a stored legacy identity)', async () => {
    // The desired urn is free as a primary `urn` but claimed as another row's
    // `legacyUrn` — the probe ORs both, so the mint aliases away.
    const db = {
      memory: {
        count: vi.fn(async ({ where }: { where: { OR: Array<{ urn?: string; legacyUrn?: string }> } }) => {
          const legacyHit = where.OR.some((c) => c.legacyUrn === 'acme.com:recipes');
          return legacyHit ? 1 : 0;
        }),
      },
    } as never;
    const urn = await mintMemoryUrnV2(db, {
      root: 'acme.com',
      desiredSlug: 'recipes',
      authorRoot: 'coder',
    });
    expect(urn).toBe('acme.com:recipes-coder');
  });
});

describe('#5659 mintMemoryUrnV2 probes in batches and reaches past 100 candidates', () => {
  it('101 holders under one root and stem: the next alias, in a handful of queries, legacyUrn included', async () => {
    const claimed = new Set<string>(['acme.com:recipes', 'acme.com:recipes-coder']);
    for (let n = 2; n <= 100; n++) claimed.add(`acme.com:recipes-coder-${n}`);
    const legacy = 'acme.com:recipes-coder-101'; // held only as another row's legacyUrn
    const findMany = vi.fn(async ({ where }: { where: { OR: Array<{ urn?: { in: string[] }; legacyUrn?: { in: string[] } }> } }) => {
      const asked = where.OR.flatMap((c) => c.urn?.in ?? c.legacyUrn?.in ?? []);
      return asked.filter((u) => claimed.has(u) || u === legacy)
        .map((u) => (u === legacy ? { urn: 'acme.com:other', legacyUrn: u } : { urn: u, legacyUrn: null }));
    });
    const db = { memory: { findMany, count: vi.fn() } } as never;
    const urn = await mintMemoryUrnV2(db, { root: 'acme.com', desiredSlug: 'recipes', authorRoot: 'coder' });
    expect(urn).toBe('acme.com:recipes-coder-102');
    expect(findMany.mock.calls.length).toBeLessThanOrEqual(4);
  });
});
