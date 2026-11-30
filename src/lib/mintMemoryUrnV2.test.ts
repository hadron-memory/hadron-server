/**
 * mintMemoryUrnV2 (#697 Stage 3) — collision-free single-atom v2 memory URN
 * minting. Pure w.r.t. the DB via a stubbed `memory.count` probe.
 */
import { describe, it, expect, vi } from 'vitest';
import { mintMemoryUrnV2 } from './mintMemoryUrnV2.js';

/**
 * A fake db whose memory.count returns >0 for any urn in `taken`. #5609: `aliased` maps an alias URN to the memory id it
 * forwards; `present` is the memory ids whose rows exist (an alias to any other id forwards nowhere).
 */
function fakeDb(taken: Set<string>, aliased: Map<string, string> = new Map(), present: Set<string> = new Set()) {
  return {
    memory: {
      count: vi.fn(async ({ where }: { where: { OR: Array<{ urn?: string; legacyUrn?: string }> } }) => {
        const urns = where.OR.map((c) => c.urn ?? c.legacyUrn);
        return urns.some((u) => u && taken.has(u)) ? 1 : 0;
      }),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.filter((id) => present.has(id)).map((id) => ({ id }))),
    },
    urnAlias: {
      findMany: vi.fn(async ({ where }: { where: { entityType: string; urn: { in: string[] } } }) =>
        where.entityType !== 'MEMORY' ? [] : where.urn.in.filter((u) => aliased.has(u)).map((u) => ({ urn: u, entityId: aliased.get(u)! }))),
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
        findMany: vi.fn(async () => []),
      },
      // #5609: the mint also asks the alias map; none here.
      urnAlias: { findMany: vi.fn(async () => []) },
    } as never;
    const urn = await mintMemoryUrnV2(db, {
      root: 'acme.com',
      desiredSlug: 'recipes',
      authorRoot: 'coder',
    });
    expect(urn).toBe('acme.com:recipes-coder');
  });

  it('#5609: an address a MEMORY alias still forwards is taken; an alias to a missing row is not', async () => {
    const forwarded = await mintMemoryUrnV2(fakeDb(new Set(), new Map([['acme.com:recipes', 'm1']]), new Set(['m1'])), {
      root: 'acme.com', desiredSlug: 'recipes', authorRoot: 'coder',
    });
    expect(forwarded).not.toBe('acme.com:recipes');
    const dangling = await mintMemoryUrnV2(fakeDb(new Set(), new Map([['acme.com:recipes', 'gone']]), new Set()), {
      root: 'acme.com', desiredSlug: 'recipes', authorRoot: 'coder',
    });
    expect(dangling).toBe('acme.com:recipes');
  });
});
