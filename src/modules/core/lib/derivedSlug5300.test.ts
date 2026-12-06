// #5300 items 1-4: direct tests of the derived-slug core (src/lib/derivedSlug.ts). The doors' pins are in
// resolvers.derivedSlugRace5300.test.ts and resolvers.derivedSlug5203.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DERIVED_SLUG_MAX_N,
  DERIVED_SLUG_PROBE_BATCH,
  DERIVED_SLUG_RACE_ATTEMPTS,
  derivedSlugCandidate,
  isReservedSlug,
  isUrnUniqueViolationOf,
  nextFreeDerivedSlug,
  retryDerivedSlugRace,
} from './derivedSlug.js';
import { isValidSlug } from '../../../shared/lib/urn.js';

afterEach(() => vi.restoreAllMocks());

/** A probe over a fixed taken set that records every batch of candidates it was asked about. */
function probeOver(taken: string[]) {
  const batches: string[][] = [];
  const probe = async (candidates: string[]) => {
    batches.push(candidates);
    return taken.filter((s) => candidates.includes(s));
  };
  return { probe, batches };
}

describe('#5300 item 4 derivedSlugCandidate: 64-character trimming', () => {
  it('a base that fits is suffixed as is; n=1 is the bare base', () => {
    expect(derivedSlugCandidate('iris', 1)).toBe('iris');
    expect(derivedSlugCandidate('iris', 2)).toBe('iris-2');
    expect(derivedSlugCandidate('iris', 1000)).toBe('iris-1000');
  });

  it('a 64-character base is trimmed to fit the suffix, and every candidate stays within 64', () => {
    const base = 'a'.repeat(64);
    for (const n of [2, 10, 100, DERIVED_SLUG_MAX_N]) {
      const c = derivedSlugCandidate(base, n);
      expect(c.length).toBe(64);
      expect(c.endsWith(`-${n}`)).toBe(true);
      expect(isValidSlug(c)).toBe(true);
    }
  });

  it('a trim that exposes a trailing separator drops it, so the atom still ends alphanumeric before the suffix', () => {
    // 61 letters, then '-', then 2 letters: trimming for '-2' (room 62) cuts right after the '-'.
    const base = `${'b'.repeat(61)}-cc`;
    expect(base.length).toBe(64);
    expect(derivedSlugCandidate(base, 2)).toBe(`${'b'.repeat(61)}-2`);
    // A run of separators is dropped whole.
    const base2 = `${'d'.repeat(59)}._-ee`;
    expect(derivedSlugCandidate(base2, 2)).toBe(`${'d'.repeat(59)}-2`);
    expect(isValidSlug(derivedSlugCandidate(base2, 2))).toBe(true);
  });
});

describe('#5300 items 2 and 4 nextFreeDerivedSlug: one probe, candidate order, reserved words', () => {
  it('asks ONE probe about a whole batch of exact candidates, in order', async () => {
    const taken = ['iris', ...Array.from({ length: 30 }, (_, i) => `iris-${i + 2}`)];
    const { probe, batches } = probeOver(taken);
    expect(await nextFreeDerivedSlug('iris', probe)).toBe('iris-32');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(DERIVED_SLUG_PROBE_BATCH);
    expect(batches[0]!.slice(0, 3)).toEqual(['iris', 'iris-2', 'iris-3']);
  });

  it('a full batch costs one more probe for the next batch, never one per candidate', async () => {
    const taken = ['iris', ...Array.from({ length: DERIVED_SLUG_PROBE_BATCH + 5 }, (_, i) => `iris-${i + 2}`)];
    const { probe, batches } = probeOver(taken);
    expect(await nextFreeDerivedSlug('iris', probe)).toBe(`iris-${DERIVED_SLUG_PROBE_BATCH + 7}`);
    expect(batches).toHaveLength(2);
    expect(batches[1]![0]).toBe(`iris-${DERIVED_SLUG_PROBE_BATCH + 1}`);
  });

  it('takes candidates in order: base, base-2, base-3, the first free one wins (a gap is filled)', async () => {
    expect(await nextFreeDerivedSlug('iris', probeOver([]).probe)).toBe('iris');
    expect(await nextFreeDerivedSlug('iris', probeOver(['iris']).probe)).toBe('iris-2');
    expect(await nextFreeDerivedSlug('iris', probeOver(['iris', 'iris-3']).probe)).toBe('iris-2');
    expect(await nextFreeDerivedSlug('iris', probeOver(['iris', 'iris-2', 'iris-4']).probe)).toBe('iris-3');
  });

  it('extra strings from a probe are not candidates: they never push the answer on', async () => {
    const probe = async () => ['iris-team', 'irisx', 'iris-2x'];
    expect(await nextFreeDerivedSlug('iris', probe)).toBe('iris');
  });

  it('skips a reserved base, matched case-insensitively, never asks the probe about it, and never returns it', async () => {
    expect(isReservedSlug('agent')).toBe(true);
    expect(isReservedSlug('AGENT')).toBe(true);
    const { probe, batches } = probeOver([]);
    expect(await nextFreeDerivedSlug('agent', probe)).toBe('agent-2');
    expect(batches[0]).not.toContain('agent');
    expect(await nextFreeDerivedSlug('agent', probeOver(['agent-2']).probe)).toBe('agent-3');
  });

  it('a near-64 base asks about its trimmed candidates and skips the taken ones', async () => {
    const base = `${'b'.repeat(61)}-cc`;
    const two = derivedSlugCandidate(base, 2);
    expect(await nextFreeDerivedSlug(base, probeOver([base, two]).probe)).toBe(derivedSlugCandidate(base, 3));
  });

  it('the cap is an internal error, logged, with no typed code (cor:urn:010:01: a derivation never refuses)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const taken = ['iris', 'iris-2', 'iris-3'];
    const err = await nextFreeDerivedSlug('iris', probeOver(taken).probe, 3).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { extensions?: unknown }).extensions).toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
    // One more free candidate under the same cap and the answer is that candidate.
    expect(await nextFreeDerivedSlug('iris', probeOver(taken.slice(0, 2)).probe, 3)).toBe('iris-3');
  });
});

describe('#5300 item 1 isUrnUniqueViolationOf: exactly the URN unique of the named models', () => {
  const p2002 = (meta: Record<string, unknown>) => ({ code: 'P2002', meta });
  it('takes the urn unique of a named model, by column list or by index name', () => {
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Memory', target: ['urn'] }), ['Memory'])).toBe(true);
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Agent', target: ['urn'] }), ['Agent', 'Memory'])).toBe(true);
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'App', target: 'apps_urn_active_uniq' }), ['App'])).toBe(true);
    expect(isUrnUniqueViolationOf(p2002({ target: 'memories_urn_key' }), ['Memory'])).toBe(true);
  });

  it('refuses any other unique, another model, a column list without a model, and every non-P2002 error', () => {
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Memory', target: ['legacy_urn'] }), ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Memory', target: ['urn', 'class'] }), ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Node', target: ['urn'] }), ['Memory', 'Agent'])).toBe(false);
    expect(isUrnUniqueViolationOf(p2002({ target: ['urn'] }), ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Memory', target: 'memories_legacy_urn_idx' }), ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf({ code: 'P2003', meta: { modelName: 'Memory', target: ['urn'] } }, ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf(new Error('boom'), ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf(null, ['Memory'])).toBe(false);
  });
});

describe('#5300 item 1 retryDerivedSlugRace', () => {
  const clash = Object.assign(new Error('clash'), { clash: true });
  const isClash = (e: unknown) => (e as { clash?: boolean }).clash === true;

  it('runs a derived create again after a clash and returns the first success', async () => {
    const run = vi.fn().mockRejectedValueOnce(clash).mockRejectedValueOnce(clash).mockResolvedValue('ok');
    expect(await retryDerivedSlugRace(true, isClash, run)).toBe('ok');
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
  });

  it('never retries a supplied slug: the clash is thrown as it came', async () => {
    const run = vi.fn().mockRejectedValue(clash);
    await expect(retryDerivedSlugRace(false, isClash, run)).rejects.toBe(clash);
    expect(run).toHaveBeenCalledOnce();
  });

  it('never retries another error', async () => {
    const other = new Error('other');
    const run = vi.fn().mockRejectedValue(other);
    await expect(retryDerivedSlugRace(true, isClash, run)).rejects.toBe(other);
    expect(run).toHaveBeenCalledOnce();
  });

  it('is bounded: losing every attempt is an internal error, logged, with no typed code', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = vi.fn().mockRejectedValue(clash);
    const err = await retryDerivedSlugRace(true, isClash, run).catch((e: unknown) => e);
    expect(run).toHaveBeenCalledTimes(DERIVED_SLUG_RACE_ATTEMPTS);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBe(clash);
    expect((err as Error).cause).toBe(clash);
    expect((err as { extensions?: unknown }).extensions).toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
  });
});
